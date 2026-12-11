// Cost and credit from Google's billed time, price list and free tier (fake APIs).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox, start, once, startGoogle, noService, calls, google, sleep } from "./helpers.mjs";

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
  assert.match(c, /about CA\$12\.37 of CA\$14\.24 \(CA\$1\.87 billed by Cloud Run in this project, about 226 more GPU minutes\)/);
});

test("credit counts every Cloud Run service in the project, also one under an earlier name", async () => {
  const ctx = sandbox("t20b", { billed: [...hour, ["us-central1", "coder-00003-xyz", 3600, "coder"]] });
  const c = (await once(ctx, ["credit"])).out;
  assert.match(c, /60\.0 min {2}CA\$1\.87 {2}\(service coder\)/);
  assert.match(c, /CA\$3\.74 billed by Cloud Run in this project/);
});

test("a saved balance: subtracts only what was billed after it was read", async () => {
  // The fake bills one hour ending 10 minutes ago.
  let ctx = sandbox("t20c", { billed: hour });
  const before = new Date(Date.now() - 2 * 3600e3).toISOString();
  let c = (await once(ctx, ["credit"], { RUNCODER_CREDIT_LEFT: "20", RUNCODER_CREDIT_AT: before })).out;
  assert.match(c, /Credit left: about CA\$18\.13 \(CA\$20\.00 on Billing > Credits at .*, minus CA\$1\.87 billed by Cloud Run since/);
  assert.doesNotMatch(c, /carry over/);

  ctx = sandbox("t20d", { billed: hour });
  c = (await once(ctx, ["credit", "--left", "9.5"])).out;
  assert.match(c, /Saved: 9\.5 credit left at /);
  assert.match(c, /Runs in the last 24 hours cost about 1\.87; if the page did not include them yet, save the balance minus that\./);
  assert.match(c, /Credit left: about CA\$9\.50 \(CA\$9\.50 on Billing > Credits/);
  assert.match(readFileSync(ctx.conf, "utf8"), /^RUNCODER_CREDIT_LEFT=9\.5$/m);
  // The monthly figure no longer applies: a run sees the balance, not 14.24 minus this month.
  const r = start(ctx);
  assert.ok(await r.waitFor("Credit left: about CA$9.50", 30), r.out());
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  r.press("q");
  await r.done();
  assert.equal((await once(ctx, ["credit", "--left", "lots"])).code, 1);
});

test("credit used up: asks first, n stops, y goes ahead at the full rate", async () => {
  const used = [["us-central1", "runcoder-00001-bbb", 20000]];
  let ctx = sandbox("t21", { billed: used });
  let r = start(ctx);
  assert.ok(await r.waitFor("looks USED UP: CA$17.78 billed by Cloud Run in this project", 20), r.out());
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

// ---------------------------------------------------------------- half a GPU (RUNCODER_GPUS=0.5)
const half = { RUNCODER_GPUS: "0.5" };

test("half a GPU: half the GPU price, 10 CPU and 40Gi, and the size recorded in the revision", async () => {
  const ctx = sandbox("t30");
  const r = start(ctx, ["-n", ctx.work], { env: half });
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.ok(r.has("on half a Cloud Run GPU (nvidia-rtx-pro-6000)"), r.out());
  assert.ok(r.has("It bills CA$0.94 per hour while Cloud Run's free CPU and memory last (about 334 more minutes), then CA$2.27"), r.out());
  assert.ok(r.has("about 573 more GPU minutes"), r.out());
  r.press("q");
  await r.done();
  assert.ok(noService(ctx));
  assert.match(calls(ctx), /gcloud \S+ --quiet beta run deploy .*--cpu=10 --memory=40Gi --gpu=0\.5 --gpu-type=nvidia-rtx-pro-6000 .*--revision-suffix=g50c10m40-[a-z0-9]+ /);
});

test("half a GPU deploys only where Cloud Run offers it", async () => {
  const ctx = sandbox("t34", { touch: ["deployfail-us-central1"] });
  const r = await once(ctx, ["-n", ctx.work], half);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Could not start the GPU server in any of: us-central1\./);
  assert.doesNotMatch(calls(ctx), /run deploy \S+ --region=europe-west4/);
  assert.ok(noService(ctx));
});

test("a full GPU records its size too", async () => {
  const ctx = sandbox("t31");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  r.press("q");
  await r.done();
  assert.doesNotMatch(calls(ctx), /beta run deploy/);
  assert.match(calls(ctx), /run deploy .*--cpu=20 --memory=80Gi --gpu=1 --gpu-type=nvidia-rtx-pro-6000 .*--revision-suffix=g100c20m80-[a-z0-9]+ /);
});

test("each session is priced at the size it ran; older revisions as a full GPU", async () => {
  const ctx = sandbox("t32", {
    billed: [
      ["us-central1", "runcoder-00001-aaa", 3600],
      ["us-central1", "runcoder-g50c10m40-mq3x2k9", 3600],
    ],
  });
  const c = (await once(ctx, ["credit"], half)).out;
  assert.match(c, /us-central1\s+60\.0 min {2}CA\$1\.87\n/);
  assert.match(c, /us-central1\s+60\.0 min {2}CA\$0\.94 {2}\(half GPU\)/);
  assert.match(c, /Total CA\$2\.81: /);
});

test("a size Cloud Run would refuse stops before anything starts; down still works", async () => {
  const ctx = sandbox("t33");
  for (const [env, says] of [
    [{ RUNCODER_GPUS: "0.5", RUNCODER_GPU: "nvidia-l4" }, /Half a GPU exists only for nvidia-rtx-pro-6000/],
    [{ RUNCODER_GPUS: "0.5", RUNCODER_CPU: "20" }, /Half an RTX PRO 6000 needs 10, 12, 14 or 16 CPU/],
    [{ RUNCODER_GPUS: "0.5", RUNCODER_MEMORY: "80Gi" }, /40Gi to 4Gi per CPU/],
    [{ RUNCODER_GPUS: "0.5", RUNCODER_REGIONS: "europe-west4" }, /Half an RTX PRO 6000 runs only in us-central1 for now/],
    [{ RUNCODER_GPUS: "2" }, /RUNCODER_GPUS must be 1 or 0\.5, not 2/],
    [{ RUNCODER_CPU: "8" }, /A full RTX PRO 6000 needs at least 20 CPU and 80Gi/],
  ]) {
    const r = await once(ctx, ["-n", ctx.work], env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, says);
    assert.match(r.out, /Nothing was started/);
  }
  assert.doesNotMatch(calls(ctx), /run deploy/);
  assert.equal((await once(ctx, ["down"], { RUNCODER_GPUS: "2" })).code, 0);
});

test("a setting out of its range stops before anything starts, naming the range; down still works", async () => {
  const ctx = sandbox("b33-settings");
  for (const [env, says] of [
    [{ RUNCODER_TICK: "0" }, /RUNCODER_TICK must be more than 0 seconds, not 0\./],
    [{ RUNCODER_MAX_MINUTES: "-5" }, /RUNCODER_MAX_MINUTES must be 0 or more minutes, not -5\./],
    [{ RUNCODER_EXTEND_MINUTES: "-1" }, /RUNCODER_EXTEND_MINUTES must be 0 or more minutes/],
    [{ RUNCODER_QWEN_IDLE_MINUTES: "-1" }, /RUNCODER_QWEN_IDLE_MINUTES must be 0 or more minutes/],
    [{ RUNCODER_IDLE_MINUTES: "-1" }, /RUNCODER_IDLE_MINUTES must be 0 or more minutes/],
    [{ RUNCODER_PULL_TIMEOUT_MINUTES: "-1" }, /RUNCODER_PULL_TIMEOUT_MINUTES must be 0 or more minutes/],
    [{ RUNCODER_CREDIT_ANSWER_MINUTES: "-1" }, /RUNCODER_CREDIT_ANSWER_MINUTES must be 0 or more minutes/],
    [{ RUNCODER_PORT: "0" }, /RUNCODER_PORT must be a whole number from 1 to 65534 .*, not 0\./],
    [{ RUNCODER_PORT: "65535" }, /RUNCODER_PORT must be a whole number from 1 to 65534/],
    [{ RUNCODER_PORT: "8080.5" }, /RUNCODER_PORT must be a whole number from 1 to 65534/],
    [{ RUNCODER_CONTEXT: "0" }, /RUNCODER_CONTEXT must be a whole number of tokens above 0, not 0\./],
    [{ RUNCODER_CONTEXT: "1000.5" }, /RUNCODER_CONTEXT must be a whole number of tokens above 0/],
    [{ RUNCODER_GPU: "nvidia-h100" }, /RUNCODER_GPU must be nvidia-rtx-pro-6000 or nvidia-l4, not nvidia-h100\./],
    [{ RUNCODER_REGIONS: "," }, /RUNCODER_REGIONS must name at least one Cloud Run region/],
    [{ RUNCODER_IDLE_MINUTES: "soon" }, /RUNCODER_IDLE_MINUTES must be a number, not "soon"\./],
  ]) {
    const r = await once(ctx, ["-n", ctx.work], env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, says);
    assert.match(r.out, /Nothing was started/);
  }
  assert.doesNotMatch(calls(ctx), /run deploy/);
  assert.ok(!existsSync(join(ctx.state, "lock")));
  const down = await once(ctx, ["down"], { RUNCODER_TICK: "0", RUNCODER_PORT: "abc", RUNCODER_MAX_MINUTES: "-1" });
  assert.equal(down.code, 0, down.out);
  assert.match(down.out, /Done: runcoder is deleted/);
});

test("a run billed outside RUNCODER_REGIONS is priced at its own region's prices, or marked unknown", async () => {
  const ctx = sandbox("b33-prices", {
    billed: [
      ["asia-southeast1", "runcoder-00001-aaa", 3600],
      ["me-west1", "runcoder-00002-bbb", 3600],
    ],
  });
  const c = (await once(ctx, ["credit"], { RUNCODER_FREE_TIER: "0" })).out;
  assert.match(c, /asia-southeast1\s+60\.0 min {2}CA\$9\.08\n/); // twice us-central1's CA$4.54
  assert.match(c, /me-west1\s+60\.0 min {2}price unknown \(not in Google's price list\)/);
  assert.match(c, /Total CA\$9\.08 .*not counting 1 run whose region has no price/);
});

// ---------------------------------------------------------------- the credit runs out mid-session
// 10000 billed seconds with no free tier cost CA$12.61; a credit of CA$12.64 leaves 3 cents, which
// a fake session uses up about 20 seconds after its server starts.
const nearlyUsed = [["us-central1", "runcoder-00001-ccc", 10000]];
const tight = { RUNCODER_FREE_TIER: "0", RUNCODER_MONTHLY_CREDIT: "12.64", RUNCODER_CREDIT_ANSWER_MINUTES: "0.5" };
const asked = "Press y to keep going, anything else to shut down.";

test("credit runs out mid-session: asks, and anything but y deletes everything", async () => {
  const ctx = sandbox("t40", { billed: nearlyUsed });
  const r = start(ctx, ["-n", ctx.work], { env: tight });
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.ok(!r.has(asked), r.out()); // not asked before the credit is actually gone
  assert.ok(await r.waitFor(asked, 90), r.out());
  assert.ok(r.has("From now on this session is charged to your card at CA$4.54 per hour."), r.out());
  r.press("n");
  assert.equal(await r.done(60), 0, r.out());
  assert.ok(r.has("Done: runcoder is deleted"), r.out());
  assert.ok(noService(ctx));
});

test("credit runs out mid-session: y keeps going until q", async () => {
  const ctx = sandbox("t41", { billed: nearlyUsed });
  const r = start(ctx, ["-n", ctx.work], { env: tight });
  assert.ok(await r.waitFor(asked, 120), r.out());
  r.press("y");
  assert.ok(await r.waitFor("Going on; this session is now charged to your card.", 10), r.out());
  await sleep(4);
  assert.ok(!r.has("shutting down"), r.out());
  assert.equal(r.child.exitCode, null);
  r.press("q");
  await r.done(60);
  assert.ok(noService(ctx));
});

test("credit runs out mid-session: no answer shuts down by itself", async () => {
  const ctx = sandbox("t42", { billed: nearlyUsed });
  const r = start(ctx, ["-n", ctx.work], { env: tight });
  assert.ok(await r.waitFor(asked, 120), r.out());
  assert.ok(await r.waitFor("No answer in 0.5 minutes; shutting down.", 30), r.out());
  await r.done(60);
  assert.ok(noService(ctx));
});

test("credit runs out without a keyboard: shuts down unless RUNCODER_ALLOW_PAID=1", async () => {
  let ctx = sandbox("t43", { billed: nearlyUsed });
  const r = await once(ctx, ["-n", ctx.work], tight);
  assert.match(r.out, /no keyboard to ask on; shutting down so nothing more is charged/);
  assert.ok(noService(ctx));

  ctx = sandbox("t44", { billed: nearlyUsed });
  const p = start(ctx, ["-n", ctx.work], { env: { ...tight, RUNCODER_ALLOW_PAID: "1", RUNCODER_MAX_MINUTES: "3" }, keyboard: false });
  assert.ok(await p.waitFor("RUNCODER_ALLOW_PAID=1: carrying on, charged to your card", 120), p.out());
  await p.done(120); // the 3-minute limit (36 seconds at test speed) ends it
  assert.ok(p.has("minute limit; shutting down"), p.out());
  assert.ok(noService(ctx));
});
