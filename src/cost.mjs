// Cost and credit from Google's own numbers.
//
// Usage: Cloud Monitoring's run.googleapis.com/container/billable_instance_time for every Cloud Run
// service in the project (all of it uses the credit, also runs under an earlier RUNCODER_SERVICE),
// the time Google bills, per revision (one per run), a few minutes behind. The running session is
// added from its own clock, which slightly overcounts the deploy.
// Prices: Google's price list (Cloud Billing catalog) in the billing account's currency, cached for
// a week in the state folder.
// Free tier: Cloud Run takes 240,000 vCPU-seconds and 450,000 GiB-seconds a month off the CPU and
// memory charge, as a spend discount at Tier 1 (us-central1) prices, shared by the billing account.
// GPUs have no free tier. Billing months follow Pacific time.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { paths, parseMemory, revisionShape } from "./config.mjs";
export { parseMemory };
import { accessToken } from "./cloud.mjs";
import { warn, log } from "./ui.mjs";

const WEEK = 7 * 24 * 3600 * 1000;
const FREE_VCPU_SECONDS = 240000;
const FREE_GIB_SECONDS = 450000;
const RUN_SERVICE_ID = "152E-C115-5142"; // Cloud Run in the billing catalog
// The price list's name for each Cloud Run GPU type (runcoder deploys without zonal redundancy).
const GPU_SKU = { "nvidia-rtx-pro-6000": "NVIDIA RTX Pro 6000 GPU", "nvidia-l4": "NVIDIA L4 GPU" };

async function getJson(url, token) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function unitPrice(sku) {
  const tiers = sku.pricingInfo?.[0]?.pricingExpression?.tieredRates || [];
  const t = tiers.find((r) => !r.startUsageAmount) || tiers[0];
  if (!t) return undefined;
  return Number(t.unitPrice.units || 0) + (t.unitPrice.nanos || 0) / 1e9;
}

// Prices for `regions`; throws unless each of `required` has them. The others may be missing from
// the price list: `checked` records that they were looked for.
async function fetchPrices(s, regions, required, token) {
  const gpuName = GPU_SKU[s.gpu];
  if (!gpuName) throw new Error(`no price list name known for GPU type ${s.gpu}`);
  const found = {};
  let pageToken = "";
  do {
    const q = new URLSearchParams({ currencyCode: s.currency, pageSize: "5000" });
    if (pageToken) q.set("pageToken", pageToken);
    const page = await getJson(`${s.billingApi}/v1/services/${RUN_SERVICE_ID}/skus?${q}`, token);
    for (const sku of page.skus || []) {
      const d = sku.description || "";
      for (const r of regions) {
        if (!d.endsWith(` in ${r}`)) continue;
        const p = (found[r] ||= {});
        if (d.startsWith(`${gpuName} with no zonal redundancy`)) p.gpu = unitPrice(sku);
        else if (d.startsWith("Services CPU (Instance-based billing)")) p.cpu = unitPrice(sku);
        else if (d.startsWith("Services Memory (Instance-based billing)")) p.mem = unitPrice(sku);
      }
    }
    pageToken = page.nextPageToken || "";
  } while (pageToken);
  const complete = Object.fromEntries(Object.entries(found).filter(([, p]) => p.gpu > 0 && p.cpu > 0 && p.mem > 0));
  for (const r of required) if (!complete[r]) throw new Error(`the price list has no ${s.gpu} prices for ${r}`);
  return { currency: s.currency, gpu: s.gpu, fetched: new Date().toISOString(), checked: regions, regions: complete };
}

