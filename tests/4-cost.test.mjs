// Cost and credit from Google's billed time, price list and free tier (fake APIs).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sandbox, start, once, startGoogle, noService, calls, google } from "./helpers.mjs";

let server;
before(async () => (server = await startGoogle()));
after(() => server.close());
const hour = [["us-central1", "runcoder-00001-aaa", 3600]];

test("one billed hour costs only the GPU while the free tier lasts", async () => {
  const ctx = sandbox("t20", { billed: hour });
  const r = start(ctx);
  assert.ok(await r.waitFor("Credit left this month: about CA$12.37 of CA$14.24", 30), r.out());
  assert.ok(r.has("It bills CA$1.87 per hour while Cloud Run's free CPU and memory last (about 107 more minutes), then CA$4.54"), r.out());
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  r.press("q");
  await r.done();
  assert.match(r.out().split("Shutting down")[1], /Credit left this month: about CA\$12\.3/);
  const c = (await once(ctx, ["credit"])).out;
  assert.match(c, /us-central1\s+60\.0 min {2}CA\$1\.87/);
  assert.match(c, /Total CA\$1\.87: GPU time plus CPU and memory beyond Cloud Run's free tier \(CA\$4\.77 of it left/);
  assert.match(c, /about CA\$12\.37 of CA\$14\.24 \(CA\$1\.87 billed to runcoder, about 226 more GPU minutes\)/);
});

test("credit used up: asks first, n stops, y goes ahead at the full rate", async () => {
  const used = [["us-central1", "runcoder-00001-bbb", 20000]];
  let ctx = sandbox("t21", { billed: used });
  let r = start(ctx);
  assert.ok(await r.waitFor("looks USED UP: CA$17.78 billed to runcoder", 20), r.out());
  assert.ok(await r.waitFor("Press y to go ahead", 5), r.out());
  r.press("n");
  assert.equal(await r.done(), 1);
  assert.ok(r.has("Stopped before starting anything"), r.out());
  assert.doesNotMatch(calls(ctx), /run deploy/);

  ctx = sandbox("t21b", { billed: used });
  r = start(ctx);
  assert.ok(await r.waitFor("Press y to go ahead", 20), r.out());
  r.press("y");
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.ok(r.has("It bills CA$4.54 per hour while"), r.out());
  r.press("q");
  await r.done();
  assert.ok(noService(ctx));

  ctx = sandbox("t21c", { billed: used });
  const n = await once(ctx, ["-n", ctx.work]);
  assert.equal(n.code, 1);
  assert.match(n.out, /RUNCODER_ALLOW_PAID=1/);
  assert.doesNotMatch(calls(ctx), /run deploy/);
});

test("Google's APIs unreachable: costs unknown, the run still works and deletes", async () => {
  const ctx = sandbox("t25", { googleDown: true });
  const r = start(ctx);
  assert.ok(await r.waitFor("Could not read Google's price list", 30), r.out());
  assert.ok(await r.waitFor("Credit left this month: unknown", 5), r.out());
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.ok(!r.has("Press y"), r.out());
  r.press("q");
  await r.done();
  assert.ok(r.has("cost about an unknown amount"), r.out());
  assert.ok(noService(ctx));
});

test("the price list is cached for a week and used when Google is down", async () => {
  const ctx = sandbox("t26");
  await once(ctx, ["credit"]);
  await once(ctx, ["credit"]);
  assert.equal(google.calls.filter((p) => p.endsWith("/skus")).length, 1);
  assert.equal(google.calls.filter((p) => p.endsWith("/timeSeries")).length, 2);
  assert.ok(existsSync(join(ctx.state, "prices-CAD-nvidia-rtx-pro-6000.json")));
  google.down = true;
  assert.match((await once(ctx, ["credit"])).out, /Prices: Google's price list of/);
});

test("RUNCODER_FREE_TIER=0 charges CPU and memory from the first second", async () => {
  const ctx = sandbox("t27", { billed: hour });
  assert.match((await once(ctx, ["credit"], { RUNCODER_FREE_TIER: "0" })).out, /60\.0 min {2}CA\$4\.54/);
});

test("the L4 GPU is priced from its own price list entry", async () => {
  const ctx = sandbox("t28", { billed: hour });
  const r = await once(ctx, ["credit"], { RUNCODER_GPU: "nvidia-l4", RUNCODER_CPU: "8", RUNCODER_MEMORY: "32Gi" });
  assert.match(r.out, /60\.0 min {2}CA\$0\.96/);
});
