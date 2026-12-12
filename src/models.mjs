// The model list: open models in the Ollama library that work with Qwen Code's tool calls, with
// the GPU each needs. `runcoder models` lists them; `runcoder model NAME` writes the choice to the
// config file. Any other Ollama model still works through RUNCODER_MODEL.
//
// Sizes are Ollama's download sizes (checked 2026-12-05). A model up to about 37 GB runs on half an
// RTX PRO 6000 (48 GB), leaving room for the 131072-token context; bigger ones need the full 96 GB.

import { writeConfigFile, loadSettings, shapeProblem, paths } from "./config.mjs";
import { say, die, line, startKeyboard, isInteractive } from "./ui.mjs";

// Each image is pinned by its digest, so a tag pushed again cannot change what a session deploys.
const NEW = "ollama/ollama:0.40.21@sha256:8079c3b9ed3c128e1eb2f5f59157f5ad895b7050eb8a9fcd4c06f496b282c3fd";
export const MODELS = [
  { name: "qwen4", tag: "qwen4:35b-a3b", gb: 37, gpus: 0.5, image: NEW, about: "Qwen's newest (December 2026); best on Qwen's own coding benchmarks" },
  { name: "qwen3.8", tag: "qwen3.8:27b-q8_0", gb: 30, gpus: 0.5, image: "ollama/ollama:0.40.19@sha256:7e8c7ba387b11b09dcce1eff1118b1ab433564ed263434a7730c209f2ee346f4", about: "the default; the one runcoder has run most" },
  { name: "qwen3-coder", tag: "qwen3-coder:30b-a3b-q8_0", gb: 33, gpus: 0.5, image: NEW, about: "Qwen's coding model, a year older" },
  { name: "glm-4.7-flash", tag: "glm-4.7-flash:q8_0", gb: 32, gpus: 0.5, image: NEW, about: "Z.ai's small GLM" },
  { name: "nemotron", tag: "nemotron-3.5-lightning:30b-a3b-q8_0", gb: 35, gpus: 0.5, image: NEW, about: "NVIDIA's; 1M-token context" },
  { name: "gpt-oss", tag: "gpt-oss:120b", gb: 65, gpus: 1, image: NEW, about: "OpenAI's open model; needs the full GPU" },
  // From Hugging Face in parts, built on the server (src/hf.mjs) with the official qwen4's renderer,
  // tool-call parser and settings (read from Ollama's registry, 2026-12-05).
  {
    name: "qwen4-abliterated", tag: "hf.co/SC117/Qwen4-35B-A3B-abliterated-UD-GGUF:UD-Q4_K_XL", gb: 36, gpus: 0.5, image: NEW,
    about: "Qwen4 with refusals removed (by SC117, on Hugging Face); built on the server, so its download takes longer",
    renderer: "qwen4", parser: "qwen4", params: { temperature: 1, top_k: 20, top_p: 0.95, min_p: 0, presence_penalty: 0, repeat_penalty: 1 },
  },
];
// The list entry for a model the server builds itself, if s.model is one.
export const builtModel = (model) => MODELS.find((m) => m.tag === model && m.renderer);

// The Ollama version in an image name: its tag, with any @sha256 digest left off
// ("ollama/ollama:0.40.21@sha256:..." is 0.40.21); the digest itself when there is no tag.
export function imageVersion(image) {
  const [ref, digest] = image.split("@");
  const name = ref.slice(ref.lastIndexOf("/") + 1);
  return name.includes(":") ? name.slice(name.indexOf(":") + 1) : digest || "latest";
}

const gpuText = (gpus) => (gpus === 0.5 ? "half GPU (48 GB)" : "full GPU (96 GB)");

export function cmdModels(s) {
  say("Models runcoder knows (runcoder model NAME picks one; any other Ollama model works through RUNCODER_MODEL):");
  MODELS.forEach((m, i) => {
    const now = m.tag === s.model ? "  <- set now" : "";
    say(`  ${i + 1}. ${m.name.padEnd(18)} ${String(m.gb).padStart(3)} GB  ${gpuText(m.gpus)}  ${m.about}${now}`);
  });
  if (!MODELS.some((m) => m.tag === s.model)) say(`Set now: ${s.model} (not in this list).`);
}

export async function cmdModel(s, argv) {
  let pick = argv[0];
  if (!pick) {
    cmdModels(s);
    startKeyboard(s.interactive);
    if (!isInteractive()) die("Name the model: runcoder model NAME (or its number).");
    pick = await line("Number or name of the model to use (Enter keeps the current one):", "");
    if (!pick) return say("Nothing changed.");
  }
  const m = MODELS[Number(pick) - 1] || MODELS.find((x) => x.name === pick || x.tag === pick);
  if (!m) die(`No model called ${pick}. runcoder models lists them; any other Ollama model works through RUNCODER_MODEL in ${paths.configFile}.`);

  writeConfigFile({ RUNCODER_MODEL: m.tag, RUNCODER_IMAGE: m.image, RUNCODER_GPUS: m.gpus });
  say(`Saved: ${m.tag} (${m.gb} GB) on a ${gpuText(m.gpus)}, Ollama ${imageVersion(m.image)}. The next runcoder session uses it.`);
  for (const k of ["RUNCODER_MODEL", "RUNCODER_IMAGE", "RUNCODER_GPUS"]) {
    if (process.env[k] !== undefined) say(`Note: ${k} is set in your environment (${process.env[k]}) and wins over the config file.`);
  }
  // A CPU or memory setting kept from before may not suit the new GPU size.
  const problem = shapeProblem(loadSettings());
  if (problem) say(`Note: ${problem} Remove RUNCODER_CPU and RUNCODER_MEMORY from ${paths.configFile} to use the defaults for this GPU.`);
}
