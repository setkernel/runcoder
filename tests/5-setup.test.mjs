// runcoder setup, the config file, and running before setup.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sandbox, start, once, startGoogle, calls } from "./helpers.mjs";

let server;
before(async () => (server = await startGoogle()));
after(() => server.close());
const conf = (ctx) => readFileSync(ctx.conf, "utf8");

test("setup from flags, without a keyboard", async () => {
  const ctx = sandbox("s1", { config: false });
  const r = await once(ctx, ["setup", "--project", "test-project", "--credit", "14.25", "--yes"]);
  assert.equal(r.code, 0, r.out);
  assert.match(conf(ctx), /^RUNCODER_PROJECT=test-project$/m);
  assert.match(conf(ctx), /^RUNCODER_CURRENCY=CAD$/m);
  assert.match(conf(ctx), /^RUNCODER_MONTHLY_CREDIT=14\.25$/m);
  assert.match(r.out, /Ready\. A GPU session bills CA\$1\.87 per hour/);
  assert.doesNotMatch(calls(ctx), /services enable|run deploy/);
  // the account shows on screen but never reaches the log, which users may share
  assert.match(r.out, /logged in as tester@example\.com/);
  const logs = readdirSync(join(ctx.state, "logs")).map((f) => readFileSync(join(ctx.state, "logs", f), "utf8")).join("");
  assert.match(logs, /logged in as <account>/);
  assert.doesNotMatch(logs, /@example\.com/);
});

test("setup with a keyboard: pick a project by number, agree to an API, type the credit", async () => {
  const ctx = sandbox("s2", { config: false, touch: ["apioff-monitoring.googleapis.com"] });
  const r = start(ctx, ["setup"]);
  assert.ok(await r.waitFor("Project to run the GPU in", 20), r.out());
  r.press("2\n");
  assert.ok(await r.waitFor("These APIs are off in test-project: monitoring.googleapis.com", 20), r.out());
  r.press("y");
  assert.ok(await r.waitFor("Monthly credit in CAD", 20), r.out());
  r.press("10\n");
  assert.equal(await r.done(60), 0, r.out());
  assert.match(conf(ctx), /^RUNCODER_PROJECT=test-project$/m); // gcloud's current project is other-project
  assert.match(conf(ctx), /^RUNCODER_MONTHLY_CREDIT=10$/m);
  assert.match(calls(ctx), /services enable monitoring\.googleapis\.com/);
});

test("saying no to an API stops without writing a config", async () => {
  const ctx = sandbox("s3", { config: false, touch: ["apioff-run.googleapis.com"] });
  const r = start(ctx, ["setup", "--project", "test-project", "--credit", "0"]);
  assert.ok(await r.waitFor("Turn them on now?", 20), r.out());
  r.press("n");
  assert.equal(await r.done(30), 1);
  assert.ok(r.has("runcoder needs run.googleapis.com"), r.out());
  assert.doesNotMatch(calls(ctx), /services enable/);
  assert.ok(!existsSync(ctx.conf));
});

test("billing off is explained", async () => {
  const ctx = sandbox("s4", { config: false, touch: ["nobilling"] });
  const r = await once(ctx, ["setup", "--project", "test-project", "--credit", "0", "--yes"]);
  assert.match(r.out, /Billing is not turned on for test-project/);
});

test("not logged in: setup says to run gcloud auth login", async () => {
  const ctx = sandbox("s9", { config: false, touch: ["loggedout"] });
  const r = await once(ctx, ["setup", "--project", "test-project", "--credit", "0", "--yes"]);
  assert.match(r.out, /gcloud is not logged in\. Run: gcloud auth login/);
});

test("a rerun keeps settings the user added", async () => {
  const ctx = sandbox("s5");
  appendFileSync(ctx.conf, "RUNCODER_MAX_MINUTES=60\n");
  await once(ctx, ["setup", "--project", "test-project", "--credit", "5", "--yes"]);
  assert.match(conf(ctx), /^RUNCODER_MAX_MINUTES=60$/m);
  assert.match(conf(ctx), /^RUNCODER_MONTHLY_CREDIT=5$/m);
});

