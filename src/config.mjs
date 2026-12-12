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
    `# runcoder settings, written by runcoder on ${new Date().toISOString().slice(0, 10)}. Any RUNCODER_* setting`,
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
  // An empty value counts as not set: `RUNCODER_MAX_MINUTES=` must not read as 0.
  const set = (v) => (v?.trim() ? v : undefined);
  const get = (k, d) => set(env[`RUNCODER_${k}`]) ?? set(file[`RUNCODER_${k}`]) ?? d;
  // A value that is not a number is noted and its default used, so `runcoder down` still works;
  // settingsProblem() refuses to start a run with it.
  const settingErrors = [];
  const num = (k, d) => {
    const v = Number(get(k, d));
    if (Number.isFinite(v)) return v;
    settingErrors.push(`RUNCODER_${k} must be a number, not ${JSON.stringify(get(k, d))}.`);
    return d;
  };
  const s = {
    project: get("PROJECT", ""), // Google Cloud project (runcoder setup asks)
    regions: get("REGIONS", "us-central1 europe-west4").split(/\s+/).filter(Boolean), // tried in order
    service: get("SERVICE", "runcoder"), // Cloud Run service name
    model: get("MODEL", "qwen3.8:27b-q8_0"), // any Ollama model that fits the GPU
    context: num("CONTEXT", 131072), // tokens
    gpu: get("GPU", "nvidia-rtx-pro-6000"), // Cloud Run GPU type: nvidia-rtx-pro-6000 or nvidia-l4
    gpus: num("GPUS", 1), // 1, or 0.5 for half an RTX PRO 6000 (48 GB, Cloud Run preview)
    cpu: num("CPU", get("GPUS", "1") === "0.5" ? 10 : 20), // vCPU; Cloud Run ties the memory range to it
    memory: get("MEMORY", get("GPUS", "1") === "0.5" ? "40Gi" : "80Gi"),
    // Pinned by digest, as qwen3.8's image in src/models.mjs; change the two together.
    image: get("IMAGE", "ollama/ollama:0.40.19@sha256:7e8c7ba387b11b09dcce1eff1118b1ab433564ed263434a7730c209f2ee346f4"),
    // The identity the server runs as: an account with no roles (runcoder setup makes it), so the
    // model server can reach nothing else in the project. Unset: the project's default account.
    serviceAccount: get("SERVICE_ACCOUNT", ""),
    port: num("PORT", 11435), // local end of the private tunnel
    maxMinutes: num("MAX_MINUTES", 150), // hard stop for one session
    extendMinutes: num("EXTEND_MINUTES", 60), // e at the 10-minute warning adds this much; 0 = off
    qwenIdleMinutes: num("QWEN_IDLE_MINUTES", 15), // shut down this long after Qwen Code closes
    idleMinutes: num("IDLE_MINUTES", 30), // shut down after this long without a request from Qwen Code; 0 = off
    pullTimeoutMinutes: num("PULL_TIMEOUT_MINUTES", 45),
    open: get("OPEN", "auto"), // auto | none (print the command instead)
    tick: num("TICK", 30), // seconds between keep-alive checks
    monthlyCredit: num("MONTHLY_CREDIT", 0), // monthly Google Cloud credit to track; 0 = off
    // The credit balance as read on Billing > Credits, and when (runcoder credit --left AMOUNT
    // writes both). When set, it is used instead of MONTHLY_CREDIT: credits that stack and carry over.
    creditLeft: get("CREDIT_LEFT", "") === "" ? null : num("CREDIT_LEFT", 0),
    creditAt: get("CREDIT_AT", ""),
    currency: get("CURRENCY", "USD"), // the billing account's currency (setup detects it)
    freeTier: get("FREE_TIER", "1") !== "0", // off if other Cloud Run use on the account takes it
    allowPaid: get("ALLOW_PAID", "0") === "1", // lets a run without a keyboard go past the credit
    creditAnswerMinutes: num("CREDIT_ANSWER_MINUTES", 5), // time to answer when the credit runs out mid-session
    // For tests: shorter waits, where Google's APIs are, and keys typed through a pipe count as a keyboard.
    timeScale: num("TIME_SCALE", 1), // multiplies the retry gaps and the length of a minute for the timers
    monitoringApi: get("MONITORING_API", "https://monitoring.googleapis.com"),
    billingApi: get("BILLING_API", "https://cloudbilling.googleapis.com"),
    interactive: process.stdin.isTTY === true || env.RUNCODER_INTERACTIVE === "1",
    settingErrors,
  };
  // Qwen Code and runcoder talk to the relay (src/relay.mjs) on RUNCODER_PORT; the tunnel is one up.
  s.tunnelPort = s.port + 1;
  s.baseUrl = `http://127.0.0.1:${s.port}`;
  return s;
}

// ---------------------------------------------------------------- the server's size
// Memory in GiB from a Cloud Run value such as 80Gi, 512Mi or 40G.
export function parseMemory(m) {
  const n = parseFloat(m);
  if (/Mi$/.test(m)) return n / 1024;
  if (/G$/.test(m)) return (n * 1e9) / 2 ** 30;
  return n; // Gi
}

