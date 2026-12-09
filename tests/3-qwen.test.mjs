// Qwen Code: its window, idle shutdown, q closes it, the resume choices; limits, login, bad folder.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { sandbox, start, once, startGoogle, noService, touch, calls, sleep, ROOT, PORT } from "./helpers.mjs";
import { startOllama } from "./fake/ollama.mjs";

let server;
before(async () => (server = await startGoogle()));
after(() => server.close());

const job = (ctx) => JSON.parse(readFileSync(join(ctx.state, "qwen-window.json"), "utf8"));
// Opens the Qwen Code window the way the terminal would, with a stand-in for Qwen Code itself.
function openWindow(ctx, { real = false } = {}) {
  const file = join(ctx.state, "qwen-window.json");
  if (!real) writeFileSync(file, JSON.stringify({ ...job(ctx), entry: join(ROOT, "tests", "fake", "qwen-stub.mjs") }));
  return spawn(process.execPath, [join(ROOT, "src", "qwen-window.mjs"), file], { stdio: "ignore" });
}
const qwenPid = (ctx) => Number(readFileSync(join(ctx.state, "qwen.pid"), "utf8"));

test("the window runs the installed Qwen Code", async () => {
  const ctx = sandbox("q0");
  const r = start(ctx);
  assert.ok(await r.waitFor("Open Qwen Code yourself", 60), r.out());
  const file = join(ctx.state, "qwen-window.json");
  writeFileSync(file, JSON.stringify({ ...job(ctx), args: ["--version"] }));
  const w = spawn(process.execPath, [join(ROOT, "src", "qwen-window.mjs"), file]);
  let text = "";
  w.stdout.on("data", (d) => (text += d));
  await new Promise((res) => w.on("exit", res));
  assert.match(text, /^0\.28\.7/m);
  // nothing leaves this computer except the model's own traffic
  const settings = JSON.parse(readFileSync(join(ctx.data, "qwen-home", "settings.json"), "utf8"));
  assert.deepEqual([settings.privacy.usageStatisticsEnabled, settings.telemetry.enabled, settings.general.enableAutoUpdate], [false, false, false]);
  // the model server's own output stays out of Cloud Logging except warnings and errors
  assert.match(calls(ctx), /,OLLAMA_FLASH_ATTENTION=1,OLLAMA_KV_CACHE_TYPE=q8_0 /);
  assert.match(calls(ctx), /--args=-c,ollama serve 2>&1 \| grep --line-buffered -iE 'level=\(warn\|error\)\|panic\|out of memory\|cuda error\|failed' & sleep 5; until ollama pull /);
  r.press("q");
  await r.done();
});

test("Qwen Code closed: runcoder notices and shuts down after the idle time", async () => {
  const ctx = sandbox("t12");
  const r = start(ctx, undefined, { env: { RUNCODER_QWEN_IDLE_MINUTES: "0" } });
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  const w = openWindow(ctx);
  await sleep(6);
  assert.equal(qwenPid(ctx), w.pid);
  w.kill();
  assert.ok(await r.waitFor("Qwen Code was closed", 20), r.out());
  assert.ok(await r.waitFor("has been closed for 0 minutes; shutting down", 20), r.out());
  assert.equal(await r.done(), 0);
  assert.ok(noService(ctx));
});

test("q closes a running Qwen Code too", async () => {
  const ctx = sandbox("t13");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  const w = openWindow(ctx);
  await sleep(4);
  r.press("q");
  assert.ok(await r.waitFor("Closed Qwen Code.", 20), r.out());
  await r.done();
  await sleep(1);
  assert.notEqual(w.exitCode ?? w.signalCode, null, "the Qwen Code window is still running");
  assert.ok(noService(ctx));
});

test("a refused second run does not close the first run's Qwen Code", async () => {
  const ctx = sandbox("t19");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  const w = openWindow(ctx);
  await sleep(4);
  const second = await once(ctx, ["-n", ctx.work], { RUNCODER_PORT: String(PORT + 2) });
  assert.match(second.out, /already running/);
  assert.doesNotMatch(second.out, /Closed Qwen Code/);
  assert.equal(w.exitCode, null, "Qwen Code was closed");
  r.press("q");
  await r.done();
  assert.ok(noService(ctx));
});

