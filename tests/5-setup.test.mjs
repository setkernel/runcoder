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
