// runcoder setup: checks this computer and a Google Cloud project, then writes the config file.
// It signs in only through gcloud and asks before changing anything in Google Cloud.
//   runcoder setup [--project ID] [--credit AMOUNT] [--yes]

import { writeConfigFile, paths } from "./config.mjs";
import { gcloud, gcloudInstalled, account, apiEnabled, serverAccount, ensureServerAccount } from "./cloud.mjs";
import { run } from "./proc.mjs";
import * as cost from "./cost.mjs";
import { say, die, confirm, line, startKeyboard, isInteractive } from "./ui.mjs";

export async function cmdSetup(s, argv) {
  const opt = { project: "", credit: "", yes: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--project") opt.project = argv[++i] ?? die("--project needs a project ID");
    else if (a === "--credit") opt.credit = argv[++i] ?? die("--credit needs an amount");
    else if (a === "--yes" || a === "-y") opt.yes = true;
    else die(`Unknown setup option: ${a} (see: runcoder help)`);
  }
  startKeyboard(s.interactive);

  say("Checking this computer...");
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) die(`Node.js ${process.version} is too old; runcoder and Qwen Code need 22 or later: https://nodejs.org`);
  if (!(await gcloudInstalled())) die("gcloud (the Google Cloud CLI) is not installed. Install it, then run runcoder setup again: https://cloud.google.com/sdk/docs/install");
  say(`  Node.js ${process.version} and gcloud: ok`);

  let who = await account();
  if (!who) {
    if (isInteractive() && (await confirm("gcloud is not logged in. Log in now in your browser (gcloud auth login)?"))) {
      await run("gcloud", ["auth", "login"], { stdio: "inherit" });
      who = await account();
    }
    if (!who) die("gcloud is not logged in. Run: gcloud auth login");
  }
  say(`  gcloud is logged in as ${who}.`);

  // Project
  let project = opt.project;
  if (!project) {
    const current = s.project || (await run("gcloud", ["config", "get-value", "project"]).catch(() => ({ stdout: "" }))).stdout.trim();
    const list = (await gcloud({}, ["projects", "list", "--format=value(projectId)", "--sort-by=projectId"])).stdout.split(/\r?\n/).filter(Boolean);
    if (list.length && isInteractive()) {
      say("Your Google Cloud projects:");
      list.forEach((p, i) => console.log(`  ${String(i + 1).padStart(2)}  ${p}`));
    }
    let choice = await line(`Project to run the GPU in (number or project ID)${current ? ` [${current}]` : ""}:`, current);
    if (/^\d+$/.test(choice) && list[Number(choice) - 1]) choice = list[Number(choice) - 1];
    project = choice;
  }
  if (!project) die("No project chosen. Create one at https://console.cloud.google.com/projectcreate and run runcoder setup again.");
  const p = { ...s, project };
  if ((await gcloud(p, ["projects", "describe", project, "--format=value(projectId)"])).code !== 0) die(`Your gcloud login cannot open project ${project}.`);
  say(`  project: ${project}`);

  // Billing and its currency
  const info = (await gcloud({}, ["billing", "projects", "describe", project, "--format=value(billingEnabled,billingAccountName)"])).stdout.trim();
  if (!/^True/i.test(info)) {
    die(`Billing is not turned on for ${project} (or your login cannot see it). Link a billing account: https://console.cloud.google.com/billing/linkedaccount?project=${project}`);
  }
  const accountId = info.split("billingAccounts/")[1]?.trim();
  let currency = accountId ? (await gcloud({}, ["billing", "accounts", "describe", accountId, "--format=value(currencyCode)"])).stdout.trim() : "";
  if (!/^[A-Z]{3}$/.test(currency)) currency = (await line("Could not read the billing account's currency. Its three-letter code [USD]:", "USD")).toUpperCase();
  say(`  billing: on, in ${currency}`);

  // APIs, and the server's own service account (IAM makes it). One question covers both.
  const missing = [];
  for (const api of ["run.googleapis.com", "monitoring.googleapis.com", "iam.googleapis.com"]) if (!(await apiEnabled(p, api))) missing.push(api);
  const serverEmail = serverAccount(project);
  const accountExists = !missing.includes("iam.googleapis.com") && (await gcloud(p, ["iam", "service-accounts", "describe", serverEmail, "--format=value(email)"])).code === 0;
  if (!missing.length) say("  Cloud Run, Cloud Monitoring and IAM APIs: on");
  if (accountExists) say(`  server's service account: ${serverEmail}`);
  let makeAccount = false;
  if (missing.length || !accountExists) {
    if (missing.length) say(`These APIs are off in ${project}: ${missing.join(" ")}. Turning them on costs nothing by itself.`);
    if (!accountExists) {
      say(`The GPU server will run as its own service account, ${serverEmail}, with no roles: it can reach nothing else in`);
      say(`your project. It costs nothing.${missing.length ? " Yes to the question below creates it too." : ""}`);
    }
    if (opt.yes || (await confirm(missing.length ? "Turn them on now?" : "Create it now?"))) {
      if (missing.length) {
        if ((await gcloud(p, ["services", "enable", ...missing])).code !== 0) die(`Could not turn on: ${missing.join(" ")}`);
        say(`  turned on: ${missing.join(" ")}`);
      }
      makeAccount = !accountExists;
    } else if (missing.length) die(`runcoder needs ${missing.join(" ")}. Turn them on and run runcoder setup again.`);
    else say("Not created. The server runs as the project's default service account until you run runcoder setup again.");
  }
  // Saved empty when there is none, so an account from another project's setup is not kept.
  const serviceAccount = accountExists ? serverEmail : makeAccount ? await ensureServerAccount(p) : "";
  if (makeAccount && serviceAccount) say(`  created ${serviceAccount}, with no roles`);

  // Credit
  let credit = opt.credit;
  if (!credit) {
    say("If your Google Cloud billing has a monthly credit (Google AI Pro and Ultra include one), runcoder");
    say("can track it. Billing > Credits in the Cloud console shows the amount.");
    credit = await line(`Monthly credit in ${currency} (0 for none) [${s.monthlyCredit}]:`, String(s.monthlyCredit));
  }
  if (!/^\d+(\.\d+)?$/.test(credit)) die("The credit must be a number, like 14.25.");

  writeConfigFile({ RUNCODER_PROJECT: project, RUNCODER_CURRENCY: currency, RUNCODER_MONTHLY_CREDIT: credit, RUNCODER_SERVICE_ACCOUNT: serviceAccount });
  say(`Saved settings to ${paths.configFile}`);
  const c = await cost.loadCost({ ...p, currency, monthlyCredit: Number(credit) });
  say(`Ready. A GPU session bills ${cost.rateLine(c)}.`);
  if (cost.creditEnabled(c)) say(cost.creditLine(c));
  say("Start one with:  runcoder ~/path/to/your/project");
}
