// Tunnel and server trouble, a second copy, a stale lock, a slow deploy, an unexpected error, a busy
// port, status/down, failed deletes, leftovers.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sandbox, start, once, startGoogle, noService, touch, fake, setReady, calls, killLeftovers, sleep, PORT, ROOT, windows } from "./helpers.mjs";
import { startOllama } from "./fake/ollama.mjs";
import { readFileSync } from "node:fs";
import { google } from "./helpers.mjs";
import { alive } from "../src/proc.mjs";

let server;
before(async () => (server = await startGoogle()));
after(() => server.close());

// The whole gcloud process tree, as a crash would end it: on Windows a plain kill would end only
// the gcloud.cmd wrapper and leave the proxy under it holding the port.
const killProxy = async (ctx) => {
  const { readFileSync } = await import("node:fs");
  const { killTree } = await import("../src/proc.mjs");
  killTree(Number(readFileSync(`${ctx.state}/proxy.pid`, "utf8")));
};

test("the tunnel dies mid-session: reopened, no re-download", async () => {
  const ctx = sandbox("t5");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  setReady(ctx, 0);
  await killProxy(ctx);
  assert.ok(await r.waitFor("The tunnel stopped; reopening it.", 20), r.out());
  await sleep(5);
  assert.ok(!r.has("lost the model"), r.out());
  r.press("q");
  assert.equal(await r.done(), 0, r.out());
  assert.ok(noService(ctx));
});

test("the server lost the model: detected after retries, downloaded again", async () => {
  const ctx = sandbox("t6");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  setReady(ctx, 10); // the restarted fake stays empty longer than the three retries (1s apart in tests)
  await killProxy(ctx);
  assert.ok(await r.waitFor("lost the model", 40), r.out());
  assert.ok(await r.waitFor("runcoder is ready again", 90), r.out());
  r.press("q");
  assert.equal(await r.done(), 0, r.out());
  assert.ok(noService(ctx));
});

test("a brief hiccup is not reported as a lost model", async () => {
  const ctx = sandbox("t24");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  // In tests the keep-alive checks every half second and retries 1s apart: an empty model for 1.5s
  // is seen, but is back before the third retry, and a lost model would be reported within 4s.
  touch(ctx, "empty");
  await sleep(1.5);
  rmSync(fake(ctx, "empty"));
  await sleep(5);
  assert.ok(!r.has("lost the model"), r.out());
  r.press("q");
  await r.done();
  assert.ok(noService(ctx));
});

test("a second copy is refused and leaves the first alone", async () => {
  const ctx = sandbox("t7");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  const second = await once(ctx, ["-n", ctx.work], { RUNCODER_PORT: String(PORT + 2) });
  assert.equal(second.code, 1);
  assert.match(second.out, /already running/);
  assert.ok(existsSync(fake(ctx, "svc-us-central1")));
  r.press("q");
  await r.done();
  assert.ok(noService(ctx));
});

test("a lock left by a process ID another program now has is taken over", async () => {
  const ctx = sandbox("t7b");
  mkdirSync(ctx.state, { recursive: true });
  // This test process is alive, but is not the runcoder whose command line the lock records.
  writeFileSync(join(ctx.state, "lock"), JSON.stringify({ pid: process.pid, command: "node /old/runcoder/bin/runcoder.mjs -n /work" }));
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.ok(!r.has("already running"), r.out());
  r.press("q");
  assert.equal(await r.done(), 0, r.out());
  assert.ok(noService(ctx));
  assert.ok(!existsSync(join(ctx.state, "lock")));
});

test("a deploy still running when cleanup's wait ends is deleted once it ends", async () => {
  const ctx = sandbox("t29");
  writeFileSync(fake(ctx, "deploy_seconds"), "8");
  // A time scale of 0.005 makes cleanup's 600-second wait for the deploy 3 seconds.
  const r = start(ctx, ["-n", ctx.work], { env: { RUNCODER_TIME_SCALE: "0.005" } });
  assert.ok(await r.waitFor("Starting the GPU server in us-central1", 30), r.out());
  r.press("q");
  assert.ok(await r.waitFor("deleting again as soon as it ends", 30), r.out());
  assert.equal(await r.done(60), 0, r.out());
  assert.ok(r.has("Done: runcoder is deleted"), r.out());
  assert.ok(noService(ctx), calls(ctx)); // the fake service only appears when the deploy ends
});

