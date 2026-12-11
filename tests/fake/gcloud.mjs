// Fake gcloud for runcoder's tests. State lives in $FAKE_DIR:
//   svc-<region>          the service exists there        deployfail-<region>  deploy fails there
//   deletefail / listfail  delete or list fails            loggedout            no active account
//   apioff-<api>          that API is off                 nobilling            billing is off
//   ready_after           seconds before the fake model is ready (read by the fake tunnel)
//   deploy_seconds        how long a deploy takes (1 by default); the service exists once it ends
//   sa                    runcoder-server exists           nosa                 creating it is refused
// `run services list` with no --region lists every region; the fake tunnel stops answering once
// its service is deleted.
import { appendFileSync, existsSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { startOllama } from "./ollama.mjs";

const F = process.env.FAKE_DIR;
const argv = process.argv.slice(2);
appendFileSync(join(F, "calls.log"), `gcloud ${argv.join(" ")}\n`);
const flag = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? "";
const words = argv.filter((a) => !a.startsWith("--"));
if (words[0] === "beta") words.shift(); // the beta track runs the same commands
const cmd = words.join(" ");
const region = flag("region");
const has = (f) => existsSync(join(F, f));
const out = (s) => process.stdout.write(s);
const fail = (msg, code = 1) => {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
};
const service = process.env.RUNCODER_SERVICE || "runcoder";

if (argv.includes("--version")) out("Google Cloud SDK 999.0.0 (fake)\n");
else if (cmd === "auth list") has("loggedout") || out("tester@example.com\n");
else if (cmd === "auth login") rmSync(join(F, "loggedout"), { force: true });
else if (cmd === "auth print-access-token") out("tok\n");
else if (cmd === "config get-value project") out("other-project\n");
else if (cmd === "projects list") out("other-project\ntest-project\n");
else if (cmd.startsWith("projects describe")) has("noproject") ? fail("ERROR: not found") : out("test-project\n");
else if (cmd.startsWith("billing projects describe")) out(has("nobilling") ? "False\t\n" : "True\tbillingAccounts/000000-000000-000000\n");
else if (cmd.startsWith("billing accounts describe")) out("CAD\n");
else if (cmd === "services list") {
  const api = flag("filter").replace("config.name=", "");
  has(`apioff-${api}`) || out(`${api}\n`);
} else if (cmd.startsWith("services enable")) for (const api of words.slice(2)) rmSync(join(F, `apioff-${api}`), { force: true });
else if (cmd === "run services list") {
  if (has("listfail")) fail("ERROR: network");
  if (!region) for (const f of readdirSync(F)) if (f.startsWith("svc-")) out(`${service}\t${f.slice(4)}\n`);
  if (has(`svc-${region}`)) out(`${service}\n`);
} else if (cmd.startsWith("run deploy")) {
  const seconds = Number(has("deploy_seconds") ? readFileSync(join(F, "deploy_seconds"), "utf8") : 1);
  await new Promise((r) => setTimeout(r, seconds * 1000));
  writeFileSync(join(F, `svc-${region}`), "");
  if (has(`deployfail-${region}`)) fail(`ERROR: (gcloud.run.deploy) fake capacity error in ${region}`);
  out("Service deployed\n");
} else if (cmd.startsWith("run services delete")) {
  if (has("deletefail")) fail("ERROR: delete failed");
  rmSync(join(F, `svc-${region}`), { force: true });
} else if (cmd.startsWith("run services proxy")) {
  // The fake tunnel: a fake Ollama on the local port, in this process, so its command line reads
  // "... run services proxy <service> ..." like the real one.
  process.env.FAKE_SERVICE_FILE = join(F, `svc-${region}`);
  const readyAfter = Number(has("ready_after") ? readFileSync(join(F, "ready_after"), "utf8") : 4);
  await startOllama({ port: Number(flag("port")), model: process.env.RUNCODER_MODEL || "qwen3.8:27b-q8_0", readyAfter, emptyFile: join(F, "empty"), logFile: join(F, "mock.log") }).catch((e) => fail(`ERROR: ${e.message}`));
} else if (cmd.startsWith("run services logs read")) {
  out("2026-12-02 07:15:20 pulling 30e51a7cb1cf:  54% ▕██   ▏  16 GB/ 30 GB   59 MB/s  4m01s\x1b[K\x1b[?25hpulling manifest\n");
} else if (cmd.startsWith("iam service-accounts describe")) {
  if (!has("sa")) fail("ERROR: (gcloud.iam.service-accounts.describe) NOT_FOUND: Unknown service account");
  out(`${words[3]}\n`);
} else if (cmd.startsWith("iam service-accounts create")) {
  if (has("nosa")) fail("ERROR: (gcloud.iam.service-accounts.create) PERMISSION_DENIED: Permission 'iam.serviceAccounts.create' denied on resource");
  writeFileSync(join(F, "sa"), "");
  out("Created service account\n");
} else fail(`fake gcloud: unhandled: ${cmd}`, 2);
