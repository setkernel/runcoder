// Output, the run log, notifications and the keyboard.

import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { paths } from "./config.mjs";
import { run } from "./proc.mjs";

const stamp = () => new Date().toTimeString().slice(0, 8);
const fileStamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

mkdirSync(paths.logs, { recursive: true });
export const logFile = join(paths.logs, `${fileStamp()}-${process.pid}.log`);
for (const f of readdirSync(paths.logs)) {
  // keep two months of logs
  const p = join(paths.logs, f);
  try {
    if (Date.now() - statSync(p).mtimeMs > 60 * 86400e3) unlinkSync(p);
  } catch {}
}

// The log may be shared to get help, so it never holds an account name: gcloud logins (and the
// errors gcloud prints, which name them) are email addresses, written here as <account>.
const accounts = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/g;
export function log(text) {
  const line = String(text).replace(accounts, "<account>");
  try {
    appendFileSync(logFile, line.endsWith("\n") ? line : `${line}\n`);
  } catch {}
}
// A closed window takes the terminal with it, and a write to it then fails later, as an 'error'
// event (EIO, or EPIPE on a pipe) rather than a throw. Unhandled, that would end runcoder before
// it deletes the server. Drop those writes; the log file keeps every line.
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});

export function say(text) {
  const line = `${stamp()} ${text}`;
  try {
    process.stdout.write(`${line}\n`);
  } catch {} // the window may already be closed
  log(line);
}
export const warn = (text) => say(`WARNING: ${text}`);

// A stop the user should read: runcoder prints it, cleans up and exits 1.
export class Stop extends Error {}
export function die(text) {
  throw new Stop(text);
}

export function notify(text) {
  if (process.platform === "darwin") {
    run("osascript", ["-e", `display notification ${JSON.stringify(text)} with title "runcoder" sound name "Glass"`]).catch(() => {});
  } else if (process.platform === "linux") {
    run("notify-send", ["runcoder", text]).catch(() => {});
  } else {
    try {
      process.stdout.write("\x07"); // Windows: the terminal bell
    } catch {}
  }
}

// ---------------------------------------------------------------- keyboard
// Keys typed in this window, one at a time, while runcoder waits. Ctrl+C in raw mode arrives as a
// key, so it is turned back into SIGINT.
const queue = [];
let waiting = null;
let started = false;
let interactive = false;
export function startKeyboard(isInteractive) {
  interactive = isInteractive;
  if (started || !interactive) return;
  started = true;
  if (process.stdin.isTTY) {
    emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.on("keypress", (str, key) => {
      if (key?.ctrl && key.name === "c") return process.emit("SIGINT", "SIGINT");
      push(str ?? key?.name ?? "");
    });
  } else {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      for (const ch of chunk) push(ch === "\n" ? "\r" : ch);
    });
  }
  process.stdin.on("error", () => {});
  process.stdin.resume();
}
function push(k) {
  if (waiting) {
    const w = waiting;
    waiting = null;
    w(k);
  } else queue.push(k);
}
export function stopKeyboard() {
  if (!started) return;
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  } catch {}
  process.stdin.pause();
}
// The next key, or "" after the timeout (or at once without a keyboard).
export function key(timeoutSeconds = Infinity) {
  if (!interactive) return Promise.resolve("");
  if (queue.length) return Promise.resolve(queue.shift());
  return new Promise((resolve) => {
    const timer = Number.isFinite(timeoutSeconds)
      ? setTimeout(() => {
          waiting = null;
          resolve("");
        }, timeoutSeconds * 1000)
      : null;
    waiting = (k) => {
      if (timer) clearTimeout(timer);
      resolve(k);
    };
  });
}
// A typed line (Enter ends it), shown as it is typed; the default without a keyboard.
export async function line(prompt, fallback) {
  if (!interactive) return fallback;
  process.stdout.write(`${prompt} `);
  let text = "";
  for (;;) {
    const k = await key();
    if (k === "\r" || k === "\n" || k === "return" || k === "enter") break;
    if (k === "\x7f" || k === "\b" || k === "backspace") {
      if (text) {
        text = text.slice(0, -1);
        process.stdout.write("\b \b");
      }
      continue;
    }
    if (k.length === 1 && k >= " ") {
      text += k;
      process.stdout.write(k);
    }
  }
  process.stdout.write("\n");
  return text.trim() || fallback;
}
export async function confirm(question, fallback = false) {
  if (!interactive) return fallback;
  say(`${question} Press y for yes, anything else for no.`);
  return /^[yY]$/.test(await key());
}
export const isInteractive = () => interactive;
