// runcoder setup, the config file, and running before setup.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sandbox, start, once, startGoogle, calls, google, noService } from "./helpers.mjs";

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

// An empty value read as the number 0 would stop a session the moment its paid download finished.
test("an empty setting counts as not set, so its default applies", async () => {
  const ctx = sandbox("s7b");
  appendFileSync(ctx.conf, "RUNCODER_MAX_MINUTES=\nRUNCODER_SERVICE=\n");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.ok(await r.waitFor("It stops by itself after 150 minutes", 10), r.out());
  r.press("q");
  assert.equal(await r.done(), 0, r.out());
  assert.ok(r.has("Done: runcoder is deleted"), r.out());
  assert.match(calls(ctx), /run deploy runcoder /);
  assert.ok(noService(ctx));
});

// ---------------------------------------------------------------- choosing a model
test("runcoder models lists them and marks the one set now", async () => {
  const ctx = sandbox("s9");
  const r = await once(ctx, ["models"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1\. qwen4 +37 GB {2}half GPU \(48 GB\)/);
  assert.match(r.out, /7\. qwen4-abliterated +36 GB {2}half GPU/);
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
  assert.match(conf(ctx), /^RUNCODER_IMAGE=ollama\/ollama:0\.40\.21@sha256:8079c3b9ed3c128e1eb2f5f59157f5ad895b7050eb8a9fcd4c06f496b282c3fd$/m);
  assert.match(r.out, /Ollama 0\.40\.21\. The next/);
  assert.match(conf(ctx), /^RUNCODER_GPUS=0\.5$/m);
  assert.match(conf(ctx), /^RUNCODER_MAX_MINUTES=60$/m);
  assert.match(conf(ctx), /^RUNCODER_PROJECT=/m);
  assert.match((await once(ctx, ["models"])).out, /1\. qwen4 .*<- set now/);
  r = await once(ctx, ["model", "6"]);
  assert.match(r.out, /Saved: gpt-oss:120b \(65 GB\) on a full GPU/);
  assert.match(conf(ctx), /^RUNCODER_GPUS=1$/m);
  assert.equal(conf(ctx).match(/^RUNCODER_MODEL=/gm).length, 1);
});

test("the Ollama version shown for an image is its tag, also when the image is pinned by digest", async () => {
  const { imageVersion } = await import("../src/models.mjs");
  const digest = "sha256:" + "0123456789abcdef".repeat(4);
  assert.equal(imageVersion("ollama/ollama:0.40.21"), "0.40.21");
  assert.equal(imageVersion(`ollama/ollama:0.40.21@${digest}`), "0.40.21");
  assert.equal(imageVersion(`registry.example:5000/ollama/ollama:0.40.19@${digest}`), "0.40.19");
  assert.equal(imageVersion(`ollama/ollama@${digest}`), digest);
  assert.equal(imageVersion("ollama/ollama"), "latest");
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

// ---------------------------------------------------------------- a model built on the server from parts
const abliterated = "hf.co/SC117/Qwen4-35B-A3B-abliterated-UD-GGUF:UD-Q4_K_XL";
const part = (n, sha, size) => ({ type: "file", path: `UD-Q4_K_XL/Qwen4-35B-A3B-abliterated-UD-Q4_K_XL-0000${n}-of-00002.gguf`, size, lfs: { oid: sha, size } });

test("a split Hugging Face model: the server downloads the parts and builds it with Qwen4's tool-call parser", async () => {
  const ctx = sandbox("s14");
  google.hf["SC117/Qwen4-35B-A3B-abliterated-UD-GGUF/UD-Q4_K_XL"] = [part(1, "a".repeat(64), 24719106144), part(2, "b".repeat(64), 11520258240)];
  const r = start(ctx, ["-n", ctx.work], { env: { RUNCODER_MODEL: abliterated, RUNCODER_GPUS: "0.5" } });
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.ok(r.has("qwen4-abliterated: 2 part(s) from Hugging Face, built on the server."), r.out());
  r.press("q");
  await r.done();
  assert.ok(noService(ctx));
  const b64 = calls(ctx).match(/--args=-c,echo (\S+) \| base64 -d \| bash/)[1];
  const script = Buffer.from(b64, "base64").toString();
  assert.match(script, /apt-get install .*curl/);
  assert.match(script, /^ollama serve 2>&1 \| grep --line-buffered -iE .* & sleep 5\n/);
  assert.match(script, /resolve\/main\/UD-Q4_K_XL\/Qwen4-35B-A3B-abliterated-UD-Q4_K_XL-00001-of-00002\.gguf' \| curl -fsS -X POST -T - http:\/\/127\.0\.0\.1:8080\/api\/blobs\/sha256:a{64}/);
  assert.match(script, /api\/blobs\/sha256:b{64}/);
  assert.match(script, /"files":\{"Qwen4-35B-A3B-abliterated-UD-Q4_K_XL-00001-of-00002\.gguf":"sha256:a{64}","Qwen4-35B-A3B-abliterated-UD-Q4_K_XL-00002-of-00002\.gguf":"sha256:b{64}"\}/);
  assert.match(script, /"renderer":"qwen4","parser":"qwen4"/);
  assert.match(script, /36\.2 GB/);
});

test("a split model whose parts Hugging Face does not list starts nothing", async () => {
  const ctx = sandbox("s15");
  delete google.hf["SC117/Qwen4-35B-A3B-abliterated-UD-GGUF/UD-Q4_K_XL"];
  const r = await once(ctx, ["-n", ctx.work], { RUNCODER_MODEL: abliterated, RUNCODER_GPUS: "0.5" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Could not list hf\.co\/SC117\/.* on Hugging Face: .*Nothing was started/);
  assert.doesNotMatch(calls(ctx), /run deploy/);
});

// The checksum goes into the server's start-up script, which runs as the project's service account.
test("a part whose checksum is not a SHA-256 starts nothing", async () => {
  const ctx = sandbox("s16");
  const marker = join(ctx.dir, "ran");
  google.hf["SC117/Qwen4-35B-A3B-abliterated-UD-GGUF/UD-Q4_K_XL"] = [part(1, "a".repeat(64), 24719106144), part(2, `x; touch ${marker}`, 11520258240)];
  const r = await once(ctx, ["-n", ctx.work], { RUNCODER_MODEL: abliterated, RUNCODER_GPUS: "0.5" });
  delete google.hf["SC117/Qwen4-35B-A3B-abliterated-UD-GGUF/UD-Q4_K_XL"];
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Could not list hf\.co\/SC117\/.* on Hugging Face: .*no SHA-256.*Nothing was started/);
  assert.doesNotMatch(calls(ctx), /run deploy/);
  assert.ok(noService(ctx));
});

// ---------------------------------------------------------------- the server's service account
const serverAccount = "runcoder-server@test-project.iam.gserviceaccount.com";

test("setup gives the server its own service account with no roles, and a run uses it", async () => {
  const ctx = sandbox("b33-sa", { config: false });
  const s = await once(ctx, ["setup", "--project", "test-project", "--credit", "0", "--yes"]);
  assert.equal(s.code, 0, s.out);
  assert.match(calls(ctx), /iam service-accounts create runcoder-server /);
  assert.doesNotMatch(calls(ctx), /add-iam-policy-binding|roles\//); // it is given no roles
  assert.match(conf(ctx), new RegExp(`^RUNCODER_SERVICE_ACCOUNT=${serverAccount.replace(/\./g, "\\.")}$`, "m"));
  // a second setup finds it and does not create another
  assert.equal((await once(ctx, ["setup", "--project", "test-project", "--credit", "0", "--yes"])).code, 0);
  assert.equal(calls(ctx).match(/iam service-accounts create/g).length, 1);
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  r.press("q");
  assert.equal(await r.done(), 0, r.out());
  assert.ok(noService(ctx));
  assert.match(calls(ctx), new RegExp(`run deploy .* --service-account=${serverAccount.replace(/\./g, "\\.")} `));
  assert.ok(!r.has("default service account"), r.out());
});

test("a login that cannot create the service account is told what is missing", async () => {
  const ctx = sandbox("b33-nosa", { config: false, touch: ["nosa"] });
  const r = await once(ctx, ["setup", "--project", "test-project", "--credit", "0", "--yes"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Could not create the service account runcoder-server@test-project\.iam\.gserviceaccount\.com: .*PERMISSION_DENIED/);
  assert.match(r.out, /roles\/iam\.serviceAccountAdmin/);
  assert.match(conf(ctx), /^RUNCODER_SERVICE_ACCOUNT=$/m);
});

test("a run set up before the service account says how to add it and still works", async () => {
  const ctx = sandbox("b33-oldsetup");
  const r = start(ctx);
  assert.ok(await r.waitFor("Press q here", 60), r.out());
  assert.ok(r.has("runs as the project's default service account"), r.out());
  assert.ok(r.has("Run runcoder setup again"), r.out());
  r.press("q");
  assert.equal(await r.done(), 0, r.out());
  assert.ok(noService(ctx));
  assert.doesNotMatch(calls(ctx), /--service-account/);
});
