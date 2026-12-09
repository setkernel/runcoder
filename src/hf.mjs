// Models from Hugging Face that Ollama cannot pull by itself: GGUF files split into parts
// (name-00001-of-00002.gguf), which `ollama pull hf.co/...` refuses. The server downloads the parts
// and builds the model through Ollama's own API, which takes split files; each part is checked
// against the SHA-256 Hugging Face lists for it. The model keeps its hf.co/<repo>:<quant> name.
//
// Only models in runcoder's list are built this way (they carry the chat renderer and tool-call
// parser Ollama needs for them); any other hf.co model goes to `ollama pull` as before.

import { posix } from "node:path";
import { SERVE } from "./config.mjs";

const HF = () => process.env.RUNCODER_HF_API || "https://huggingface.co";

export function hfRef(model) {
  const m = /^hf\.co\/([^/:]+\/[^/:]+):(.+)$/.exec(model || "");
  return m && { repo: m[1], quant: m[2] };
}

// The GGUF parts of one quant: the files in the folder named after it, else the files at the top
// of the repo whose name holds it. The vision projector (mmproj) is left out: Qwen Code sends text.
export async function hfFiles(model) {
  const ref = hfRef(model);
  const list = async (dir) => {
    const r = await fetch(`${HF()}/api/models/${ref.repo}/tree/main${dir ? `/${dir}` : ""}`, { signal: AbortSignal.timeout(30000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Hugging Face answered ${r.status} for ${ref.repo}`);
    return r.json();
  };
  const files = (await list(ref.quant)) || ((await list("")) || []).filter((f) => f.path.toLowerCase().includes(ref.quant.toLowerCase()));
  const parts = files
    .filter((f) => f.type === "file" && f.path.endsWith(".gguf") && !/mmproj/i.test(f.path) && f.lfs?.oid)
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => ({ path: f.path, name: posix.basename(f.path), sha: f.lfs.oid, size: f.lfs.size ?? f.size }));
  if (!parts.length) throw new Error(`No ${ref.quant} GGUF files in https://huggingface.co/${ref.repo}`);
  // The checksum goes into the server's start-up script unquoted; only a SHA-256 may.
  const bad = parts.find((p) => !/^[0-9a-f]{64}$/.test(p.sha));
  if (bad) throw new Error(`Hugging Face lists no SHA-256 for ${bad.path}`);
  return parts;
}

// The server's start-up script: run Ollama, fetch curl (the Ollama image has none), stream each
// part straight into Ollama (one copy in memory, which a Cloud Run disk is), then build the model.
// Progress lines read "runcoder-import: 12.3 GB/ 36.2 GB", which runcoder shows as the download.
export function importScript(s, entry, parts) {
  const api = "http://127.0.0.1:8080";
  const total = parts.reduce((n, p) => n + p.size, 0);
  const ref = hfRef(entry.tag);
  const create = {
    model: entry.tag,
    files: Object.fromEntries(parts.map((p) => [p.name, `sha256:${p.sha}`])),
    ...(entry.renderer ? { renderer: entry.renderer } : {}),
    ...(entry.parser ? { parser: entry.parser } : {}),
    ...(entry.params ? { parameters: entry.params } : {}),
    stream: false,
  };
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  const lines = [
    `${SERVE} sleep 5`,
    "say() { echo \"runcoder-import: $*\"; }",
    "until command -v curl >/dev/null; do apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends curl ca-certificates >/dev/null || sleep 10; done",
    `( while sleep 20; do du -sb /root/.ollama/models/blobs 2>/dev/null | awk '{ printf "runcoder-import: %.1f GB/ ${(total / 1e9).toFixed(1)} GB\\n", $1 / 1e9 }'; done ) & TICK=$!`,
    ...parts.flatMap((p, i) => [
      `until curl -fsI ${api}/api/blobs/sha256:${p.sha} >/dev/null 2>&1; do`,
      `  say ${q(`part ${i + 1} of ${parts.length}: ${p.name}`)}`,
      `  curl -fsSL --retry 5 ${q(`${HF()}/${ref.repo}/resolve/main/${p.path}`)} | curl -fsS -X POST -T - ${api}/api/blobs/sha256:${p.sha} || { say ${q(`part ${i + 1} failed; trying again`)}; sleep 10; }`,
      "done",
    ]),
    `until curl -fsS ${api}/api/create -d ${q(JSON.stringify(create))}; do say 'building the model failed; trying again'; sleep 10; done`,
    "kill $TICK; say built",
    "wait",
  ];
  return lines.join("\n");
}
