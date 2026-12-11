// One run from start to delete, plus status, credit and down.

import { mkdirSync, readFileSync, writeFileSync, linkSync, rmSync, statSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { paths, configExists, settingsProblem, shapeProblem, writeConfigFile } from "./config.mjs";
import { serviceRegions, serviceStillThere, deleteEverything, activeInstances, preflight, deploy } from "./cloud.mjs";
import * as cost from "./cost.mjs";
import { Relay } from "./relay.mjs";
import { Tunnel, httpCode, modelReady, freePort, waitForTunnel, waitForModel, warmModel, keepAwake } from "./tunnel.mjs";
import { writeQwenSettings, qwenSessions, openQwen, qwenAlive, stopQwen } from "./qwen.mjs";
import { alive, commandOf, killTree, sleep } from "./proc.mjs";
import { say, warn, die, notify, key, quitOnQ, startKeyboard, stopKeyboard, logFile, isInteractive } from "./ui.mjs";

// What cleanup needs to know about this run.
export const state = { deploying: null, own: false, locked: false, deployStart: 0, tunnel: null, relay: null, awake: null, c: null, s: null, cleaning: false };
const liveSeconds = () => (state.deployStart ? (Date.now() - state.deployStart) / 1000 : 0);
const costSoFar = () => cost.money(state.c, cost.sessionCost(state.c, liveSeconds()));

// The lock is a file with its owner's process ID and command line. It is written whole first and
// then linked into place in one step, so another run never finds a lock without its contents.
function acquireLock(contents) {
  const tmp = `${paths.lock}.${process.pid}`;
  writeFileSync(tmp, contents);
  try {
    linkSync(tmp, paths.lock);
    state.locked = true;
    return true;
  } catch {
    return false;
  } finally {
    rmSync(tmp, { force: true });
  }
}
async function lock() {
  mkdirSync(paths.state, { recursive: true });
  const mine = JSON.stringify({ pid: process.pid, command: await commandOf(process.pid) });
  if (acquireLock(mine)) return;
  let other = {};
  try {
    other = JSON.parse(readFileSync(paths.lock, "utf8"));
  } catch {}
  // Only the runcoder that wrote the lock counts: a process ID reused since has another command
  // line. If the command line could not be read, then or now, any live process with that ID counts.
  const now = other.pid && alive(other.pid) ? await commandOf(other.pid) : null;
  if (now !== null && (!other.command || !now || now === other.command)) {
    die(`runcoder is already running (process ${other.pid}). Use that window, or run: runcoder down`);
  }
  rmSync(paths.lock, { recursive: true, force: true });
  if (!acquireLock(mine)) die("Could not take the lock; another runcoder is starting.");
}

// Runs once, on q, a limit, Ctrl+C, a closed window or an error: closes Qwen Code and the tunnel,
// deletes the service and confirms it is gone. Returns the exit code to use.
export async function cleanup(rc) {
  if (state.cleaning) return rc;
  state.cleaning = true;
  stopKeyboard();
  if (state.locked) await stopQwen(); // only the run holding the lock owns the Qwen window
  state.tunnel?.close();
  state.relay?.close();
  if (state.awake) killTree(state.awake.pid);
  if (state.own) {
    const { s, c } = state;
    const deploying = state.deploying?.then(() => true, () => true); // true once the deploy has ended, however
    let late = false;
    if (deploying) {
      // Deleting while gcloud is still deploying fails or races it; let the deploy finish first.
      say("Waiting for the deploy in progress to finish, then deleting...");
      late = !(await Promise.race([deploying, sleep(600 * s.timeScale)]));
    }
    say("Shutting down and deleting the Cloud Run service...");
    let gone = await deleteEverything(s);
    if (late) {
      // A deploy that ends after that delete leaves a service behind; delete again once it ends.
      say("The deploy is still running; deleting again as soon as it ends...");
      await deploying;
      gone = await deleteEverything(s);
    }
    if (gone) {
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
  state.relay?.close();
  if (state.locked) rmSync(paths.lock, { recursive: true, force: true });
  return rc;
}

// Checks the server and the model; false once the service no longer exists, so the session ends.
async function keepAlive(s, tunnel, region) {
  if (!tunnel.alive()) {
    warn("The tunnel stopped; reopening it.");
    tunnel.start();
    await waitForTunnel(s, tunnel);
  }
  // One failed check is not enough: a tunnel hiccup ("connection reset") looks the same for a moment.
  for (let i = 0; i < 3; i++) {
    if (await modelReady(s)) return true;
    await sleep(5 * s.timeScale);
  }
  if (state.cleaning) return true;
  if (!(await serviceStillThere(s, region))) {
    say(`The Cloud Run service ${s.service} in ${region} no longer exists (deleted by runcoder down or in the Cloud console); ending this session.`);
    notify("the server was deleted elsewhere: ending the session");
    return false;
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
  return true;
}

// The credit ran out during the session: from here on the user's card pays. Ask first; only a y
// keeps going. No answer in time, or no keyboard to ask on, shuts down (unless RUNCODER_ALLOW_PAID=1).
async function creditGoOn(s, c) {
  warn(cost.creditLine(c, liveSeconds()));
  const rate = cost.rateLine(c, liveSeconds());
  if (s.allowPaid) {
    say(`RUNCODER_ALLOW_PAID=1: carrying on, charged to your card at ${rate}.`);
    notify("monthly credit used up, now charging your card");
    return true;
  }
  if (!isInteractive()) {
    say("The monthly credit is used up and there is no keyboard to ask on; shutting down so nothing more is charged.");
    notify("monthly credit used up: shutting down");
    return false;
  }
  const wait = s.creditAnswerMinutes;
  notify(`monthly credit used up: press y in the runcoder window within ${wait} minutes to keep going, or it shuts down`);
  say(`The monthly credit is used up. From now on this session is charged to your card at ${rate}.`);
  say(`Press y to keep going, anything else to shut down. Shutting down by itself in ${wait} minutes.`);
  const k = await key(wait * 60 * s.timeScale);
  if (state.cleaning) return false; // q or Ctrl+C while asking: cleanup is already running
  if (/^[yY]$/.test(k)) {
    say("Going on; this session is now charged to your card. Press q here to stop at any time.");
    return true;
  }
  say(k ? "Shutting down." : `No answer in ${wait} minutes; shutting down.`);
  return false;
}

async function session(s, workdir, tunnel, region, relay) {
  const c = state.c;
  const started = Date.now();
  let warned = false;
  let qwenSeen = false;
  let qwenGoneAt = 0;
  let lastReport = 0;
  let creditWarned = cost.creditUsedUp(c, liveSeconds());
  say("Press q here when you are done (or Ctrl+C, or close this window): everything is shut down and deleted.");
  let limit = s.maxMinutes; // e at the warning, or use near the end, moves it later
  const canExtend = s.extendMinutes > 0 && isInteractive();
  const minute = 60e3 * s.timeScale;
  // "In use": Qwen Code sent a request in the last 10 minutes (or the idle time, if shorter), or one is running.
  const inUse = () => relay.usedWithin(Math.min(10, s.idleMinutes || 10) * minute);
  let idleWarned = false;
  const idleWarnAt = s.idleMinutes - Math.min(10, s.idleMinutes / 2);
  const idle = s.idleMinutes > 0 ? ` or after ${s.idleMinutes} minutes without use` : "";
  say(`Press r to reopen Qwen Code where you left off. It stops by itself after ${s.maxMinutes} minutes${idle}; while you are using it near the end it keeps going${s.extendMinutes > 0 ? "" : " (set RUNCODER_EXTEND_MINUTES to allow that)"}.`);
  for (;;) {
    const k = isInteractive() ? await key(s.tick) : (await sleep(s.tick), ""); // q is quitOnQ's, from cmdUp
    if (state.cleaning) return; // q or Ctrl+C: cleanup ends the run; don't reopen the tunnel it closed
    if (/^[rR]$/.test(k)) {
      await openQwen(s, workdir, "--continue");
      qwenSeen = false;
      qwenGoneAt = 0;
    }
    if (/^[eE]$/.test(k) && canExtend && warned) {
      limit += s.extendMinutes;
      warned = false;
      say(`Extended by ${s.extendMinutes} minutes: now stops by itself after ${limit} minutes. You will be asked again near the end.`);
    }
    if (/^[eE]$/.test(k) && idleWarned) relay.lastUse = Date.now(); // e answers the idle warning too
    if (!(await keepAlive(s, tunnel, region))) return; // cleanup confirms it is gone
    const minutes = Math.floor((Date.now() - started) / (60e3 * s.timeScale));

    if (qwenAlive()) {
      qwenSeen = true;
      qwenGoneAt = 0;
    } else if (qwenSeen && !qwenGoneAt) {
      qwenGoneAt = Date.now();
      say(`Qwen Code was closed. Press q to delete everything, or r to reopen it where you left off. Shutting down by itself in ${s.qwenIdleMinutes} minutes.`);
      notify("Qwen Code closed: press q in the runcoder window to delete everything");
    }
    if (qwenGoneAt && Date.now() - qwenGoneAt >= s.qwenIdleMinutes * minute && !inUse()) {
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
      if (!(await creditGoOn(s, c))) return;
    }
    // Not used for a while: warn, then shut down. Any request from Qwen Code (or e) cancels it.
    if (s.idleMinutes > 0 && relay.inFlight === 0) {
      const idleFor = (Date.now() - (relay.lastUse || started)) / minute;
      if (idleFor < idleWarnAt) idleWarned = false;
      else if (idleFor >= s.idleMinutes) {
        say(`Not used for ${s.idleMinutes} minute${s.idleMinutes === 1 ? "" : "s"}; shutting down.`);
        return;
      } else if (!idleWarned) {
        idleWarned = true;
        const left = Math.max(1, Math.round(s.idleMinutes - idleFor));
        const unused = Math.max(1, Math.round(idleFor));
        say(`Not used for ${unused} minute${unused === 1 ? "" : "s"}; stopping in ${left} minute${left === 1 ? "" : "s"} unless you use it${isInteractive() ? " (or press e)" : ""}.`);
        notify(`runcoder unused: stops in ${left} minutes unless you use it`);
      }
    }
    if (minutes >= limit - 10 && !warned) {
      warned = true;
      const left = Math.max(0, limit - minutes);
      const extend = canExtend ? ` Press e to add another ${s.extendMinutes} minutes.` : "";
      const keep = s.extendMinutes > 0 ? " unless you are still using it" : "";
      say(`Stopping by itself in ${left} minute${left === 1 ? "" : "s"} (limit ${limit} minutes)${keep}.${extend}`);
      notify(canExtend ? `runcoder stops in ${left} minutes${keep}: press e in its window to add ${s.extendMinutes}` : `runcoder stops in ${left} minutes${keep}`);
    }
    if (minutes >= limit) {
      if (s.extendMinutes > 0 && inUse()) {
        limit += s.extendMinutes;
        warned = false;
        say(`You are still using it: extended by ${s.extendMinutes} minutes, now stops by itself after ${limit} minutes (cost so far about ${costSoFar()}).`);
        notify(`runcoder still in use: extended by ${s.extendMinutes} minutes`);
        continue;
      }
      say(`Reached the ${limit}-minute limit; shutting down.`);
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

// quit() ends the run with cleanup and exit code 0 (q pressed).
export async function cmdUp(s, argv, quit) {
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
  const problem = settingsProblem(s) || shapeProblem(s);
  if (problem) die(`${problem} Nothing was started.`);
  state.s = s;
  startKeyboard(s.interactive);
  await lock();
  say(`runcoder: ${s.model} on ${s.gpus === 0.5 ? "half a" : "a"} Cloud Run GPU (${s.gpu}), for Qwen Code in ${workdir}. Log: ${logFile}`);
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
  try {
    state.relay = await new Relay(s.port, s.tunnelPort).start();
  } catch {
    die(`Port ${s.port} is already in use on this machine by another program. Free it or set RUNCODER_PORT.`);
  }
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
  // From the deploy on, q stops the run at once, also during the deploy, download and warm-up.
  quitOnQ(() => {
    say("q pressed.");
    quit();
  });
  state.deploying = deploy(
    s,
    () => {
      state.own = true;
      state.deployStart ||= Date.now(); // a fallback region keeps counting from the first attempt
    },
    () => state.cleaning, // cleanup has started: no next region
  );
  const region = await state.deploying;
  state.deploying = null;
  if (state.cleaning) return; // cleanup ends the run (and deletes what the deploy made)
  if (region !== s.regions[0]) state.c = await cost.loadCost(s, region); // prices differ by region
  const tunnel = (state.tunnel = new Tunnel(s, region));
  tunnel.start();
  await waitForTunnel(s, tunnel);
  await waitForModel(s, region, tunnel, costSoFar);
  await warmModel(s);
  notify("runcoder is ready");
  await openQwen(s, workdir, mode);
  await session(s, workdir, tunnel, region, state.relay);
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

export async function cmdCredit(s, argv = []) {
  if (!s.project) die("No Google Cloud project is set. Run: runcoder setup");
  if (argv[0] === "--left") {
    // The balance as Billing > Credits shows it now: the sum of "Remaining value" of the credits.
    const left = argv[1] ?? "";
    if (!/^\d+(\.\d+)?$/.test(left)) die("Give the credit left as a number, like: runcoder credit --left 14.84");
    s.creditLeft = Number(left);
    s.creditAt = new Date().toISOString();
    writeConfigFile({ RUNCODER_CREDIT_LEFT: left, RUNCODER_CREDIT_AT: s.creditAt });
    say(`Saved: ${left} credit left at ${s.creditAt}. runcoder now subtracts what Cloud Run bills from here on.`);
    const recent = (await cost.loadCost({ ...s, creditLeft: null })).sessions.filter((r) => Date.now() - r.start.getTime() < 86400e3);
    if (recent.length) {
      const sum = recent.reduce((a, r) => a + r.cost, 0);
      say(`Billing > Credits can run up to a day behind. Runs in the last 24 hours cost about ${sum.toFixed(2)}; if the page did not include them yet, save the balance minus that.`);
    }
  } else if (argv.length) die(`Unknown option: ${argv[0]} (see: runcoder help)`);
  const c = await cost.loadCost(s);
  say(`Cloud Run runs in ${s.project} this billing month (${c.month}, Pacific time), as Google bills them:`);
  if (!c.sessions.length) say("  none yet");
  for (const r of c.sessions) {
    const when = r.start.toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
    const price = r.priced === false ? "price unknown (not in Google's price list)" : cost.money(c, r.cost);
    console.log(`  ${when}  ${r.region.padEnd(12)} ${r.minutes.toFixed(1).padStart(6)} min  ${price}${r.gpus === 0.5 ? "  (half GPU)" : ""}${r.service !== s.service ? `  (service ${r.service})` : ""}`);
  }
  if (cost.costKnown(c)) {
    const unpriced = c.sessions.filter((r) => r.priced === false).length;
    const without = unpriced ? ` (not counting ${unpriced} run${unpriced === 1 ? "" : "s"} whose region has no price)` : "";
    say(`Total ${cost.money(c, cost.monthUsed(c))}${without}: GPU time plus CPU and memory beyond Cloud Run's free tier (${cost.money(c, c.freeLeft)} of it left this month).`);
    say(`Rate now: ${cost.rateLine(c)}.`);
  }
  say(`Prices: ${c.prices}. Billed minutes are a few minutes behind.`);
  if (cost.creditEnabled(c)) {
    say(cost.creditLine(c));
    say("Billing > Credits in the Cloud console is exact but runs up to a day behind, and includes anything else on the billing account.");
    if (!c.balance) say("If your credits stack up and carry over, save the balance it shows instead: runcoder credit --left AMOUNT");
  } else say("Credit tracking is off (run: runcoder credit --left AMOUNT with the balance from Billing > Credits).");
}

export function cmdDown(s) {
  if (!s.project) die("No Google Cloud project is set. Run: runcoder setup");
  state.s = s;
  state.own = true; // cleanup deletes and confirms
  say(`Deleting any ${s.service} service in ${s.project}...`);
}
