/**
 * Render 24h processor wake endpoint.
 *
 * Point cron-job.org (or any uptime cron) at:
 *   GET https://<render-host>/api/processor-wake
 * every 5 minutes.
 *
 * It reads the GitHub Actions runs for genspark-processor.yml. When the newest
 * live email-matrix run is at least 3 hours old (and no next run is already
 * queued), it dispatches a fresh email-matrix run. This repeats for each new
 * run, so a 6-hour matrix is replaced before it ends and the queue never stops.
 *
 * Required Render environment variables:
 *   GITHUB_TOKEN  GitHub PAT with "repo" + "workflow" scope
 *   GITHUB_REPO   default: afeni-67/genspark
 *   GITHUB_BRANCH default: main
 */

import { isCloudflareRuntime } from "../../src/lib/genspark/runtime";
import { withMongoScope } from "../../src/lib/genspark/mongo-scope.server";

interface WakeEvent {
  url: URL;
  req: { method: string; headers: Headers };
}

const WAKE_PATH = "/api/processor-wake";
const SCOUT_PING_PATH = "/api/scout-ping";
const SCOUT_TICK_PATH = "/api/scout-tick";
const WORKFLOW = "genspark-processor.yml";
const WAKE_AFTER_HOURS = 3;
const ACTIVE_STATUSES = new Set(["in_progress", "queued", "waiting", "pending", "requested"]);

let lastDispatchAt = 0;

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

interface RunRow {
  id: number;
  status?: string;
  event?: string;
  created_at?: string;
  run_started_at?: string;
  display_title?: string;
  name?: string;
  html_url?: string;
}

async function gh(
  token: string,
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; data: unknown; text: string }> {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "genspark-render-wake",
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers as Record<string, string> | undefined),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data, text };
}

async function isEmailMatrixRun(token: string, repoPath: string, run: RunRow): Promise<boolean> {
  const label = `${run.display_title || ""} ${run.name || ""}`.toLowerCase();
  if (/email[-\s]?matrix/.test(label)) return true;
  // Older runs have no run-name. Inspect their jobs for the email-matrix job.
  try {
    const jobs = await gh(token, `${repoPath}/actions/runs/${run.id}/jobs?per_page=30`);
    if (!jobs.ok) return false;
    const rows = ((jobs.data as { jobs?: { name?: string }[] } | null)?.jobs || []);
    return rows.some((j) => /email[-\s]?matrix/i.test(String(j.name || "")));
  } catch {
    return false;
  }
}