// How the server starts Ollama. Its output goes to the project's Cloud Logging (kept 30 days), so
// only warnings and errors pass: no prompt sizes, timings or chat template from the model server.
export const SERVE = "ollama serve 2>&1 | grep --line-buffered -iE 'level=(warn|error)|panic|out of memory|cuda error|failed' &";

// Half an RTX PRO 6000 is a Cloud Run preview, offered only here for now (Google's deploy error
// lists the regions); a full GPU may run in any region.
export const HALF_GPU_REGIONS = ["us-central1"];
export const deployRegions = (s) => (s.gpus === 0.5 ? s.regions.filter((r) => HALF_GPU_REGIONS.includes(r)) : s.regions);

// The Cloud Run GPU types runcoder can deploy and price.
export const GPU_TYPES = ["nvidia-rtx-pro-6000", "nvidia-l4"];

// Why a setting is out of its range, naming the setting and the range, or "" if all are in range.
// Checked with shapeProblem() before a run takes the lock or deploys anything; `runcoder down`
// does not check, so it works whatever the settings say.
export function settingsProblem(s) {
  if (s.settingErrors?.length) return s.settingErrors[0];
  if (!(s.tick > 0)) return `RUNCODER_TICK must be more than 0 seconds, not ${s.tick}.`;
  const minutes = {
    MAX_MINUTES: s.maxMinutes,
    EXTEND_MINUTES: s.extendMinutes,
    QWEN_IDLE_MINUTES: s.qwenIdleMinutes,
    IDLE_MINUTES: s.idleMinutes,
    PULL_TIMEOUT_MINUTES: s.pullTimeoutMinutes,
    CREDIT_ANSWER_MINUTES: s.creditAnswerMinutes,
  };
  for (const [k, v] of Object.entries(minutes)) if (!(v >= 0)) return `RUNCODER_${k} must be 0 or more minutes, not ${v}.`;
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65534) {
    return `RUNCODER_PORT must be a whole number from 1 to 65534 (the tunnel uses the port above it), not ${s.port}.`;
  }
  if (!Number.isInteger(s.context) || s.context < 1) return `RUNCODER_CONTEXT must be a whole number of tokens above 0, not ${s.context}.`;
  if (!GPU_TYPES.includes(s.gpu)) return `RUNCODER_GPU must be ${GPU_TYPES.join(" or ")}, not ${s.gpu}.`;
  if (!s.regions.length || !s.regions.every((r) => /^[a-z]+-[a-z]+\d+$/.test(r))) {
    return `RUNCODER_REGIONS must name at least one Cloud Run region, such as us-central1, separated by spaces, not "${s.regions.join(" ")}".`;
  }
  return "";
}

// Why Cloud Run would refuse this GPU, CPU and memory, or "" if it accepts them (Google's
// documented limits, checked before anything is deployed).
export function shapeProblem(s) {
  const gib = parseMemory(s.memory);
  const size = `RUNCODER_GPUS=${s.gpus}, RUNCODER_CPU=${s.cpu}, RUNCODER_MEMORY=${s.memory}`;
  if (s.gpus !== 1 && s.gpus !== 0.5) return `RUNCODER_GPUS must be 1 or 0.5, not ${s.gpus}.`;
  if (s.gpu === "nvidia-l4") {
    if (s.gpus !== 1) return "Half a GPU exists only for nvidia-rtx-pro-6000, not the L4.";
    if (s.cpu < 4 || gib < 16) return `The L4 needs at least 4 CPU and 16Gi of memory (${size}).`;
  } else if (s.gpu === "nvidia-rtx-pro-6000") {
    if (s.gpus === 1 && (s.cpu < 20 || gib < 80)) return `A full RTX PRO 6000 needs at least 20 CPU and 80Gi of memory (${size}).`;
    if (s.gpus === 0.5 && (![10, 12, 14, 16].includes(s.cpu) || gib < 40 || gib > 4 * s.cpu)) {
      return `Half an RTX PRO 6000 needs 10, 12, 14 or 16 CPU and 40Gi to 4Gi per CPU of memory (${size}).`;
    }
    if (s.gpus === 0.5 && !deployRegions(s).length) {
      return `Half an RTX PRO 6000 runs only in ${HALF_GPU_REGIONS.join(" ")} for now, not in RUNCODER_REGIONS=${s.regions.join(" ")}.`;
    }
  }
  return "";
}

// The size goes into the Cloud Run revision name (for example runcoder-g50c10m40-mq3x2k9), so
// each billed session is priced at the size it ran: Cloud Monitoring reports time per revision.
export const revisionSuffix = (s, now = Date.now()) =>
  `g${Math.round(s.gpus * 100)}c${Math.round(s.cpu)}m${Math.round(parseMemory(s.memory))}-${now.toString(36)}`;
export function revisionShape(name, s) {
  const m = /-g(\d+)c(\d+)m(\d+)-[a-z0-9]+$/.exec(name || "");
  if (m) return { gpus: Number(m[1]) / 100, cpu: Number(m[2]), gib: Number(m[3]) };
  // A revision from before sizes were recorded: those always ran a full GPU.
  return s.gpus === 1 ? { gpus: 1, cpu: s.cpu, gib: parseMemory(s.memory) } : { gpus: 1, cpu: 20, gib: 80 };
}
