// One run from start to delete, plus status, credit and down.

import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { paths, configExists } from "./config.mjs";
import { serviceRegions, deleteEverything, activeInstances, preflight, deploy } from "./cloud.mjs";
import * as cost from "./cost.mjs";
import { Tunnel, httpCode, modelReady, freePort, waitForTunnel, waitForModel, warmModel, keepAwake } from "./tunnel.mjs";
import { writeQwenSettings, qwenSessions, openQwen, qwenAlive, stopQwen } from "./qwen.mjs";
import { alive, commandOf, killTree, sleep } from "./proc.mjs";
import { say, warn, die, notify, key, startKeyboard, stopKeyboard, logFile, isInteractive } from "./ui.mjs";

// What cleanup needs to know about this run.
export const state = { deploying: null, own: false, locked: false, deployStart: 0, tunnel: null, awake: null, c: null, s: null, cleaning: false };
const liveSeconds = () => (state.deployStart ? (Date.now() - state.deployStart) / 1000 : 0);
const costSoFar = () => cost.money(state.c, cost.sessionCost(state.c, liveSeconds()));

function acquireLock() {
  mkdirSync(paths.state, { recursive: true });
  try {
    mkdirSync(paths.lock);
  } catch {
    let pid = 0;
    try {
      pid = Number(readFileSync(`${paths.lock}/pid`, "utf8"));
    } catch {}
    return pid;
  }
  writeFileSync(`${paths.lock}/pid`, String(process.pid));
  state.locked = true;
  return 0;
}
async function lock() {
  const other = acquireLock();
  if (!other) return;
  // Only a live runcoder counts; a stale lock whose process ID was reused does not.
  if (alive(other) && (await commandOf(other)).includes("runcoder")) {
    die(`runcoder is already running (process ${other}). Use that window, or run: runcoder down`);
  }
  rmSync(paths.lock, { recursive: true, force: true });
  if (acquireLock()) die("Could not take the lock; another runcoder is starting.");
}

// Runs once, on q, a limit, Ctrl+C, a closed window or an error: closes Qwen Code and the tunnel,
// deletes the service and confirms it is gone. Returns the exit code to use.
export async function cleanup(rc) {
  if (state.cleaning) return rc;
  state.cleaning = true;
  stopKeyboard();
  if (state.locked) await stopQwen(); // only the run holding the lock owns the Qwen window
  state.tunnel?.close();
  if (state.awake) killTree(state.awake.pid);
  if (state.own) {
    const { s, c } = state;
    if (state.deploying) {
      // Deleting while gcloud is still deploying fails or races it; let the deploy finish first.
      say("Waiting for the deploy in progress to finish, then deleting...");
      await Promise.race([state.deploying.catch(() => {}), sleep(600)]);
    }
    say("Shutting down and deleting the Cloud Run service...");
    if (await deleteEverything(s)) {
      if (state.deployStart && c) {
        say(`This session ran ${Math.floor(liveSeconds() / 60)} minutes and cost about ${costSoFar()}.`);
        if (cost.creditEnabled(c)) say(cost.creditLine(c, liveSeconds()));
        say("Google's billed minutes for it show up in: runcoder credit (a few minutes from now).");
      }
      say(`Done: ${s.service} is deleted, nothing is running or billing.`);
      notify("runcoder is deleted. Nothing is billing.");
    } else {
      say(`!!! Could not confirm that ${s.service} is deleted. Run this to finish:  runcoder down`);
      if (c?.pricesOk) say(`!!! Until it is deleted it can bill up to about ${cost.money(c, cost.fullRate(c))} per hour while an instance runs.`);
      notify("deletion NOT confirmed. Run runcoder down.");
      rc = 1;
    }
  }
  state.tunnel?.close();
  if (state.locked) rmSync(paths.lock, { recursive: true, force: true });
  return rc;
}

async function keepAlive(s, tunnel, region) {
  if (!tunnel.alive()) {
    warn("The tunnel stopped; reopening it.");
    tunnel.start();
    await waitForTunnel(s, tunnel);
  }
  // One failed check is not enough: a tunnel hiccup ("connection reset") looks the same for a moment.
  for (let i = 0; i < 3; i++) {
    if (await modelReady(s)) return;
    await sleep(5);
  }
  const code = await httpCode(s, "/api/tags");
  if (code === 200) {
    warn("The server restarted and lost the model (for example after this computer slept). Downloading it again.");
    notify("the server restarted, downloading the model again");
    await waitForModel(s, region, tunnel, costSoFar);
    await warmModel(s);
    say("runcoder is ready again.");
    notify("runcoder is ready again");
  } else {
    warn(`The server is not answering right now (HTTP ${code || "none"}); checking again shortly.`);
  }
}