async function handleWake(): Promise<Response> {
  try {
    const { applySavedSettings } = await import("../../src/lib/genspark/settings.server");
    await applySavedSettings();
  } catch {
    /* keep server env */
  }
  const token = (process.env.GITHUB_TOKEN || "").trim();
  const repo = (process.env.GITHUB_REPO || "afeni-67/genspark").trim();
  const branch = (process.env.GITHUB_BRANCH || "main").trim() || "main";
  if (!token) {
    return json(
      {
        ok: false,
        error: "GITHUB_TOKEN is not set on Render. Add the GitHub PAT in Render environment variables.",
      },
      500,
    );
  }
  const [owner, name] = repo.split("/");
  if (!owner || !name) {
    return json({ ok: false, error: "GITHUB_REPO must look like owner/name." }, 500);
  }
  const repoPath = `/repos/${owner}/${name}`;

  const runsRes = await gh(
    token,
    `${repoPath}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=20`,
  );
  if (!runsRes.ok) {
    return json(
      {
        ok: false,
        error: `GitHub runs lookup failed (${runsRes.status})`,
        detail: runsRes.text.slice(0, 240),
      },
      502,
    );
  }
  const runs = ((runsRes.data as { workflow_runs?: RunRow[] } | null)?.workflow_runs || []).filter(
    (r) => ACTIVE_STATUSES.has(String(r.status || "")),
  );

  const flags = await Promise.all(runs.map((r) => isEmailMatrixRun(token, repoPath, r)));
  const active = runs.filter((_, i) => flags[i]);
  const inProgress = active.filter((r) => r.status === "in_progress");
  const pending = active.filter((r) => r.status !== "in_progress");
  const toIso = (r: RunRow) => r.run_started_at || r.created_at || "";
  const newest = [...inProgress].sort(
    (a, b) => new Date(toIso(b)).getTime() - new Date(toIso(a)).getTime(),
  )[0];

  const summary = {
    active_runs: active.map((r) => ({
      id: r.id,
      status: r.status,
      started_at: toIso(r),
      title: r.display_title || r.name || "",
    })),
  };

  if (pending.length > 0) {
    return json({
      ok: true,
      action: "skip",
      reason: "The next email-matrix run is already queued.",
      ...summary,
    });
  }

  const now = Date.now();
  let reason = "";
  let due = false;
  if (!newest) {
    // No live matrix at all: start one to restore 24h uptime.
    due = true;
    reason = "No live email-matrix run found. Started a new one.";
  } else {
    const started = new Date(toIso(newest)).getTime();
    const ageHours = Number.isNaN(started) ? 0 : (now - started) / 3_600_000;
    if (ageHours >= WAKE_AFTER_HOURS) {
      due = true;
      reason = `Current email-matrix run is ${ageHours.toFixed(2)}h old (limit ${WAKE_AFTER_HOURS}h). Started the next matrix.`;
    } else {
      return json({
        ok: true,
        action: "skip",
        reason: `Current email-matrix run is ${ageHours.toFixed(2)}h old. Next wake is at ${WAKE_AFTER_HOURS}h.`,
        ...summary,
      });
    }
  }

  if (!due) {
    return json({ ok: true, action: "skip", reason, ...summary });
  }
  if (now - lastDispatchAt < 45_000) {
    return json({ ok: true, action: "skip", reason: "Dispatch already sent recently.", ...summary });
  }
  lastDispatchAt = now;

  const slot = `wake-${now.toString(36)}`;
  const dispatch = await gh(token, `${repoPath}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    body: JSON.stringify({
      ref: branch,
      inputs: { slot, mode: "email-matrix" },
    }),
  });
  if (dispatch.status !== 204 && dispatch.status !== 201) {
    return json(
      {
        ok: false,
        action: "dispatch_failed",
        error: `GitHub dispatch failed (${dispatch.status})`,
        detail: dispatch.text.slice(0, 240),
        reason,
        ...summary,
      },
      502,
    );
  }
  return json({
    ok: true,
    action: "dispatched",
    mode: "email-matrix",
    slot,
    reason,
    ...summary,
  });
}

async function kickGenspark(): Promise<void> {
  try {
    const store = await import("../../src/lib/genspark/store.server");
    store.ensureGensparkLoop();
    if (isCloudflareRuntime()) {
      // Request-based runtime: drive the tick on demand.
      void store.cloudflareTick(true).catch(() => {});
      return;
    }
    const scout = await import("../../src/lib/genspark/scout.server");
    void scout.runScoutCampaigns();
  } catch {
    /* best effort */
  }
}

/** Run one bounded tick and wait for it (used by the GitHub Actions pinger). */
async function runTickAndWait(): Promise<void> {
  try {
    const store = await import("../../src/lib/genspark/store.server");
    store.ensureGensparkLoop();
    if (isCloudflareRuntime()) {
      await store.cloudflareTick(true);
      return;
    }
    const scout = await import("../../src/lib/genspark/scout.server");
    await scout.runScoutCampaigns();
  } catch {
    /* best effort */
  }
}

export default async function processorWakeMiddleware(
  event: WakeEvent,
  next: () => unknown | Promise<unknown>,
): Promise<unknown> {
  const method = (event.req.method || "GET").toUpperCase();
  const path = event.url.pathname;
  if (path === SCOUT_PING_PATH) {
    void withMongoScope(() => kickGenspark());
    return json({ ok: true, action: "scout-ping" });
  }
  if (path === SCOUT_TICK_PATH) {
    await withMongoScope(() => runTickAndWait());
    return json({ ok: true, action: "scout-tick", runtime: isCloudflareRuntime() ? "cloudflare" : "node" });
  }
  if (path !== WAKE_PATH) {
    // The Cloudflare Worker cron drives the tick through /api/scout-tick.
    // Page and server-function requests stay pure so chat actions never
    // share a Worker invocation with background sending work. Every request
    // gets its own MongoDB scope (Workers cannot reuse sockets across requests).
    return withMongoScope(() => next());
  }
  if (method !== "GET" && method !== "POST") {
    return json({ ok: false, error: "Use GET or POST." }, 405);
  }
  void withMongoScope(() => kickGenspark());
  try {
    return await withMongoScope(() => handleWake());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return json({ ok: false, error: "Wake check failed", detail: message.slice(0, 240) }, 500);
  }
}