test("running before setup asks for setup", async () => {
  const ctx = sandbox("s6", { config: false });
  assert.match((await once(ctx, ["-n", ctx.work])).out, /not set up yet\. Run: runcoder setup/);
});

test("the config file is data, never run; the environment overrides it", async () => {
  const ctx = sandbox("s7");
  const marker = join(ctx.dir, "ran");
  writeFileSync(ctx.conf, `RUNCODER_PROJECT=$(touch ${marker})\n`);
  await once(ctx, ["status"]);
  assert.ok(!existsSync(marker));
  const ctx2 = sandbox("s8");
  assert.match((await once(ctx2, ["status"], { RUNCODER_PROJECT: "from-env" })).out, /in from-env/);
});

// ---------------------------------------------------------------- choosing a model
test("runcoder models lists them and marks the one set now", async () => {
  const ctx = sandbox("s9");
  const r = await once(ctx, ["models"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1\. qwen4 +37 GB {2}half GPU \(48 GB\)/);
  assert.match(r.out, /6\. gpt-oss +65 GB {2}full GPU \(96 GB\)/);
  assert.match(r.out, /2\. qwen3\.8 .*<- set now/);
});

test("runcoder model NAME or number saves model, image and GPU size, keeping other settings", async () => {
  const ctx = sandbox("s10");
  appendFileSync(ctx.conf, "RUNCODER_MAX_MINUTES=60\n");
  let r = await once(ctx, ["model", "qwen4"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Saved: qwen4:35b-a3b \(37 GB\) on a half GPU/);
  assert.match(conf(ctx), /^RUNCODER_MODEL=qwen4:35b-a3b$/m);
  assert.match(conf(ctx), /^RUNCODER_IMAGE=ollama\/ollama:0\.40\.21$/m);
  assert.match(conf(ctx), /^RUNCODER_GPUS=0\.5$/m);
  assert.match(conf(ctx), /^RUNCODER_MAX_MINUTES=60$/m);
  assert.match(conf(ctx), /^RUNCODER_PROJECT=/m);
  assert.match((await once(ctx, ["models"])).out, /1\. qwen4 .*<- set now/);
  r = await once(ctx, ["model", "6"]);
  assert.match(r.out, /Saved: gpt-oss:120b \(65 GB\) on a full GPU/);
  assert.match(conf(ctx), /^RUNCODER_GPUS=1$/m);
  assert.equal(conf(ctx).match(/^RUNCODER_MODEL=/gm).length, 1);
});

test("an unknown model or no name without a keyboard changes nothing", async () => {
  const ctx = sandbox("s11");
  const before = conf(ctx);
  let r = await once(ctx, ["model", "llama9"]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /No model called llama9/);
  r = await once(ctx, ["model"]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Name the model: runcoder model NAME/);
  assert.equal(conf(ctx), before);
});

test("choosing a model points out settings that would get in its way", async () => {
  const ctx = sandbox("s12");
  appendFileSync(ctx.conf, "RUNCODER_CPU=20\nRUNCODER_MEMORY=80Gi\n");
  const r = await once(ctx, ["model", "qwen4"], { RUNCODER_MODEL: "other:1b" });
  assert.match(r.out, /RUNCODER_MODEL is set in your environment \(other:1b\) and wins/);
  assert.match(r.out, /Half an RTX PRO 6000 needs 10, 12, 14 or 16 CPU.*Remove RUNCODER_CPU and RUNCODER_MEMORY/);
});

test("runcoder model with a keyboard asks for a number", async () => {
  const ctx = sandbox("s13");
  const r = start(ctx, ["model"]);
  assert.ok(await r.waitFor("Number or name of the model to use", 30), r.out());
  r.press("3\r");
  await r.done(30);
  assert.match(r.out(), /Saved: qwen3-coder:30b-a3b-q8_0/);
  assert.match(conf(ctx), /^RUNCODER_MODEL=qwen3-coder:30b-a3b-q8_0$/m);
});