test("an unexpected error is shown with the log path, and everything is deleted", async () => {
  const ctx = sandbox("t30", { readyAfter: 30 });
  const preload = pathToFileURL(join(ROOT, "tests", "fake", "unexpected-error.mjs")).href;
  const r = start(ctx, ["-n", ctx.work], { env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${preload}` } });
  assert.equal(await r.done(60), 1, r.out());
  assert.ok(r.has("ERROR: Error: fake unexpected error"), r.out());
  assert.ok(r.has("Full log: "), r.out());
  assert.ok(r.has("Done: runcoder is deleted"), r.out());
  assert.ok(noService(ctx), calls(ctx));
});

test("a port used by another program is refused before anything starts", async () => {
  const ctx = sandbox("t8");
  const other = await startOllama({ port: PORT, model: "x" });
  const r = await once(ctx, ["-n", ctx.work]);
  other.close();
  assert.match(r.out, new RegExp(`Port ${PORT} is already in use`));
  assert.doesNotMatch(calls(ctx), /run deploy|services delete/);
});

test("status and down", async () => {
  const ctx = sandbox("t9");
  assert.match((await once(ctx, ["status"])).out, /Nothing is running/);
  touch(ctx, "svc-europe-west4");
  assert.match((await once(ctx, ["status"])).out, /exists in: europe-west4/);
  assert.match((await once(ctx, ["down"])).out, /Done: runcoder is deleted/);
  assert.ok(noService(ctx));
  assert.match((await once(ctx, ["down"])).out, /Done: runcoder is deleted/);
});

test("a delete that keeps failing is reported loudly; down finishes it", async () => {
  const ctx = sandbox("t10");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  touch(ctx, "deletefail");
  r.press("q");
  assert.equal(await r.done(200), 1, r.out());
  assert.ok(r.has("Could not confirm that runcoder is deleted"), r.out());
  rmSync(fake(ctx, "deletefail"));
  assert.match((await once(ctx, ["down"])).out, /Done: runcoder is deleted/);
  assert.ok(noService(ctx));
});

test("a leftover service in another region is deleted too", async () => {
  const ctx = sandbox("t11", { touch: ["svc-europe-west4"] });
  const r = start(ctx);
  assert.ok(await r.waitFor("from an earlier run still exists in: europe-west4", 30), r.out());
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  r.press("q");
  await r.done();
  assert.ok(noService(ctx));
});

test("killed outright: the next run closes the old tunnel and deletes the old service", { skip: windows && "kill -9 differs on Windows" }, async () => {
  const ctx = sandbox("t22");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  r.child.kill("SIGKILL");
  await r.exit;
  await sleep(1);
  const next = start(ctx);
  assert.ok(await next.waitFor("Closing a tunnel left behind", 30), next.out());
  assert.ok(await next.waitFor("Press q here", 60), next.out());
  next.press("q");
  assert.equal(await next.done(), 0, next.out());
  assert.ok(noService(ctx));
  killLeftovers(ctx);
});

// The keep-awake helpers are stubs (tests/fake/bin) that hold nothing but last as long as the real
// ones would: systemd-inhibit as long as the command it runs, caffeinate -w until runcoder ends.
test("killed outright: the keep-awake helper ends too", { skip: windows && "kill -9 differs on Windows" }, async () => {
  const ctx = sandbox("b33-awake");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  const helper = Number(readFileSync(fake(ctx, "awake.pid"), "utf8"));
  assert.ok(alive(helper), "no keep-awake helper is running");
  r.child.kill("SIGKILL");
  await r.exit;
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) {
    await sleep(0.5);
    gone = !alive(helper);
  }
  if (!gone) process.kill(helper);
  killLeftovers(ctx);
  await once(ctx, ["down"]);
  assert.ok(gone, "the keep-awake helper outlived the killed run by 20 seconds");
});

test("status and down find the service in a region outside RUNCODER_REGIONS", async () => {
  const ctx = sandbox("b33-region");
  touch(ctx, "svc-asia-southeast1");
  assert.match((await once(ctx, ["status"])).out, /runcoder exists in: asia-southeast1\./);
  const down = await once(ctx, ["down"]);
  assert.match(down.out, /Deleting runcoder in asia-southeast1/);
  assert.match(down.out, /Done: runcoder is deleted/);
  assert.ok(!existsSync(fake(ctx, "svc-asia-southeast1")));
});

test("status counts the active instances of every series", async () => {
  const ctx = sandbox("b33-active");
  touch(ctx, "svc-us-central1");
  google.active = [["us-central1", 1], ["asia-southeast1", 1]];
  const out = (await once(ctx, ["status"])).out;
  google.active = [];
  assert.match(out, /Active instances now: 2\./);
});

test("a session whose service runcoder down deleted says so and ends", async () => {
  const ctx = sandbox("b33-deleted");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.match((await once(ctx, ["down"])).out, /Done: runcoder is deleted/);
  assert.ok(await r.waitFor("no longer exists", 30), r.out());
  assert.equal(await r.done(60), 0, r.out());
  assert.ok(r.has("Done: runcoder is deleted"), r.out());
  assert.ok(noService(ctx));
  assert.ok(!existsSync(join(ctx.state, "lock")));
});
