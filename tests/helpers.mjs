// Test helpers: a sandbox per test (its own config, state and data folders and fake gcloud
// state), runcoder started as a child process with keys fed through stdin, and a fake Cloud
// Monitoring and price list. Nothing reaches Google.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, delimiter, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { killTree } from "../src/proc.mjs";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const BIN = join(ROOT, "bin", "runcoder.mjs");
// The test files run in parallel, each in its own process, so each has its own four local ports
// (PORT to PORT + 3: a run uses PORT for its relay and PORT + 1 for its tunnel, a second run the two above) from the number its name starts with.
const fileNumber = Number(basename(process.argv[1] ?? "").match(/^(\d+)-/)?.[1] ?? 0);
export const PORT = 18435 + 4 * fileNumber;
export const windows = process.platform === "win32";
const TMP = join(ROOT, "tests", "tmp");

// ---------------------------------------------------------------- fake Google APIs
const PRICES = {
  "NVIDIA RTX Pro 6000 GPU with no zonal redundancy": 520091,
  "NVIDIA L4 GPU with no zonal redundancy": 265870,
  "Services CPU (Instance-based billing)": 25632,
  "Services Memory (Instance-based billing)": 2848,
};
export const google = { billed: [], down: false, calls: [], url: "", hf: {} };
export async function startGoogle() {
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    google.calls.push(path);
    const json = (o, code = 200) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(o));
    };
    if (google.down) return json({ error: { message: "down" } }, 503);
    // Hugging Face's file list, for models built on the server from parts
    const hf = path.match(/^\/api\/models\/([^/]+\/[^/]+)\/tree\/main\/(.+)$/);
    if (hf) {
      if (!google.hf[`${hf[1]}/${hf[2]}`]) return json({ error: "not found" }, 404);
      return json(google.hf[`${hf[1]}/${hf[2]}`]);
    }
    if (path.endsWith("/skus")) {
      const skus = [];
      for (const region of ["us-central1", "europe-west4"])
        for (const [name, nanos] of Object.entries(PRICES))
          skus.push({ description: `${name} in ${region}`, pricingInfo: [{ pricingExpression: { tieredRates: [{ startUsageAmount: 0, unitPrice: { units: "0", nanos } }] } }] });
      // A region outside the default RUNCODER_REGIONS, at twice the price.
      for (const [name, nanos] of Object.entries(PRICES))
        skus.push({ description: `${name} in asia-southeast1`, pricingInfo: [{ pricingExpression: { tieredRates: [{ startUsageAmount: 0, unitPrice: { units: "0", nanos: 2 * nanos } }] } }] });
      return json({ skus });
    }
    // Active instances (runcoder status): one series per [region, count] in google.active.
    if (path.endsWith("/timeSeries") && decodeURIComponent(req.url).includes("instance_count")) {
      const timeSeries = (google.active || []).map(([region, n]) => ({ resource: { labels: { location: region } }, points: [{ value: { int64Value: String(n) } }] }));
      return json(timeSeries.length ? { timeSeries } : {});
    }
    if (path.endsWith("/timeSeries")) {
      const end = new Date(Date.now() - 600e3).toISOString();
      const timeSeries = google.billed.map(([region, rev, seconds, service = "runcoder"]) => ({
        resource: { labels: { location: region, revision_name: rev, service_name: service } },
        points: [{ interval: { endTime: end }, value: { doubleValue: seconds } }],
      }));
      return json(timeSeries.length ? { timeSeries } : {});
    }
    json({ error: "not found" }, 404);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  google.url = `http://127.0.0.1:${server.address().port}`;
  return server;
}

