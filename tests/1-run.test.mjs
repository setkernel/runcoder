// A normal run, Ctrl+C, closing the window, q during start-up, and falling back to the second region.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox, start, startGoogle, noService, touch, fake, calls, killLeftovers, windows } from "./helpers.mjs";
import http from "node:http";
import { PORT } from "./helpers.mjs";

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
  // The default image is pinned by digest, so a tag pushed again cannot change what is deployed.
  assert.match(calls(ctx), /run deploy \S+ --region=\S+ --image=ollama\/ollama:0\.40\.19@sha256:7e8c7ba387b11b09dcce1eff1118b1ab433564ed263434a7730c209f2ee346f4 /);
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

// A closed window takes the terminal with it: every later write fails. Destroying the pipes makes
// runcoder's writes fail the same way (EPIPE here, EIO on a real terminal).
test("closing the window after the terminal is gone still deletes everything", { skip: windows && "signals differ on Windows" }, async () => {
  const ctx = sandbox("t3b");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  r.child.stdout.destroy();
  r.child.stderr.destroy();
  r.child.kill("SIGHUP");
  assert.equal(await r.done(60), 129);
  assert.ok(noService(ctx), calls(ctx));
  const logs = readdirSync(join(ctx.state, "logs")).map((f) => readFileSync(join(ctx.state, "logs", f), "utf8")).join("");
  assert.match(logs, /Done: runcoder is deleted/);
  assert.ok(!existsSync(join(ctx.state, "lock")));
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

test("q during the download deletes everything", async () => {
  const ctx = sandbox("t2q", { readyAfter: 30 });
  const r = start(ctx);
  assert.ok(await r.waitFor("Downloading", 30), r.out());
  r.press("q");
  assert.equal(await r.done(30), 0, r.out());
  assert.ok(!r.has("Model downloaded"), r.out()); // stopped at once, not when the session began
  assert.ok(r.has("q pressed."), r.out());
  assert.ok(r.has("Done: runcoder is deleted"), r.out());
  assert.ok(noService(ctx), calls(ctx));
});

test("q during the deploy: no next region is tried, everything is deleted", async () => {
  const ctx = sandbox("t4q");
  touch(ctx, "deployfail-us-central1");
  writeFileSync(fake(ctx, "deploy_seconds"), "3");
  const r = start(ctx);
  assert.ok(await r.waitFor("Starting the GPU server in us-central1", 30), r.out());
  r.press("q");
  assert.equal(await r.done(60), 0, r.out());
  assert.ok(r.has("Done: runcoder is deleted"), r.out());
  assert.doesNotMatch(calls(ctx), /run deploy \S+ --region=europe-west4/);
  assert.ok(noService(ctx), calls(ctx));
});

// A web page can make the browser send requests to 127.0.0.1; under another host name (DNS
// rebinding) it could also read the answers. The relay answers only its own address.
test("the relay refuses a request for another host name", async () => {
  const ctx = sandbox("b33-relay");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  const status = (host) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: PORT, path: "/api/tags", headers: { Host: host } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        })
        .on("error", reject);
    });
  assert.equal(await status(`attacker.example:${PORT}`), 403);
  assert.equal(await status("127.0.0.1"), 403);
  assert.equal(await status(`127.0.0.1:${PORT}`), 200);
  assert.equal(await status(`localhost:${PORT}`), 200);
  r.press("q");
  assert.equal(await r.done(), 0, r.out());
  assert.ok(noService(ctx));
});
