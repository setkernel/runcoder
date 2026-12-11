// The private tunnel to the server (`gcloud run services proxy`), and the model on it.

import { readFileSync, writeFileSync, rmSync } from "node:fs";
import net from "node:net";
import { paths } from "./config.mjs";
import { gcloud } from "./cloud.mjs";
import { start, alive, commandOf, killTree, has, sleep } from "./proc.mjs";
import { say, warn, die, log } from "./ui.mjs";

export class Tunnel {
  constructor(s, region) {
    this.s = s;
    this.region = region;
    this.child = null;
  }
  start() {
    if (this.closed) return; // cleanup closed it; a loop still running must not reopen it
    this.stop();
    const s = this.s;
    this.child = start("gcloud", [`--project=${s.project}`, "--quiet", "run", "services", "proxy", s.service, `--region=${this.region}`, `--port=${s.tunnelPort}`], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    this.child.stderr?.on("data", (d) => log(`proxy: ${String(d).trim()}`));
    writeFileSync(paths.proxyPid, String(this.child.pid ?? ""));
  }
  stop() {
    if (this.child) {
      killTree(this.child.pid);
      this.child = null;
    }
    rmSync(paths.proxyPid, { force: true });
  }
  close() {
    this.closed = true;
    this.stop();
  }
  alive() {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }
}

// HTTP status for a path on the tunnel, or 0 if nothing answers.
export async function httpCode(s, path, seconds = 20) {
  try {
    const res = await fetch(`${s.baseUrl}${path}`, { signal: AbortSignal.timeout(seconds * 1000) });
    await res.arrayBuffer();
    return res.status;
  } catch {
    return 0;
  }
}
export async function modelReady(s) {
  try {
    const res = await fetch(`${s.baseUrl}/api/tags`, { signal: AbortSignal.timeout(20000) });
    const body = await res.json();
    return (body.models || []).some((m) => m.name === s.model || m.model === s.model);
  } catch {
    return false;
  }
}

// A run killed outright (kill -9, power loss) leaves its tunnel holding the port; close only that.
// True if nothing on this computer holds the port on 127.0.0.1.
function canListen(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

// The relay needs RUNCODER_PORT and the tunnel the port above it. A tunnel left behind by an
// earlier run is closed; anything else holding either port stops the run before anything bills.
export async function freePort(s) {
  const ports = [s.port, s.tunnelPort];
  const free = async () => (await Promise.all(ports.map(canListen))).every(Boolean);
  if (await free()) return;
  let pid = 0;
  try {
    pid = Number(readFileSync(paths.proxyPid, "utf8"));
  } catch {}
  if (pid && alive(pid) && (await commandOf(pid)).includes(`run services proxy ${s.service}`)) {
    warn(`Closing a tunnel left behind by an earlier run (process ${pid}).`);
    killTree(pid);
    rmSync(paths.proxyPid, { force: true });
    await sleep(2);
  }
  for (const port of ports) if (!(await canListen(port))) die(`Port ${port} is already in use on this machine by another program. Free it or set RUNCODER_PORT (runcoder uses it and the port above it).`);
}

export async function waitForTunnel(s, tunnel) {
  say(`Opening a private tunnel to the server on 127.0.0.1:${s.port}...`);
  for (let i = 0; i < 60; i++) {
    if ((await httpCode(s, "/api/tags", 30)) === 200) return;
    if (!tunnel.alive()) tunnel.start();
    await sleep(2);
  }
  die("The tunnel to Cloud Run did not come up.");
}

// Ollama's progress bar arrives as log lines full of terminal codes; keep "54% 16 GB/ 30 GB 59 MB/s 4m01s".
async function pullProgress(s, region) {
  const r = await gcloud(s, ["run", "services", "logs", "read", s.service, `--region=${region}`, "--limit=40"]);
  const lines = r.stdout
    .split(/\r?\n/)
    .filter((l) => l.includes("GB/"))
    .map((l) =>
      l
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
        .replace(/pulling manifest.*/, "")
        .replace(/[^ -~]+/g, "")
        .replace(/.*pulling [0-9a-f]+: */, "")
        .replace(/.*runcoder-import: */, "")
        .replace(/ +/g, " ")
        .trim(),
    );
  return lines.pop() || "";
}

export async function waitForModel(s, region, tunnel, costSoFar) {
  const deadline = Date.now() + s.pullTimeoutMinutes * 60e3 * s.timeScale;
  let last = "";
  say(`Downloading ${s.model} to the server (about 10 minutes for 30 GB)...`);
  while (!(await modelReady(s))) {
    if (Date.now() > deadline) die(`The model was not ready after ${s.pullTimeoutMinutes} minutes.`);
    if (!tunnel.alive()) {
      warn("The tunnel stopped; reopening it.");
      tunnel.start();
    }
    const progress = await pullProgress(s, region);
    if (progress && progress !== last) {
      say(`  download: ${progress}   (cost so far about ${costSoFar()})`);
      last = progress;
    }
    await sleep(Math.min(15, s.tick));
  }
  say("Model downloaded.");
}

async function generate(s, prompt, maxTokens) {
  const res = await fetch(`${s.baseUrl}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: s.model, prompt, stream: false, keep_alive: -1, think: false, options: { num_predict: maxTokens } }),
    signal: AbortSignal.timeout(900e3),
  });
  return res.json();
}

// Loads the model onto the GPU, then times a third answer: the first ones include the GPU's
// one-time warm-up and read far slower (qwen4 on half an RTX PRO 6000: 23 and 63 tokens/s, then 155).
export async function warmModel(s) {
  const t0 = Date.now();
  say("Loading the model onto the GPU (about a minute)...");
  let first;
  try {
    first = await generate(s, "Say OK.", 8);
  } catch (e) {
    die(`The model did not answer a test request (${e.message}).`);
  }
  log(JSON.stringify(first).slice(0, 400));
  if (first?.done !== true) die(`The model's test answer was not complete: ${JSON.stringify(first).slice(0, 200)}`);
  let second;
  try {
    await generate(s, "Write a Python function that checks whether a number is prime.", 128);
    second = await generate(s, "Write a Python function that reverses a string.", 128);
  } catch (e) {
    die(`The model did not answer a second test request (${e.message}).`);
  }
  const secs = Math.round((Date.now() - t0) / 1000);
  if (second?.eval_count && second?.eval_duration) {
    say(`Model is ready after ${secs}s and writes about ${Math.round(second.eval_count / (second.eval_duration / 1e9))} tokens/s.`);
  } else say(`Model is ready after ${secs}s.`);
}

// Keeps this computer from sleeping while runcoder runs. Returns the helper process, if any. Each
// helper ends by itself once runcoder has ended, however it ended (also kill -9): caffeinate -w
// and the PowerShell loop watch runcoder's process ID, and so does the loop systemd-inhibit runs.
export async function keepAwake() {
  if (process.platform === "darwin") return start("caffeinate", ["-i", "-w", String(process.pid)]);
  if (process.platform === "win32") {
    const ps = `$t=Add-Type -PassThru -Name P -Namespace W -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; while(Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue){ [void]$t::SetThreadExecutionState(0x80000001); Start-Sleep 30 }`;
    return start("powershell.exe", ["-NoProfile", "-Command", ps]);
  }
  if (await has("systemd-inhibit")) {
    const watch = 'while kill -0 "$1" 2>/dev/null; do sleep 5; done';
    return start("systemd-inhibit", ["--what=idle:sleep", "--who=runcoder", "--why=GPU session running", "sh", "-c", watch, "sh", String(process.pid)]);
  }
  return null;
}
