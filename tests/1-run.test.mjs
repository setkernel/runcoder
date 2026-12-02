// A normal run, Ctrl+C, closing the window, and falling back to the second region.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sandbox, start, startGoogle, noService, touch, killLeftovers, windows } from "./helpers.mjs";

let server;
before(async () => (server = await startGoogle()));
after(() => server.close());

test("a normal run: download progress, warm speed, q deletes everything", async () => {
  const ctx = sandbox("t1", { readyAfter: 6 });
  const r = start(ctx);
  assert.ok(await r.waitFor("download: 54% 16 GB/ 30 GB 59 MB/s 4m01s", 40), r.out());
  assert.ok(await r.waitFor("writes about 60 tokens/s", 40), r.out());
  assert.ok(await r.waitFor("Press q here", 10), r.out());
  r.press("q");
  assert.equal(await r.done(), 0, r.out());
  assert.ok(r.has("Done: runcoder is deleted"), r.out());
  assert.ok(noService(ctx));
  killLeftovers(ctx);
});

test("Ctrl+C during the download deletes everything and exits 130", { skip: windows && "signals differ on Windows" }, async () => {
  const ctx = sandbox("t2", { readyAfter: 30 });
  const r = start(ctx);
  assert.ok(await r.waitFor("Downloading", 30), r.out());
  r.child.kill("SIGINT");
  assert.equal(await r.done(30), 130, r.out());
  assert.ok(r.has("Done: runcoder is deleted"), r.out());
  assert.ok(noService(ctx));
});

test("closing the window (SIGHUP) deletes everything", { skip: windows && "signals differ on Windows" }, async () => {
  const ctx = sandbox("t3");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  r.child.kill("SIGHUP");
  await r.done(30);
  assert.ok(r.has("Done: runcoder is deleted"), r.out());
  assert.ok(noService(ctx));
});

test("falls back to the next region and cleans both", async () => {
  const ctx = sandbox("t4");
  touch(ctx, "deployfail-us-central1");
  const r = start(ctx);
  assert.ok(await r.waitFor("GPU server is up in europe-west4", 60), r.out());
  assert.ok(r.has("Could not start in us-central1: ERROR: (gcloud.run.deploy) fake capacity error"), r.out());
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  r.press("q");
  assert.equal(await r.done(), 0, r.out());
  assert.ok(noService(ctx));
});