async function session(s, workdir, tunnel, region) {
  const c = state.c;
  const started = Date.now();
  let warned = false;
  let qwenSeen = false;
  let qwenGoneAt = 0;
  let lastReport = 0;
  let creditWarned = cost.creditUsedUp(c, liveSeconds());
  say("Press q here when you are done (or Ctrl+C, or close this window): everything is shut down and deleted.");
  say(`Press r to reopen Qwen Code where you left off. It stops by itself after ${s.maxMinutes} minutes.`);
  for (;;) {
    const k = isInteractive() ? await key(s.tick) : (await sleep(s.tick), "");
    if (/^[qQ]$/.test(k)) {
      say("q pressed.");
      return;
    }
    if (/^[rR]$/.test(k)) {
      await openQwen(s, workdir, "--continue");
      qwenSeen = false;
      qwenGoneAt = 0;
    }
    await keepAlive(s, tunnel, region);
    const minutes = Math.floor((Date.now() - started) / 60e3);

    if (qwenAlive()) {
      qwenSeen = true;
      qwenGoneAt = 0;
    } else if (qwenSeen && !qwenGoneAt) {
      qwenGoneAt = Date.now();
      say(`Qwen Code was closed. Press q to delete everything, or r to reopen it where you left off. Shutting down by itself in ${s.qwenIdleMinutes} minutes.`);
      notify("Qwen Code closed: press q in the runcoder window to delete everything");
    }
    if (qwenGoneAt && Date.now() - qwenGoneAt >= s.qwenIdleMinutes * 60e3) {
      say(`Qwen Code has been closed for ${s.qwenIdleMinutes} minutes; shutting down.`);
      return;
    }
    if (minutes - lastReport >= 10) {
      lastReport = minutes;
      say(`Session ${minutes} min, cost so far about ${costSoFar()}, now ${cost.rateLine(c, liveSeconds())}.`);
      if (cost.creditEnabled(c)) say(`  ${cost.creditLine(c, liveSeconds())}`);
    }
    if (!creditWarned && cost.creditUsedUp(c, liveSeconds())) {
      creditWarned = true;
      warn(cost.creditLine(c, liveSeconds()));
      notify("monthly credit used up, now charging your card");
    }
    if (minutes >= s.maxMinutes - 10 && !warned) {
      warned = true;
      say(`Stopping by itself in 10 minutes (limit ${s.maxMinutes} minutes; set RUNCODER_MAX_MINUTES to change).`);
      notify("runcoder stops in 10 minutes");
    }
    if (minutes >= s.maxMinutes) {
      say(`Reached the ${s.maxMinutes}-minute limit; shutting down.`);
      return;
    }
  }
}

// Decides which Qwen Code session to open, before the long wait so you can walk away.
async function chooseQwenSession(s, workdir, chosen) {
  if (chosen !== null) return chosen;
  const sessions = await qwenSessions(s, workdir);
  if (!sessions.length) {
    say("Qwen Code will start a new session (none saved yet for this folder).");
    return "";
  }
  say(`This folder has ${sessions.length} earlier Qwen Code session(s). Latest: ${sessions[0].label.slice(0, 70)}`);
  if (!isInteractive()) {
    say("Starting a new session (no keyboard here; use -c to continue the last one).");
    return "";
  }
  say("Press c to continue the latest, p to pick one from a list, or Enter for a new session (new in 60s).");
  const k = await key(60);
  const mode = /^[cC]$/.test(k) ? "--continue" : /^[pP]$/.test(k) ? "--resume" : "";
  say(mode === "--continue" ? "Qwen Code will continue the latest session." : mode ? "Qwen Code will show its session list when it opens." : "Qwen Code will start a new session.");
  return mode;
}