// The price list for `regions`, from the week-old cache when it has them all (or knows the list
// has none for some); `required` regions must have prices.
async function prices(s, regions, token, required = regions) {
  const file = join(paths.state, `prices-${s.currency}-${s.gpu}.json`);
  let cache;
  try {
    cache = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  const usable = cache && required.every((r) => cache.regions?.[r]);
  const covers = usable && regions.every((r) => cache.regions?.[r] || cache.checked?.includes(r));
  const label = (c, extra = "") => `Google's price list of ${c.fetched.slice(0, 10)}${extra}`;
  if (covers && Date.now() - Date.parse(cache.fetched) < WEEK) return [cache, label(cache)];
  try {
    const live = await fetchPrices(s, regions, required, token);
    mkdirSync(paths.state, { recursive: true });
    writeFileSync(file, JSON.stringify(live, null, 1));
    return [live, label(live)];
  } catch (e) {
    log(`price list: ${e.message}`);
    if (usable) return [cache, label(cache, " (could not refresh it)")];
    return [undefined, "unknown (Google's price list could not be read)"];
  }
}

// Start of the current billing month: midnight Pacific time on the 1st.
export function monthStart(now = new Date()) {
  const la = (opts, d) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", ...opts }).formatToParts(d);
  const parts = Object.fromEntries(la({ year: "numeric", month: "2-digit" }, now).map((p) => [p.type, p.value]));
  const y = Number(parts.year);
  const m = Number(parts.month);
  const label = `${y}-${String(m).padStart(2, "0")}`;
  for (const offset of [8, 7]) {
    const d = new Date(Date.UTC(y, m - 1, 1, offset));
    const hour = la({ hour: "numeric", hourCycle: "h23" }, d).find((p) => p.type === "hour").value;
    if (Number(hour) === 0) return [d, label];
  }
  return [new Date(Date.UTC(y, m - 1, 1, 8)), label];
}

// Billable seconds per run since `start`: [{region, service, start, seconds, after}], oldest first;
// `after` is the part billed after `since` (in five-minute steps).
async function billedRuns(s, start, end, token, since = 0) {
  const filter = `metric.type="run.googleapis.com/container/billable_instance_time"`;
  const byRun = new Map();
  let pageToken = "";
  do {
    const q = new URLSearchParams({
      filter,
      "interval.startTime": start.toISOString(),
      "interval.endTime": end.toISOString(),
      "aggregation.alignmentPeriod": "300s",
      "aggregation.perSeriesAligner": "ALIGN_SUM",
    });
    if (pageToken) q.set("pageToken", pageToken);
    const page = await getJson(`${s.monitoringApi}/v3/projects/${s.project}/timeSeries?${q}`, token);
    for (const ts of page.timeSeries || []) {
      const region = ts.resource?.labels?.location || "?";
      const service = ts.resource?.labels?.service_name || "?";
      const key = `${region}/${service}/${ts.resource?.labels?.revision_name || "?"}`;
      const run = byRun.get(key) || { region, service, revision: ts.resource?.labels?.revision_name || "", start: Infinity, seconds: 0, after: 0 };
      for (const p of ts.points || []) {
        const v = Number(p.value?.doubleValue ?? p.value?.int64Value ?? 0);
        if (!(v > 0)) continue;
        run.seconds += v;
        if (Date.parse(p.interval.endTime) > since) run.after += v;
        run.start = Math.min(run.start, Date.parse(p.interval.endTime) - v * 1000);
      }
      byRun.set(key, run);
    }
    pageToken = page.nextPageToken || "";
  } while (pageToken);
  return [...byRun.values()].filter((r) => r.seconds > 0).sort((a, b) => a.start - b.start);
}

const round2 = (x) => Math.round(x * 100) / 100;

// The month so far and the rates for `region`. Never throws; pricesOk / usageOk say what is known.
export async function loadCost(s, region = s.regions[0]) {
  const regions = [...new Set(["us-central1", ...s.regions])]; // us-central1 prices the free tier
  const token = await accessToken();
  let [list, source] = await prices(s, regions, token);
  const [start, month] = monthStart();
  let symbol = s.currency;
  try {
    symbol = new Intl.NumberFormat("en-US", { style: "currency", currency: s.currency }).formatToParts(0).find((p) => p.type === "currency").value;
  } catch {}
  const balance = s.creditLeft !== null && s.creditLeft !== undefined;
  const since = balance ? Date.parse(s.creditAt) || 0 : 0;
  const c = { month, symbol, prices: source, pricesOk: !!list, usageOk: false, monthCost: 0, freeLeft: 0, gpuPerS: 0, cpumemPerS: 0, sessions: [], credit: balance ? s.creditLeft : s.monthlyCredit, balance, since, sinceCost: 0 };
  if (!list) {
    warn("Could not read Google's price list, so costs are unknown (details in the log).");
    return c;
  }
  const rate = (r) => list.regions[r];
  // Half a GPU is billed as half the GPU's price (Google counts its quota in milliGPUs and lists no
  // separate price): an assumption the README asks users to check against their bill.
  const cpumem = (p, sh) => sh.cpu * p.cpu + sh.gib * p.mem;
  const now = { gpus: s.gpus, cpu: s.cpu, gib: parseMemory(s.memory) };
  const tier1 = list.regions["us-central1"];
  c.gpuPerS = rate(region).gpu * s.gpus;
  c.cpumemPerS = cpumem(rate(region), now);
  c.freeLeft = s.freeTier ? FREE_VCPU_SECONDS * tier1.cpu + FREE_GIB_SECONDS * tier1.mem : 0;
  try {
    if (!s.project) throw new Error("no project set");
    // From the balance's date if that is earlier than this month; the free tier starts again each month.
    const from = balance && since && since < start.getTime() ? new Date(since) : start;
    if (Date.now() - from.getTime() > 42 * 86400e3) throw new Error("Cloud Monitoring keeps billed time for six weeks; the balance is older");
    const freeTier = c.freeLeft;
    let month0 = "";
    const runs = await billedRuns(s, from, new Date(), token, since);
    // A run in a region outside RUNCODER_REGIONS (an earlier setting, another tool) is priced at
    // that region's own prices; one whose region the price list lacks is listed as unknown.
    const more = [...new Set(runs.map((r) => r.region))].filter((r) => !list.regions[r] && !list.checked?.includes(r));
    if (more.length) {
      const [wider, wsource] = await prices(s, [...regions, ...more], token, regions);
      if (wider) [list, source, c.prices] = [wider, wsource, wsource];
    }
    for (const r of runs) {
      const m = monthStart(new Date(r.start))[1];
      if (m !== month0) [month0, c.freeLeft] = [m, freeTier];
      const p = rate(r.region);
      const sh = revisionShape(r.revision, s);
      if (!p) {
        if (m === month) c.sessions.push({ start: new Date(r.start), region: r.region, service: r.service, minutes: r.seconds / 60, cost: 0, priced: false, gpus: sh.gpus });
        continue;
      }
      const cm = r.seconds * cpumem(p, sh);
      const covered = Math.min(cm, c.freeLeft);
      c.freeLeft -= covered;
      const cost = r.seconds * p.gpu * sh.gpus + cm - covered;
      c.sinceCost += r.seconds ? (cost * r.after) / r.seconds : 0;
      if (m !== month) continue; // only this month's runs are listed
      c.monthCost += cost;
      c.sessions.push({ start: new Date(r.start), region: r.region, service: r.service, minutes: r.seconds / 60, cost, priced: true, gpus: sh.gpus });
    }
    if (month0 !== month) c.freeLeft = freeTier; // no run yet this month
    c.usageOk = true;
  } catch (e) {
    log(`cloud monitoring: ${e.message}`);
    warn("Could not read this month's billed time from Cloud Monitoring, so the credit left is unknown (details in the log).");
  }
  return c;
}

// ---------------------------------------------------------------- figures for the messages
export const money = (c, x) => (c.pricesOk ? `${c.symbol}${round2(x).toFixed(2)}` : "an unknown amount");
// Cost of `seconds` of this run: the GPU always, CPU and memory only past the free tier left.
export const sessionCost = (c, seconds) => seconds * c.gpuPerS + Math.max(0, seconds * c.cpumemPerS - c.freeLeft);
export const fullRate = (c) => (c.gpuPerS + c.cpumemPerS) * 3600;
export function rateLine(c, seconds = 0) {
  if (!c.pricesOk) return "an unknown hourly rate (no price list)";
  const left = c.freeLeft - seconds * c.cpumemPerS;
  if (left > 0) {
    return `${c.symbol}${(c.gpuPerS * 3600).toFixed(2)} per hour while Cloud Run's free CPU and memory last (about ${Math.floor(left / c.cpumemPerS / 60)} more minutes), then ${c.symbol}${fullRate(c).toFixed(2)}`;
  }
  return `${c.symbol}${fullRate(c).toFixed(2)} per hour`;
}
export const costKnown = (c) => c.pricesOk && c.usageOk;
export const monthUsed = (c, seconds = 0) => round2(c.monthCost) + round2(sessionCost(c, seconds));
// Used against the credit: this month's billed cost, or, with a balance, what was billed after it was read.
export const creditUsed = (c, seconds = 0) => (c.balance ? round2(c.sinceCost) + round2(sessionCost(c, seconds)) : monthUsed(c, seconds));
export const creditLeft = (c, seconds = 0) => c.credit - creditUsed(c, seconds);
export function minutesLeft(c, seconds = 0) {
  const left = creditLeft(c, seconds);
  const free = Math.max(0, c.freeLeft - seconds * c.cpumemPerS);
  const fs = free / c.cpumemPerS;
  const t = left <= c.gpuPerS * fs ? left / c.gpuPerS : fs + (left - c.gpuPerS * fs) / (c.gpuPerS + c.cpumemPerS);
  return Math.max(0, Math.floor(t / 60));
}
export const creditEnabled = (c) => c.balance || c.credit > 0;
export const creditUsedUp = (c, seconds = 0) => creditEnabled(c) && costKnown(c) && creditLeft(c, seconds) <= 0;
const day = (t) => new Date(t).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
export function creditLine(c, seconds = 0) {
  if (!costKnown(c)) return `Credit left${c.balance ? "" : " this month"}: unknown (see the warning above). Check Billing > Credits in the Cloud console.`;
  if (c.balance) {
    const left = creditLeft(c, seconds);
    const read = `${money(c, c.credit)} on Billing > Credits at ${day(c.since)}, minus ${money(c, creditUsed(c, seconds))} billed by Cloud Run since`;
    const old = Date.now() - c.since > 31 * 86400e3 ? " New credits may have arrived since: read Billing > Credits again and run: runcoder credit --left AMOUNT" : "";
    if (left > 0) return `Credit left: about ${money(c, left)} (${read}; about ${minutesLeft(c, seconds)} more GPU minutes).${old}`;
    return `Credit looks USED UP: ${read}. Further use is charged to your card.${old}`;
  }
  const used = money(c, monthUsed(c, seconds));
  const left = creditLeft(c, seconds);
  if (left > 0) {
    return `Credit left this month: about ${money(c, left)} of ${money(c, c.credit)} (${used} billed by Cloud Run in this project, about ${minutesLeft(c, seconds)} more GPU minutes).`;
  }
  return `Credit this month looks USED UP: ${used} billed by Cloud Run in this project against ${money(c, c.credit)}. Further use is charged to your card.`;
}
