// Settings, folders and the config file.
//
// Every setting is a RUNCODER_* variable. The config file (written by `runcoder setup`) holds
// KEY=value lines and is read as data, never run. A variable set in the environment wins over the
// file, so `RUNCODER_MAX_MINUTES=60 runcoder` changes one run.

import { readFileSync, mkdirSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

const env = process.env;
const home = homedir();
const windows = process.platform === "win32";

// Folders: XDG on macOS and Linux (and anywhere the XDG variables are set); on Windows the config
// is in %APPDATA%\runcoder and the rest in %LOCALAPPDATA%\runcoder.
const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
const xdg = (v, unix, win) => (env[v] ? join(env[v], "runcoder") : windows ? win : join(home, ...unix, "runcoder"));
export const paths = {
  configFile: env.RUNCODER_CONFIG || join(xdg("XDG_CONFIG_HOME", [".config"], join(env.APPDATA || join(home, "AppData", "Roaming"), "runcoder")), "config"),
  state: xdg("XDG_STATE_HOME", [".local", "state"], join(local, "runcoder", "state")), // lock, logs, price cache, Qwen Code launcher
  data: xdg("XDG_DATA_HOME", [".local", "share"], join(local, "runcoder", "data")), // Qwen Code's settings and saved sessions
};
paths.logs = join(paths.state, "logs");
paths.lock = join(paths.state, "lock");
paths.qwenPid = join(paths.state, "qwen.pid");
paths.proxyPid = join(paths.state, "proxy.pid");
paths.qwenHome = join(paths.data, "qwen-home");

export function readConfigFile(file = paths.configFile) {
  const values = {};
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return values;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(RUNCODER_[A-Z0-9_]+)=(.*)$/);
    if (!m) continue;
    let v = m[2].replace(/\s+#.*$/, "").trim();
    const q = v.match(/^"(.*)"$|^'(.*)'$/);
    if (q) v = q[1] ?? q[2];
    values[m[1]] = v;
  }
  return values;
}

export const configExists = () => existsSync(paths.configFile);

// Writes the setup values, keeping any other RUNCODER_* lines the user added.
export function writeConfigFile(values, file = paths.configFile) {
  const keep = Object.entries(readConfigFile(file)).filter(([k]) => !(k in values));
  const lines = [
    `# runcoder settings, written by runcoder setup on ${new Date().toISOString().slice(0, 10)}. Any RUNCODER_* setting`,
    "# can go here; see the README for the list. Lines are KEY=value; nothing here is run as code.",
    ...Object.entries(values).map(([k, v]) => `${k}=${v}`),
    ...keep.map(([k, v]) => `${k}=${v}`),
  ];
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.new`, lines.join("\n") + "\n");
  renameSync(`${file}.new`, file);
}

export function loadSettings() {
  const file = readConfigFile();
  const get = (k, d) => env[`RUNCODER_${k}`] ?? file[`RUNCODER_${k}`] ?? d;
  const num = (k, d) => {
    const v = Number(get(k, d));
    if (!Number.isFinite(v)) throw new Error(`RUNCODER_${k} must be a number`);
    return v;
  };
  const s = {
    project: get("PROJECT", ""), // Google Cloud project (runcoder setup asks)
    regions: get("REGIONS", "us-central1 europe-west4").split(/\s+/).filter(Boolean), // tried in order
    service: get("SERVICE", "runcoder"), // Cloud Run service name
    model: get("MODEL", "qwen3.8:27b-q8_0"), // any Ollama model that fits the GPU
    context: num("CONTEXT", 131072), // tokens
    gpu: get("GPU", "nvidia-rtx-pro-6000"), // Cloud Run GPU type: nvidia-rtx-pro-6000 or nvidia-l4
    cpu: num("CPU", 20), // vCPU; Cloud Run ties the memory range to it
    memory: get("MEMORY", "80Gi"),
    image: get("IMAGE", "ollama/ollama:0.40.19"),
    port: num("PORT", 11435), // local end of the private tunnel
    maxMinutes: num("MAX_MINUTES", 150), // hard stop for one session
    qwenIdleMinutes: num("QWEN_IDLE_MINUTES", 15), // shut down this long after Qwen Code closes
    pullTimeoutMinutes: num("PULL_TIMEOUT_MINUTES", 45),
    open: get("OPEN", "auto"), // auto | none (print the command instead)
    tick: num("TICK", 30), // seconds between keep-alive checks
    monthlyCredit: num("MONTHLY_CREDIT", 0), // monthly Google Cloud credit to track; 0 = off
    currency: get("CURRENCY", "USD"), // the billing account's currency (setup detects it)
    freeTier: get("FREE_TIER", "1") !== "0", // off if other Cloud Run use on the account takes it
    allowPaid: get("ALLOW_PAID", "0") === "1", // lets a run without a keyboard go past the credit
    creditAnswerMinutes: num("CREDIT_ANSWER_MINUTES", 5), // time to answer when the credit runs out mid-session
    // For tests: shorter waits, where Google's APIs are, and keys typed through a pipe count as a keyboard.
    timeScale: num("TIME_SCALE", 1), // multiplies the retry gaps and the length of a minute for the timers
    monitoringApi: get("MONITORING_API", "https://monitoring.googleapis.com"),
    billingApi: get("BILLING_API", "https://cloudbilling.googleapis.com"),
    interactive: process.stdin.isTTY === true || env.RUNCODER_INTERACTIVE === "1",
  };
  s.baseUrl = `http://localhost:${s.port}`;
  return s;
}
