// Tunnel and server trouble, a second copy, a busy port, status/down, failed deletes, leftovers.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync, existsSync } from "node:fs";
import { sandbox, start, once, startGoogle, noService, touch, fake, setReady, calls, killLeftovers, sleep, PORT, windows } from "./helpers.mjs";
import { startOllama } from "./fake/ollama.mjs";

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
  setReady(ctx, 40); // the restarted fake stays empty longer than the three retries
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
  touch(ctx, "empty");
  await sleep(7);
  rmSync(fake(ctx, "empty"));
  await sleep(12);
  assert.ok(!r.has("lost the model"), r.out());
  r.press("q");
  await r.done();
  assert.ok(noService(ctx));
});

test("a second copy is refused and leaves the first alone", async () => {
  const ctx = sandbox("t7");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  const second = await once(ctx, ["-n", ctx.work], { RUNCODER_PORT: String(PORT + 1) });
  assert.equal(second.code, 1);
  assert.match(second.out, /already running/);
  assert.ok(existsSync(fake(ctx, "svc-us-central1")));
  r.press("q");
  await r.done();
  assert.ok(noService(ctx));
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
