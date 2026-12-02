// Runs in Qwen Code's own terminal window: records this process's ID for runcoder, then runs
// Qwen Code in the project folder and passes its exit code on. Started by runcoder; not a command.

import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

const job = JSON.parse(readFileSync(process.argv[2], "utf8"));
writeFileSync(job.pidFile, String(process.pid));
const child = spawn(process.execPath, [job.entry, ...job.args], { cwd: job.cwd, env: { ...process.env, ...job.env }, stdio: "inherit" });
for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"]) {
  process.on(sig, () => {
    if (sig !== "SIGINT") child.kill(sig); // Ctrl+C belongs to Qwen Code itself
  });
}
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
