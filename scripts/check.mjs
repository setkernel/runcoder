// The repo's whole check, the same on macOS, Linux and Windows: a syntax pass over every
// module, then the test suite (fake gcloud, fake Google APIs, fake Ollama; nothing reaches Google).
//   pnpm check
import { readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = [];
const walk = (dir) => {
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory() && e.name !== "tmp") walk(p);
    else if (e.name.endsWith(".mjs")) files.push(p);
  }
};
["bin", "src", "scripts", "tests"].forEach(walk);

let bad = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, ["--check", join(root, f)], { stdio: "inherit" });
  if (r.status !== 0) bad++;
}
console.log(`syntax: ${files.length - bad}/${files.length} files ok`);
if (bad) process.exit(1);

const t = spawnSync(process.execPath, ["--test", "--test-concurrency=1", "--test-force-exit", "--test-timeout=300000", join(root, "tests")], { stdio: "inherit", cwd: root });
process.exit(t.status ?? 1);
