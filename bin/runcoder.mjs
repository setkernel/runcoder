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
  runcoder down      Delete the service without starting anything (recovery).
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

let exiting = false;
async function finish(rc) {
  if (exiting) return;
  exiting = true;
  process.exit(await cleanup(rc));
}
// Ctrl+C, a closed window (SIGHUP, also on Windows) or a kill all end in the same cleanup.
for (const [sig, rc] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(sig, () => finish(rc));
// Any error nothing else caught still ends in cleanup, so the server is deleted; during cleanup it is
// logged and cleanup carries on.
for (const ev of ["uncaughtException", "unhandledRejection"]) {
  process.on(ev, (e) => {
    log(`${ev}: ${e?.stack || e}`);
    finish(1);
  });
}

try {
  const s = loadSettings();
  if (cmd === "setup") await cmdSetup(s, rest);
  else if (cmd === "status") await cmdStatus(s);
  else if (cmd === "credit") await cmdCredit(s);
  else if (cmd === "down") cmdDown(s);
  else await cmdUp(s, cmd === undefined ? [] : [cmd, ...rest]);
  await finish(0);
} catch (e) {
  if (e instanceof Stop) say(`ERROR: ${e.message}`);
  else say(`ERROR: ${e.stack || e}`);
  say(`Full log: ${logFile}`);
  await finish(1);
}
