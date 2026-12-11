// Google Cloud through the gcloud CLI: login and project checks, deploy, delete. gcloud does all
// the signing in (`gcloud auth login`); runcoder keeps no credentials of its own.

import { run, sleep } from "./proc.mjs";
import { deployRegions, revisionSuffix, SERVE } from "./config.mjs";
import { builtModel } from "./models.mjs";
import { hfFiles, importScript } from "./hf.mjs";
import { say, warn, die, log } from "./ui.mjs";

export function gcloud(s, args, opts) {
  const project = s.project ? [`--project=${s.project}`] : [];
  return run("gcloud", [...project, "--quiet", ...args], opts).then((r) => {
    if (r.stderr.trim()) log(`gcloud ${args.slice(0, 4).join(" ")}: ${r.stderr.trim().slice(-2000)}`);
    return r;
  });
}

export async function gcloudInstalled() {
  try {
    return (await run("gcloud", ["--version"])).code === 0;
  } catch {
    return false;
  }
}
export async function account() {
  const r = await run("gcloud", ["auth", "list", "--filter=status:ACTIVE", "--format=value(account)"]).catch(() => ({ stdout: "" }));
  return r.stdout.trim().split(/\r?\n/)[0] || "";
}
export async function accessToken() {
  const r = await run("gcloud", ["auth", "print-access-token"]).catch(() => ({ code: 1, stdout: "" }));
  return r.code === 0 ? r.stdout.trim() : "";
}
export async function apiEnabled(s, api) {
  const r = await gcloud(s, ["services", "list", "--enabled", `--filter=config.name=${api}`, "--format=value(config.name)"]);
  return r.code === 0 && r.stdout.includes(api);
}

// Whether the service exists in one region. Throws if Cloud Run cannot be listed there.
async function existsIn(s, region) {
  const r = await gcloud(s, ["run", "services", "list", `--region=${region}`, "--format=value(metadata.name)"]);
  if (r.code !== 0) throw new Error(`could not list Cloud Run services in ${region}`);
  return r.stdout.split(/\r?\n/).some((l) => l.trim() === s.service);
}

// The regions where the service exists, in any Cloud Run region: a run under other
// RUNCODER_REGIONS may have left one anywhere. With no --region gcloud lists every region; gcloud's
// own run/region setting would narrow that to one, so RUNCODER_REGIONS are also listed one by one.
// Throws if Cloud Run cannot be listed, so a network or login problem is never mistaken for
// "nothing is running".
export async function serviceRegions(s) {
  const found = new Set();
  for (const region of s.regions) if (await existsIn(s, region)) found.add(region);
  const all = await gcloud(s, ["run", "services", "list", "--format=value(metadata.name,region)"]);
  if (all.code !== 0) throw new Error("could not list Cloud Run services in every region");
  for (const l of all.stdout.split(/\r?\n/)) {
    const [name, region] = l.trim().split(/\s+/);
    if (name === s.service && region) found.add(region);
  }
  return [...found];
}

// False once the service is gone from the region it runs in (deleted by `runcoder down` or in the
// Cloud console); true while it exists or when that cannot be told.
export async function serviceStillThere(s, region) {
  try {
    return await existsIn(s, region);
  } catch {
    return true;
  }
}

// Deletes the service in every region and confirms it is gone. Returns false if that cannot be confirmed.
export async function deleteEverything(s) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    let regions;
    try {
      regions = await serviceRegions(s);
    } catch {
      warn(`Could not list Cloud Run services (attempt ${attempt} of 5); retrying.`);
      await sleep(10 * s.timeScale);
      continue;
    }
    if (!regions.length) return true;
    for (const region of regions) {
      say(`Deleting ${s.service} in ${region}...`);
      const r = await gcloud(s, ["run", "services", "delete", s.service, `--region=${region}`]);
      if (r.code !== 0) {
        warn(`Delete in ${region} failed (attempt ${attempt} of 5); retrying.`); // e.g. a deploy still in progress
        await sleep(10 * s.timeScale);
      }
    }
  }
  try {
    return (await serviceRegions(s)).length === 0;
  } catch {
    return false;
  }
}