// ---------------------------------------------------------------- sandboxes
// A fresh fake Google Cloud and, unless config is false, a set-up config file.
export function sandbox(name, { config = true, billed = [], googleDown = false, touch = [], readyAfter = 2 } = {}) {
  const dir = join(TMP, name);
  rmSync(dir, { recursive: true, force: true });
  const ctx = {
    dir,
    fake: join(dir, "fake"),
    work: join(dir, "work"),
    state: join(dir, "state", "runcoder"),
    data: join(dir, "data", "runcoder"),
    conf: join(dir, "config", "runcoder", "config"),
  };
  for (const d of [ctx.fake, ctx.work, dirname(ctx.conf)]) mkdirSync(d, { recursive: true });
  if (config) writeFileSync(ctx.conf, "RUNCODER_PROJECT=test-project\nRUNCODER_CURRENCY=CAD\nRUNCODER_MONTHLY_CREDIT=14.24\n");
  for (const f of touch) writeFileSync(join(ctx.fake, f), "");
  writeFileSync(join(ctx.fake, "ready_after"), String(readyAfter));
  google.billed = billed;
  google.down = googleDown;
  google.calls = [];
  ctx.env = {
    ...process.env,
    PATH: `${join(ROOT, "tests", "fake", "bin")}${delimiter}${process.env.PATH}`,
    FAKE_DIR: ctx.fake,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_DATA_HOME: join(dir, "data"),
    RUNCODER_PORT: String(PORT),
    // A keep-alive check every half second, its retries 1s apart (5s by default), deletes retried
    // 2s apart (10s), and a minute of 12s for the idle, time-limit and download timers.
    RUNCODER_TICK: "0.5",
    RUNCODER_TIME_SCALE: "0.2",
    RUNCODER_OPEN: "none",
    RUNCODER_MONITORING_API: google.url,
    RUNCODER_BILLING_API: google.url,
    RUNCODER_HF_API: google.url,
  };
  return ctx;
}
export const fake = (ctx, f) => join(ctx.fake, f);
export const touch = (ctx, f) => writeFileSync(fake(ctx, f), "");
export const setReady = (ctx, seconds) => writeFileSync(fake(ctx, "ready_after"), String(seconds));
export const calls = (ctx) => (existsSync(fake(ctx, "calls.log")) ? readFileSync(fake(ctx, "calls.log"), "utf8") : "");
export const noService = (ctx) => !calls(ctx) || !["us-central1", "europe-west4"].some((r) => existsSync(fake(ctx, `svc-${r}`)));

// ---------------------------------------------------------------- running runcoder
// Starts runcoder; keys typed with run.press() reach it as a keyboard would.
export function start(ctx, args = ["-n", ctx.work], { env = {}, keyboard = true } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    env: { ...ctx.env, ...(keyboard ? { RUNCODER_INTERACTIVE: "1" } : {}), ...env },
    stdio: [keyboard ? "pipe" : "ignore", "pipe", "pipe"],
  });
  let text = "";
  child.stdout.on("data", (d) => (text += d));
  child.stderr.on("data", (d) => (text += d));
  const exit = new Promise((r) => child.on("exit", (code, signal) => r(code ?? signal)));
  return {
    child,
    out: () => text,
    has: (s) => text.includes(s),
    press: (k) => child.stdin.write(k),
    exit,
    async waitFor(s, seconds = 60) {
      const end = Date.now() + seconds * 1000;
      while (Date.now() < end) {
        if (text.includes(s)) return true;
        if (child.exitCode !== null && !text.includes(s)) {
          await sleep(0.2);
          return text.includes(s);
        }
        await sleep(0.25);
      }
      return false;
    },
    async done(seconds = 150) {
      const t = setTimeout(() => child.kill("SIGKILL"), seconds * 1000);
      const code = await exit;
      clearTimeout(t);
      if (keyboard) child.stdin.end();
      return code;
    },
  };
}
// Runs runcoder to the end without a keyboard: { code, out }.
export async function once(ctx, args, env = {}) {
  const r = start(ctx, args, { env, keyboard: false });
  const code = await r.done(120);
  return { code, out: r.out() };
}
export const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

// Kills a tunnel or Qwen Code window a test left running.
export function killLeftovers(ctx) {
  for (const f of ["proxy.pid", "qwen.pid"]) {
    try {
      killTree(Number(readFileSync(join(ctx.state, f), "utf8")));
    } catch {}
  }
}
