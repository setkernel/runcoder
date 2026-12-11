#!/usr/bin/env node
// runcoder: a private open coding model on a Google Cloud Run GPU, from start to delete in one command.

import { readFileSync } from "node:fs";
import { loadSettings } from "../src/config.mjs";

const HELP = `runcoder: a private open coding model on a Google Cloud Run GPU, from start to delete in one command.

  runcoder setup     Check this computer and your Google Cloud project, and save the settings.
                     Options: --project ID, --credit AMOUNT, --yes (no questions).
  runcoder [-c|-p|-n] [DIR]
                     Start the GPU server, download the model, open Qwen Code in DIR (default: the
                     current folder) in a new terminal window, keep it alive, and delete everything
                     when you press q here (or Ctrl+C, or close this window).
                     If DIR has earlier Qwen Code sessions you are asked which to open;
                     -c continues the last one, -p shows the session picker, -n starts fresh.
  runcoder status    Whether a runcoder service exists (so whether anything can bill), and the credit left.
  runcoder credit    This billing month's runs with Google's billed minutes and cost, and the credit left.
                     --left AMOUNT saves the balance Billing > Credits shows now (credits that carry over).
  runcoder down      Delete the service without starting anything (recovery).
  runcoder models    The models runcoder knows, their size and the GPU each needs.
  runcoder model NAME
                     Use that model (name or number from runcoder models) from the next session on.
  runcoder version   Print the version.
  runcoder help      Show this help.

Sign-in is gcloud's own (gcloud auth login). Settings: runcoder setup writes them; any RUNCODER_*
environment variable overrides them for one run. https://github.com/setkernel/runcoder`;

const [cmd, ...rest] = process.argv.slice(2);
if (["help", "-h", "--help"].includes(cmd)) {
  console.log(HELP);
  process.exit(0);
}
if (["version", "--version", "-v"].includes(cmd)) {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  console.log(`runcoder ${pkg.version}`);
  process.exit(0);
}

const { say, Stop, logFile, log } = await import("../src/ui.mjs");
const { cleanup, cmdUp, cmdStatus, cmdCredit, cmdDown } = await import("../src/session.mjs");
const { cmdSetup } = await import("../src/setup.mjs");
const { cmdModels, cmdModel } = await import("../src/models.mjs");

let exiting = false;
async function finish(rc) {
  if (exiting) return;
  exiting = true;
  process.exit(await cleanup(rc));
}
// Ctrl+C, a closed window (SIGHUP, also on Windows) or a kill all end in the same cleanup.
for (const [sig, rc] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(sig, () => finish(rc));
// Any error nothing else caught is shown like any other and still ends in cleanup, so the server is
// deleted; during cleanup it is only logged and cleanup carries on.
for (const ev of ["uncaughtException", "unhandledRejection"]) {
  process.on(ev, (e) => {
    if (exiting) log(`${ev}: ${e?.stack || e}`);
    else {
      say(`ERROR: ${e?.stack || e}`);
      say(`Full log: ${logFile}`);
    }
    finish(1);
  });
}

try {
  const s = loadSettings();
  // A start checks every setting (cmdUp); down works whatever they say; the rest need numbers.
  if (["setup", "status", "credit", "models", "model"].includes(cmd) && s.settingErrors.length) throw new Stop(s.settingErrors[0]);
  if (cmd === "setup") await cmdSetup(s, rest);
  else if (cmd === "status") await cmdStatus(s);
  else if (cmd === "credit") await cmdCredit(s, rest);
  else if (cmd === "down") cmdDown(s);
  else if (cmd === "models") cmdModels(s);
  else if (cmd === "model") await cmdModel(s, rest);
  else await cmdUp(s, cmd === undefined ? [] : [cmd, ...rest], () => finish(0));
  await finish(0);
} catch (e) {
  // q, Ctrl+C or a closed window during start-up leaves start-up to fail on the closed tunnel; that
  // is not news, so only log it.
  if (exiting) log(`after cleanup started: ${e.stack || e}`);
  else {
    say(`ERROR: ${e instanceof Stop ? e.message : e.stack || e}`);
    say(`Full log: ${logFile}`);
  }
  await finish(1);
}