export async function activeInstances(s) {
  const token = await accessToken();
  if (!token) return "unknown";
  const end = new Date();
  const q = new URLSearchParams({
    filter: `metric.type="run.googleapis.com/container/instance_count" AND resource.labels.service_name="${s.service}" AND metric.labels.state="active"`,
    "interval.startTime": new Date(end - 180e3).toISOString(),
    "interval.endTime": end.toISOString(),
  });
  try {
    const res = await fetch(`${s.monitoringApi}/v3/projects/${s.project}/timeSeries?${q}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return "unknown";
    const body = await res.json();
    // One series per revision and region; each one's newest point comes first.
    const count = (body.timeSeries || []).reduce((n, ts) => n + Number(ts.points?.[0]?.value?.int64Value ?? 0), 0);
    return String(count);
  } catch {
    return "unknown";
  }
}

// The service account runcoder setup makes for the server: no roles, so the model server (and
// anything a model download could run on it) can reach nothing else in the project.
export const SERVER_ACCOUNT = "runcoder-server";
export const serverAccount = (project) => `${SERVER_ACCOUNT}@${project}.iam.gserviceaccount.com`;

// Makes the server's service account if it does not exist. Returns its email, or "" with the
// reason said.
export async function ensureServerAccount(s) {
  const email = serverAccount(s.project);
  if ((await gcloud(s, ["iam", "service-accounts", "describe", email, "--format=value(email)"])).code === 0) return email;
  const r = await gcloud(s, ["iam", "service-accounts", "create", SERVER_ACCOUNT, "--display-name=runcoder GPU server (no roles)"]);
  if (r.code === 0) return email;
  const err = r.stderr.split(/\r?\n/).filter((l) => l.includes("ERROR")).pop() || r.stderr.trim().split(/\r?\n/).pop() || "";
  warn(`Could not create the service account ${email}: ${err.slice(0, 300)}`);
  say(`  Creating it needs the Service Account Admin role (roles/iam.serviceAccountAdmin) or Owner on ${s.project}, and the IAM API (iam.googleapis.com) on.`);
  say("  Until then the server runs as the project's default service account. Run runcoder setup again once your login has that role.");
  return "";
}

export async function preflight(s) {
  if (!s.project) die("No Google Cloud project is set. Run: runcoder setup");
  if (!(await gcloudInstalled())) die("gcloud (the Google Cloud CLI) is not installed: https://cloud.google.com/sdk/docs/install");
  if (!(await account())) die("gcloud is not logged in. Run: gcloud auth login");
  const r = await gcloud(s, ["projects", "describe", s.project, "--format=value(projectId)"]);
  if (r.code !== 0) die(`The current gcloud login cannot open project ${s.project}. Run: runcoder setup`);
  if (!(await apiEnabled(s, "run.googleapis.com"))) die(`The Cloud Run API is off in ${s.project}. Run: runcoder setup`);
}

// Starts the GPU service, trying each region in turn. Returns the region it runs in, or null once
// aborted() is true (cleanup has started): no further region is tried.
export async function deploy(s, onAttempt, aborted = () => false) {
  const regions = deployRegions(s);
  // What the server runs: Ollama pulling the model, or, for a model it cannot pull (split into
  // parts on Hugging Face), a script that builds it; sent base64-encoded as gcloud splits on commas.
  let start = `${SERVE} sleep 5; until ollama pull ${s.model}; do sleep 10; done; wait`;
  const built = builtModel(s.model);
  if (built) {
    let parts;
    try {
      parts = await hfFiles(s.model);
    } catch (e) {
      die(`Could not list ${s.model} on Hugging Face: ${e.message}. Nothing was started.`);
    }
    say(`${built.name}: ${parts.length} part(s) from Hugging Face, built on the server.`);
    start = `echo ${Buffer.from(importScript(s, built, parts)).toString("base64")} | base64 -d | bash`;
  }
  if (!s.serviceAccount) {
    warn(`The server runs as the project's default service account, which often has broad roles in ${s.project}. Run runcoder setup again to give it its own account with no roles (${serverAccount(s.project)}).`);
  }
  for (const region of regions) {
    if (aborted()) return null;
    say(`Starting the GPU server in ${region} (takes 1-2 minutes)...`);
    onAttempt(region);
    // Half a GPU is a preview feature: Cloud Run takes it only on a service marked BETA, which
    // gcloud's beta track does (gcloud run deploy has no flag for it).
    const r = await gcloud(s, [
      ...(s.gpus === 0.5 ? ["beta"] : []), "run", "deploy", s.service, `--region=${region}`, `--image=${s.image}`,
      `--cpu=${s.cpu}`, `--memory=${s.memory}`, `--gpu=${s.gpus}`, `--gpu-type=${s.gpu}`, "--no-gpu-zonal-redundancy",
      `--revision-suffix=${revisionSuffix(s)}`,
      "--no-cpu-throttling", "--min-instances=0", "--max-instances=1", "--concurrency=4", "--timeout=3600",
      "--no-allow-unauthenticated", "--labels=managed-by=runcoder",
      ...(s.serviceAccount ? [`--service-account=${s.serviceAccount}`] : []),
      // Flash attention and an 8-bit conversation cache: measured on half an RTX PRO 6000 with
      // qwen4 (2026-12-05), a 17,000-token prompt is read 2.5 times faster (5,174 against 2,056
      // tokens/s) for about 7% slower writing (144 against 155 tokens/s). Coding tools send long prompts.
      `--set-env-vars=OLLAMA_HOST=0.0.0.0:8080,OLLAMA_KEEP_ALIVE=-1,OLLAMA_CONTEXT_LENGTH=${s.context},OLLAMA_NUM_PARALLEL=1,OLLAMA_FLASH_ATTENTION=1,OLLAMA_KV_CACHE_TYPE=q8_0`,
      "--command=bash",
      `--args=-c,${start}`,
    ]);
    if (r.code === 0) {
      say(`GPU server is up in ${region}.`);
      return region;
    }
    const err = r.stderr.split(/\r?\n/).filter((l) => l.includes("ERROR")).pop() || r.stderr.trim().split(/\r?\n/).pop() || "";
    warn(`Could not start in ${region}: ${err.slice(0, 220)}`);
    await gcloud(s, ["run", "services", "delete", s.service, `--region=${region}`]);
  }
  die(`Could not start the GPU server in any of: ${regions.join(" ")}.`);
}