export async function cmdUp(s, argv) {
  let dir = "";
  let mode = null; // null: ask
  for (const a of argv) {
    if (a === "-c" || a === "--continue") mode = "--continue";
    else if (a === "-p" || a === "--pick" || a === "--resume") mode = "--resume";
    else if (a === "-n" || a === "--new") mode = "";
    else if (a.startsWith("-")) die(`Unknown option: ${a} (see: runcoder help)`);
    else dir = a;
  }
  let workdir;
  try {
    workdir = realpathSync(resolve(dir || process.cwd()));
    if (!statSync(workdir).isDirectory()) throw new Error();
  } catch {
    die(`Folder not found: ${dir}`);
  }
  if (!configExists() && !s.project) die("runcoder is not set up yet. Run: runcoder setup");
  state.s = s;
  startKeyboard(s.interactive);
  await lock();
  say(`runcoder: ${s.model} on a Cloud Run GPU (${s.gpu}), for Qwen Code in ${workdir}. Log: ${logFile}`);
  await preflight(s);
  state.c = await cost.loadCost(s);
  const c = state.c;
  say(`It bills ${cost.rateLine(c)} while the GPU runs.`);
  if (cost.creditEnabled(c)) {
    say(cost.creditLine(c));
    if (cost.creditUsedUp(c)) {
      if (isInteractive()) {
        say(`This session would be charged to your card at ${cost.rateLine(c)}. Press y to go ahead, anything else to stop.`);
        if (!/^[yY]$/.test(await key())) die("Stopped before starting anything; nothing was charged.");
      } else if (!s.allowPaid) die("Credit looks used up; set RUNCODER_ALLOW_PAID=1 to run on your card anyway.");
    }
  }
  writeQwenSettings(s);
  mode = await chooseQwenSession(s, workdir, mode);
  await freePort(s);
  let leftover;
  try {
    leftover = await serviceRegions(s);
  } catch {
    die("Could not reach Google Cloud.");
  }
  if (leftover.length) {
    warn(`A ${s.service} service from an earlier run still exists in: ${leftover.join(" ")}. It will be replaced and deleted at the end.`);
    state.own = true;
  }
  state.awake = await keepAwake();
  state.deploying = deploy(s, () => {
    state.own = true;
    state.deployStart ||= Date.now(); // a fallback region keeps counting from the first attempt
  });
  const region = await state.deploying;
  state.deploying = null;
  if (region !== s.regions[0]) state.c = await cost.loadCost(s, region); // prices differ by region
  const tunnel = (state.tunnel = new Tunnel(s, region));
  tunnel.start();
  await waitForTunnel(s, tunnel);
  await waitForModel(s, region, tunnel, costSoFar);
  await warmModel(s);
  notify("runcoder is ready");
  await openQwen(s, workdir, mode);
  await session(s, workdir, tunnel, region);
}

export async function cmdStatus(s) {
  if (!s.project) die("No Google Cloud project is set. Run: runcoder setup");
  let regions;
  try {
    regions = await serviceRegions(s);
  } catch {
    die("Could not reach Google Cloud to check.");
  }
  const c = await cost.loadCost(s);
  if (!regions.length) say(`No ${s.service} service exists in ${s.project}. Nothing is running or billing.`);
  else {
    say(`${s.service} exists in: ${regions.join(" ")}. Active instances now: ${await activeInstances(s)}.`);
    say(`While an instance runs it bills ${cost.rateLine(c)}. Delete it with: runcoder down`);
  }
  if (cost.creditEnabled(c)) say(cost.creditLine(c));
}

export async function cmdCredit(s) {
  if (!s.project) die("No Google Cloud project is set. Run: runcoder setup");
  const c = await cost.loadCost(s);
  say(`${s.service} runs this billing month (${c.month}, Pacific time), as Google bills them:`);
  if (!c.sessions.length) say("  none yet");
  for (const r of c.sessions) {
    const when = r.start.toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
    console.log(`  ${when}  ${r.region.padEnd(12)} ${r.minutes.toFixed(1).padStart(6)} min  ${cost.money(c, r.cost)}`);
  }
  if (cost.costKnown(c)) {
    say(`Total ${cost.money(c, cost.monthUsed(c))}: GPU time plus CPU and memory beyond Cloud Run's free tier (${cost.money(c, c.freeLeft)} of it left this month).`);
    say(`Rate now: ${cost.rateLine(c)}.`);
  }
  say(`Prices: ${c.prices}. Billed minutes are a few minutes behind.`);
  if (cost.creditEnabled(c)) {
    say(cost.creditLine(c));
    say("Billing > Credits in the Cloud console is exact but runs up to a day behind, and includes anything else on the billing account.");
  } else say("Credit tracking is off (set RUNCODER_MONTHLY_CREDIT, or run: runcoder setup).");
}

export function cmdDown(s) {
  if (!s.project) die("No Google Cloud project is set. Run: runcoder setup");
  state.s = s;
  state.own = true; // cleanup deletes and confirms
  say(`Deleting any ${s.service} service in ${s.project}...`);
}
