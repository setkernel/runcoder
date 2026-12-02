// Running other programs the same way on macOS, Linux and Windows. cross-spawn finds gcloud.cmd
// and npm-style shims on Windows and quotes arguments for them safely.

import spawn from "cross-spawn";

// Runs a program to the end: { code, stdout, stderr }. Never throws for a non-zero exit; rejects
// only if the program cannot be started (for example it is not installed).
export function run(cmd, args = [], { timeoutSeconds = 0, env, cwd, stdio } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { env: env ?? process.env, cwd, stdio: stdio ?? ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      return reject(e);
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    const timer = timeoutSeconds ? setTimeout(() => killTree(child.pid), timeoutSeconds * 1000) : null;
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? (signal ? 1 : 0), stdout, stderr });
    });
  });
}

// Starts a program in the background; returns the child process.
export function start(cmd, args = [], { env, cwd, detached = false, stdio } = {}) {
  const child = spawn(cmd, args, { env: env ?? process.env, cwd, detached, stdio: stdio ?? "ignore", windowsHide: !detached });
  child.on("error", () => {});
  return child;
}

export async function has(cmd) {
  try {
    const probe = process.platform === "win32" ? await run("where", [cmd]) : await run("sh", ["-c", `command -v "$1"`, "sh", cmd]);
    return probe.code === 0;
  } catch {
    return false;
  }
}

export function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// The command line of a running process, or "" (used to check a PID before killing it).
export async function commandOf(pid) {
  try {
    if (process.platform === "win32") {
      const r = await run("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`]);
      return r.stdout.trim();
    }
    return (await run("ps", ["-p", String(pid), "-o", "command="])).stdout.trim();
  } catch {
    return "";
  }
}

// Ends a process and everything it started.
export function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawn.sync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    } catch {}
    return;
  }
  try {
    process.kill(-pid, "SIGTERM"); // the process group, when it leads one
  } catch {}
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
}

export const sleep = (seconds) => new Promise((r) => setTimeout(r, seconds * 1000));