test("the time limit stops the run", async () => {
  const ctx = sandbox("t14");
  const r = start(ctx, undefined, { env: { RUNCODER_MAX_MINUTES: "0" } });
  assert.ok(await r.waitFor("Reached the 0-minute limit", 60), r.out());
  await r.done();
  assert.ok(noService(ctx));
});

// At test speed a minute is 12 seconds. With a 1-minute limit the warning comes at once.
test("e at the warning extends the time limit; with no e it stops at the new limit", async () => {
  const ctx = sandbox("t14b");
  const r = start(ctx, undefined, { env: { RUNCODER_MAX_MINUTES: "1", RUNCODER_EXTEND_MINUTES: "1" } });
  assert.ok(await r.waitFor("Stopping by itself in 1 minute (limit 1 minutes) unless you are still using it. Press e to add another 1 minutes.", 60), r.out());
  r.press("e");
  assert.ok(await r.waitFor("Extended by 1 minutes: now stops by itself after 2 minutes.", 10), r.out());
  assert.ok(await r.waitFor("(limit 2 minutes) unless you are still using it. Press e", 10), r.out()); // asked again near the new end
  assert.ok(await r.waitFor("Reached the 2-minute limit; shutting down.", 60), r.out());
  assert.ok(!r.has("Reached the 1-minute limit"), r.out());
  await r.done();
  assert.ok(noService(ctx));
});

test("extending is off with RUNCODER_EXTEND_MINUTES=0 and without a keyboard", async () => {
  let ctx = sandbox("t14c");
  const r = start(ctx, undefined, { env: { RUNCODER_MAX_MINUTES: "1", RUNCODER_EXTEND_MINUTES: "0" } });
  assert.ok(await r.waitFor("Stopping by itself in 1 minute (limit 1 minutes).", 60), r.out());
  r.press("e");
  assert.ok(await r.waitFor("Reached the 1-minute limit; shutting down.", 60), r.out());
  assert.ok(!r.has("Press e") && !r.has("Extended"), r.out());
  await r.done();
  assert.ok(noService(ctx));

  ctx = sandbox("t14d");
  const n = await once(ctx, ["-n", ctx.work], { RUNCODER_MAX_MINUTES: "1" });
  assert.match(n.out, /Reached the 1-minute limit/);
  assert.doesNotMatch(n.out, /Press e|extend it near the end/);
});

// Qwen Code's requests reach the model through runcoder's relay on RUNCODER_PORT; this sends them the same way.
function useModel(r) {
  const timer = setInterval(() => {
    fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })
      .then((res) => res.arrayBuffer())
      .catch(() => {});
  }, 1000);
  return () => clearInterval(timer);
}

test("in use at the time limit: extends by itself instead of stopping; stops once unused", async () => {
  const ctx = sandbox("t14e");
  const r = start(ctx, undefined, { env: { RUNCODER_MAX_MINUTES: "1", RUNCODER_EXTEND_MINUTES: "1", RUNCODER_IDLE_MINUTES: "1" }, keyboard: false });
  assert.ok(await r.waitFor("Stopping by itself in 1 minute (limit 1 minutes) unless you are still using it.", 60), r.out());
  const stop = useModel(r); // from the start, so the 1-minute idle stop never comes while it is used
  assert.ok(await r.waitFor("You are still using it: extended by 1 minutes, now stops by itself after 2 minutes", 30), r.out());
  stop();
  assert.ok(!r.has("Reached the 1-minute limit"), r.out());
  // Unused from here: it stops (the idle stop or the next limit, whichever comes first).
  assert.ok(await r.waitFor("shutting down", 60), r.out());
  await r.done();
  assert.ok(noService(ctx));
});

// Qwen Code cancels an answer (Esc) by closing its request. The server writes one answer at a time
// (OLLAMA_NUM_PARALLEL=1), so a cancelled answer the relay kept open would hold up the next one.
test("a request Qwen Code cancels is cancelled on the server too", async () => {
  const { Relay } = await import("../src/relay.mjs");
  let serverSawClose = false;
  const model = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const timer = setInterval(() => res.write("data: token\n\n"), 50);
    res.on("close", () => {
      clearInterval(timer);
      serverSawClose = true;
    });
  });
  await new Promise((res) => model.listen(0, "127.0.0.1", res));
  const relay = await new Relay(0, model.address().port).start();
  const cancel = new AbortController();
  const res = await fetch(`http://127.0.0.1:${relay.server.address().port}/v1/chat/completions`, { method: "POST", body: "{}", signal: cancel.signal });
  await res.body.getReader().read(); // the answer has started
  assert.equal(relay.inFlight, 1);
  cancel.abort();
  await sleep(1.5);
  relay.close();
  model.closeAllConnections();
  model.close();
  assert.ok(serverSawClose, "the server is still writing the cancelled answer");
  assert.equal(relay.inFlight, 0);
});

