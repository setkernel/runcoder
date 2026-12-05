// Qwen Code: its settings, saved sessions, and its own terminal window.

import { mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "./config.mjs";
import { run, start, alive, commandOf, killTree, has } from "./proc.mjs";
import { say, log } from "./ui.mjs";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

// Qwen Code's command-line entry, installed with runcoder as an npm dependency.
export function qwenEntry() {
  const pkgFile = require.resolve("@qwen-code/qwen-code/package.json");
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin.qwen || Object.values(pkg.bin)[0];
  return join(dirname(pkgFile), bin);
}

const qwenEnv = (s) => ({ ...process.env, QWEN_HOME: paths.qwenHome, OPENAI_API_KEY: "ollama", OPENAI_BASE_URL: `${s.baseUrl}/v1`, OPENAI_MODEL: s.model });

export function writeQwenSettings(s) {
  mkdirSync(paths.qwenHome, { recursive: true });
  const settings = {
    modelProviders: {
      openai: [{ id: s.model, name: `${s.model} on Cloud Run`, baseUrl: `${s.baseUrl}/v1`, envKey: "OPENAI_API_KEY", generationConfig: { contextWindowSize: s.context, timeout: 600000 } }],
    },
    security: { auth: { selectedType: "openai" } },
    model: { name: s.model },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false },
    general: { enableAutoUpdate: false }, // no update check against the npm registry
  };
  writeFileSync(join(paths.qwenHome, "settings.json"), JSON.stringify(settings, null, 2));
}

// Earlier Qwen Code sessions for the folder, newest first: [{ id, label }].
export async function qwenSessions(s, workdir) {
  const r = await run(process.execPath, [qwenEntry(), "sessions", "list"], { cwd: workdir, env: qwenEnv(s), timeoutSeconds: 60 }).catch(() => ({ stdout: "" }));
  return r.stdout
    .split(/\r?\n/)
    .filter((l) => /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(l))
    .map((l) => {
      const [id, ...rest] = l.trim().split(/\s+/);
      return { id, label: rest.join(" ") };
    })
    .sort((a, b) => (a.label < b.label ? 1 : -1));
}

// The window opens `node qwen-window.mjs <job file>`; that small program records its PID, so
// runcoder can tell when Qwen Code was closed, and runs Qwen Code in the folder.
export function openQwen(s, workdir, mode = "") {
  rmSync(paths.qwenPid, { force: true });
  const job = join(paths.state, "qwen-window.json");
  writeFileSync(job, JSON.stringify({ entry: qwenEntry(), cwd: workdir, env: { QWEN_HOME: paths.qwenHome, OPENAI_API_KEY: "ollama", OPENAI_BASE_URL: `${s.baseUrl}/v1`, OPENAI_MODEL: s.model }, args: mode ? [mode] : [], pidFile: paths.qwenPid }));
  const cmd = [process.execPath, join(here, "qwen-window.mjs"), job];
  const quoted = cmd.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
  const launcher = join(paths.state, process.platform === "win32" ? "qwen-session.cmd" : "qwen-session.command");
  if (process.platform === "win32") writeFileSync(launcher, `@echo off\r\n"${cmd[0]}" "${cmd[1]}" "${cmd[2]}"\r\n`);
  else {
    writeFileSync(launcher, `#!/bin/sh\n# Written by runcoder for one session.\nexec ${quoted}\n`);
    chmodSync(launcher, 0o755);
  }
  return launchWindow(s, launcher, workdir);
}

async function launchWindow(s, launcher, workdir) {
  if (s.open === "auto") {
    const opened = async () => {
      if (process.platform === "darwin") return (await run("open", ["-a", "Terminal", launcher])).code === 0;
      if (process.platform === "win32") {
        start("cmd.exe", ["/d", "/c", "start", "Qwen Code", "cmd.exe", "/k", launcher], { detached: true });
        return true;
      }
      for (const [term, args] of [["x-terminal-emulator", ["-e", launcher]], ["gnome-terminal", ["--", launcher]], ["konsole", ["-e", launcher]], ["xterm", ["-e", launcher]]]) {
        if (await has(term)) {
          start(term, args, { detached: true }).unref();
          return true;
        }
      }
      return false;
    };
    try {
      if (await opened()) {
        say(`Qwen Code is opening in a new terminal window, in ${workdir}.`);
        return;
      }
    } catch (e) {
      log(`opening a terminal: ${e.message}`);
    }
  }
  say(`Open Qwen Code yourself in another terminal with:  ${launcher}`);
}

const qwenPid = () => {
  try {
    return Number(readFileSync(paths.qwenPid, "utf8"));
  } catch {
    return 0;
  }
};
export const qwenAlive = () => alive(qwenPid());
export async function stopQwen() {
  const pid = qwenPid();
  if (pid && alive(pid) && (await commandOf(pid)).includes("qwen-window")) {
    killTree(pid);
    say("Closed Qwen Code.");
  }
  rmSync(paths.qwenPid, { force: true });
}