test("unused: warns, use cancels the warning, then stops after the idle time", async () => {
  const ctx = sandbox("t14f");
  const r = start(ctx, undefined, { env: { RUNCODER_IDLE_MINUTES: "1" } });
  assert.ok(await r.waitFor("Not used for 1 minute; stopping in 1 minute unless you use it (or press e).", 60), r.out());
  const stop = useModel(r);
  await sleep(8);
  stop();
  assert.ok(!r.has("shutting down"), r.out());
  assert.ok(await r.waitFor("Not used for 1 minute; shutting down.", 60), r.out());
  assert.equal(r.out().match(/stopping in 1 minute unless/g)?.length, 2, r.out()); // warned again after the use
  await r.done();
  assert.ok(noService(ctx));
});

test("not logged in: explains, starts nothing", async () => {
  const ctx = sandbox("t15", { touch: ["loggedout"] });
  const r = await once(ctx, ["-n", ctx.work]);
  assert.match(r.out, /gcloud auth login/);
  assert.doesNotMatch(calls(ctx), /run deploy/);
});

test("a download that never finishes gives up and deletes", async () => {
  const ctx = sandbox("t16", { readyAfter: 999 });
  const r = start(ctx, undefined, { env: { RUNCODER_PULL_TIMEOUT_MINUTES: "0" } });
  assert.ok(await r.waitFor("was not ready after 0 minutes", 60), r.out());
  await r.done();
  assert.ok(noService(ctx));
});

test("a missing folder is refused", async () => {
  const ctx = sandbox("t17");
  const r = await once(ctx, ["/no/such/folder"]);
  assert.match(r.out, /Folder not found/);
  assert.doesNotMatch(calls(ctx), /run deploy/);
});

test("help and version", async () => {
  const ctx = sandbox("t18");
  assert.match((await once(ctx, ["help"])).out, /runcoder status/);
  assert.match((await once(ctx, ["version"])).out, /^runcoder \d+\.\d+\.\d+/);
});

test("resume: asks when sessions exist; c, r, -p and a new session", async () => {
  const ctx = sandbox("t23");
  // a real Qwen Code session for the folder, made against the fake model
  const first = start(ctx); // writes Qwen Code's settings
  assert.ok(await first.waitFor("Press q here", 60), first.out());
  first.press("q");
  await first.done();
  const ollama = await startOllama({ port: PORT, model: "qwen3.8:27b-q8_0" });
  const { qwenEntry } = await import("../src/qwen.mjs");
  const env = { ...ctx.env, QWEN_HOME: join(ctx.data, "qwen-home"), OPENAI_API_KEY: "ollama" };
  await new Promise((res) => spawn(process.execPath, [qwenEntry(), "say hi"], { cwd: ctx.work, env, stdio: "ignore" }).on("exit", res));
  ollama.close();
  assert.ok(existsSync(join(ctx.data, "qwen-home")));

  let r = start(ctx, [ctx.work]);
  assert.ok(await r.waitFor("Press c to continue the latest", 40), r.out());
  r.press("c");
  assert.ok(await r.waitFor("will continue the latest session", 5), r.out());
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.deepEqual(job(ctx).args, ["--continue"]);
  r.press("r");
  await sleep(4);
  assert.deepEqual(job(ctx).args, ["--continue"]);
  r.press("q");
  await r.done();

  r = start(ctx, ["-p", ctx.work]);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.deepEqual(job(ctx).args, ["--resume"]);
  r.press("q");
  await r.done();

  r = start(ctx, [ctx.work]);
  assert.ok(await r.waitFor("Press c to continue", 40), r.out());
  r.press("x");
  assert.ok(await r.waitFor("will start a new session", 5), r.out());
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.deepEqual(job(ctx).args, []);
  r.press("q");
  await r.done();
  assert.ok(noService(ctx));
});
