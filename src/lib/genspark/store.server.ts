import { MongoClient } from "mongodb";
import type { EmailHit, ExtractMode, Job, JobType, RelayLaunch, RelayPublic, WorkerBeat, WorkspaceState } from "./types";
import { extractSource } from "./extractor";
import { extractShopifyBatch, parseWebsiteList } from "./shopify.server";
import { generateGeminiReply } from "./gemini-api.server";
import { runScoutCampaigns } from "./scout.server";
import { isCloudflareRuntime } from "./runtime";
import { currentMongoScope } from "./mongo-scope.server";
import { applySavedSettings } from "./settings.server";

type Memory = {
  credits: number;
  jobs: Job[];
  workers: WorkerBeat[];
  log: string[];
  mongoError: string;
  queue: "memory" | "mongodb";
};

const PREVIEW_ID = "genspark-preview";
const THREE_HOURS = 3 * 60 * 60 * 1000;

type RelayBox = {
  token: string;
  repo: string;
  branch: string;
  armed: boolean;
  anchorStart: string;
  nextLaunchAt: string;
  nextKey: string;
  launches: RelayLaunch[];
  lastError: string;
  timer: ReturnType<typeof setTimeout> | null;
};

function relayBox(): RelayBox {
  const g = globalThis as typeof globalThis & { __gensparkRelay?: RelayBox };
  if (!g.__gensparkRelay) {
    g.__gensparkRelay = {
      token: "",
      repo: "afeni-67/genspark",
      branch: "main",
      armed: false,
      anchorStart: "",
      nextLaunchAt: "",
      nextKey: "",
      launches: [],
      lastError: "",
      timer: null,
    };
  }
  return g.__gensparkRelay;
}

function mem(): Memory {
  const g = globalThis as typeof globalThis & { __genspark?: Memory };
  if (!g.__genspark) {
    g.__genspark = { credits: 999999, jobs: [], workers: [], log: [], mongoError: "", queue: "memory" };
  }
  return g.__genspark;
}

function nowIso() {
  return new Date().toISOString();
}

function pushLog(line: string) {
  const state = mem();
  state.log = [`${new Date().toISOString().slice(11, 19)}  ${line}`, ...state.log].slice(0, 18);
}

let clientPromise: Promise<MongoClient | null> | null = null;

function applyMongoUri(uri: string) {
  const trimmed = uri.trim();
  if (!trimmed || !/^mongodb(\+srv)?:\/\//.test(trimmed)) return;
  if (process.env.MONGODB_URI !== trimmed) {
    process.env.MONGODB_URI = trimmed;
    clientPromise = null;
    mem().queue = "memory";
    mem().mongoError = "";
  }
}

async function connectStoreClient(uri: string): Promise<MongoClient | null> {
  try {
    const client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 8000,
      socketTimeoutMS: 45000,
      maxPoolSize: 5,
      minPoolSize: 0,
      maxIdleTimeMS: 60_000,
      retryWrites: true,
      retryReads: true,
    });
    await client.connect();
    const db = client.db(process.env.MONGODB_DB || "genspark");
    await db.collection("jobs").createIndex({ status: 1, createdAt: 1 });
    await db.collection("workers").createIndex({ lastSeen: 1 });
    mem().queue = "mongodb";
    mem().mongoError = "";
    pushLog("Connected the queue to MongoDB");
    return client;
  } catch (err) {
    mem().queue = "memory";
    mem().mongoError = (err instanceof Error ? err.message : "MongoDB connection failed").replace(
      /\/\/[^@\s]+@/g,
      "//***@",
    );
    pushLog(`MongoDB unavailable — preview queue only (${mem().mongoError})`);
    return null;
  }
}

async function mongo(): Promise<MongoClient | null> {
  const uri = process.env.MONGODB_URI;
  if (!uri) return null;
  if (isCloudflareRuntime()) {
    // Workers: one connection per request, never reused across requests.
    const scope = currentMongoScope();
    if (scope) {
      if (!scope.store) {
        scope.store = connectStoreClient(uri).then((client) => {
          if (client) scope.clients.add(client);
          return client;
        });
      }
      return scope.store;
    }
    return connectStoreClient(uri);
  }
  if (!clientPromise) {
    clientPromise = connectStoreClient(uri);
  }
  return clientPromise;
}

function db() {
  return mongo().then((c) => (c ? c.db(process.env.MONGODB_DB || "genspark") : null));
}

function withoutMongoId(row: Job & { _id?: unknown }): Job {
  const { _id: _ignored, ...job } = row;
  return job;
}

function fresh(worker: WorkerBeat | null | undefined): boolean {
  if (!worker?.lastSeen) return false;
  return Date.now() - new Date(worker.lastSeen).getTime() < 25_000;
}

async function listWorkers(): Promise<WorkerBeat[]> {
  const database = await db();
  if (!database) return mem().workers;
  // Newest heartbeats first so active workers are never hidden behind old rows.
  const rows = await database
    .collection<WorkerBeat>("workers")
    .find({})
    .sort({ lastSeen: -1 })
    .limit(20)
    .toArray();
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    status: r.status,
    startedAt: r.startedAt,
    lastSeen: r.lastSeen,
    claimed: r.claimed || 0,
    currentJobId: r.currentJobId || "",
  }));
}

async function upsertWorker(worker: WorkerBeat) {
  const database = await db();
  if (!database) {
    const all = mem().workers.filter((w) => w.id !== worker.id);
    all.push(worker);
    mem().workers = all;
    return;
  }
  await database.collection("workers").updateOne({ id: worker.id }, { $set: worker }, { upsert: true });
}

function slimJob(job: Job, hotCap = 120): Job {
  // Cap payload size so getWorkspace polling cannot OOM / abort Render.
  const emails = Array.isArray(job.emails) ? job.emails : [];
  const isHot = job.status === "running" || job.status === "queued";
  const cap = isHot ? hotCap : 30;
  const textCap = job.type === "ai-agent" ? 60_000 : isHot ? 4000 : 500;
  return {
    ...job,
    emails: emails.slice(0, cap),
    emailsTotal: typeof job.emailsTotal === "number" ? job.emailsTotal : emails.length,
    resultText: (job.resultText || "").slice(0, textCap),
    steps: Array.isArray(job.steps) ? job.steps.slice(-80) : [],
    pdfs: Array.isArray(job.pdfs) ? job.pdfs.slice(0, 30) : [],
  };
}

async function readJobs(
  ownerId?: string,
  opts?: { jobIds?: string[]; types?: string[]; hotCap?: number; limit?: number },
): Promise<Job[]> {
  const database = await db();
  const hotCap = opts?.hotCap ?? 120;
  const limit = opts?.limit ?? 80;
  const jobIds = opts?.jobIds?.length ? opts.jobIds : undefined;
  const types = opts?.types?.length ? opts.types : undefined;
  if (!database) {
    let rows = [...mem().jobs];
    if (ownerId) rows = rows.filter((j) => !j.ownerId || j.ownerId === ownerId);
    if (jobIds) rows = rows.filter((j) => jobIds.includes(j.id));
    if (types) rows = rows.filter((j) => types.includes(j.type));
    return rows
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit)
      .map((j) => slimJob(j, hotCap));
  }
  const filter: Record<string, unknown> = ownerId ? { ownerId } : {};
  if (jobIds) filter.id = { $in: jobIds };
  if (types) filter.type = { $in: types };
  const rows = await database
    .collection<Job & { _id?: unknown }>("jobs")
    .find(filter, {
      // Avoid shipping multi-MB resultText blobs on every poll
      projection: { resultText: 0 },
    })
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray();
  // Only load reply text for live jobs or explicit jobIds. Completed history is
  // large; loading it into every workspace poll breaks the Worker limits.
  const aiIds = rows
    .filter(
      (r) =>
        r.type === "ai-agent" &&
        (jobIds || r.status === "running" || r.status === "queued"),
    )
    .map((r) => r.id)
    .filter(Boolean);
  const aiTexts = new Map<string, string>();
  if (aiIds.length) {
    const aiRows = await database
      .collection<{ id: string; resultText?: string }>("jobs")
      .find({ id: { $in: aiIds } }, { projection: { id: 1, resultText: 1 } })
      .toArray();
    for (const r of aiRows) aiTexts.set(r.id, r.resultText || "");
  }
  return rows.map((row) =>
    slimJob(withoutMongoId({ ...row, resultText: aiTexts.get(row.id) || "" }), hotCap),
  );
}

/** Recent AI Studio history with a size cap so the Worker stays inside limits. */
export async function aiHistory(input: { ownerId?: string; limit?: number }): Promise<Job[]> {
  const limit = Math.min(Math.max(1, input.limit ?? 10), 20);
  const cap = (job: Job): Job => ({
    ...job,
    resultText: (job.resultText || "").slice(0, 30_000),
    steps: (job.steps || []).slice(-40),
  });
  const database = await db();
  if (!database) {
    let rows = [...mem().jobs].filter((j) => j.type === "ai-agent");
    if (input.ownerId) rows = rows.filter((j) => !j.ownerId || j.ownerId === input.ownerId);
    return rows
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit)
      .map((j) => cap(slimJob(j)));
  }
  const filter: Record<string, unknown> = { type: "ai-agent" };
  if (input.ownerId) filter.ownerId = input.ownerId;
  const rows = await database
    .collection<Job & { _id?: unknown }>("jobs")
    .find(filter, { projection: { resultText: 0 } })
    .sort({ createdAt: -1 })
    .limit(limit)
    .toArray();
  const ids = rows.map((r) => r.id).filter(Boolean);
  const texts = new Map<string, string>();
  if (ids.length) {
    const textRows = await database
      .collection<{ id: string; resultText?: string }>("jobs")
      .find({ id: { $in: ids } }, { projection: { id: 1, resultText: 1 } })
      .toArray();
    for (const t of textRows) texts.set(t.id, (t.resultText || "").slice(0, 30_000));
  }
  return rows.map((row) =>
    cap(slimJob(withoutMongoId({ ...row, resultText: texts.get(row.id) || "" }))),
  );
}

/** User text inside a stored harness prompt. */
function harnessPromptText(prompt: string): string {
  const marker = prompt.lastIndexOf("User message:");
  if (marker >= 0) return prompt.slice(marker + "User message:".length).trim();
  return prompt.replace(/^\[model:[^\]]+\]\s*/, "").trim();
}

export type AiChatSummary = {
  id: string;
  title: string;
  updatedAt: string;
  status: Job["status"];
  live: boolean;
};

/** Chat list for AI Studio. Jobs without a chatId become their own chat. */
export async function aiChats(input: { ownerId?: string; limit?: number }): Promise<AiChatSummary[]> {
  const limit = Math.min(Math.max(1, input.limit ?? 40), 80);
  const database = await db();
  let rows: Job[];
  if (!database) {
    rows = [...mem().jobs]
      .filter((j) => j.type === "ai-agent" && (!input.ownerId || !j.ownerId || j.ownerId === input.ownerId))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit * 3);
  } else {
    const filter: Record<string, unknown> = { type: "ai-agent" };
    if (input.ownerId) filter.ownerId = input.ownerId;
    const docs = await database
      .collection<Job & { _id?: unknown }>("jobs")
      .find(filter, { projection: { resultText: 0, steps: 0, emails: 0 } })
      .sort({ createdAt: -1 })
      .limit(limit * 3)
      .toArray();
    rows = docs.map(withoutMongoId);
  }
  const byChat = new Map<string, AiChatSummary>();
  for (const job of rows) {
    const id = job.chatId || job.id;
    const active = job.status === "queued" || job.status === "running";
    const text = harnessPromptText(job.prompt || "").replace(/\s+/g, " ").trim();
    const title = (text || job.title || "Chat").slice(0, 70);
    const existing = byChat.get(id);
    if (!existing) {
      byChat.set(id, {
        id,
        title,
        updatedAt: job.createdAt || job.updatedAt || "",
        status: job.status,
        live: active,
      });
    } else {
      // Rows are newest first: the earliest prompt gives the chat title.
      existing.title = title;
      if (active) {
        existing.status = job.status;
        existing.live = true;
      }
      if ((job.createdAt || "") > existing.updatedAt) existing.updatedAt = job.createdAt;
    }
  }
  return [...byChat.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).slice(0, limit);
}

/** One chat with its messages (jobs) in time order. */
export async function aiChatMessages(input: { ownerId?: string; chatId: string }): Promise<Job[]> {
  const chatId = (input.chatId || "").slice(0, 90);
  if (!chatId) return [];
  const cap = (job: Job): Job => ({
    ...job,
    resultText: (job.resultText || "").slice(0, 30_000),
    steps: (job.steps || []).slice(-40),
  });
  const database = await db();
  if (!database) {
    return [...mem().jobs]
      .filter(
        (j) =>
          j.type === "ai-agent" &&
          (j.chatId || j.id) === chatId &&
          (!input.ownerId || !j.ownerId || j.ownerId === input.ownerId),
      )
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
      .slice(-40)
      .map((j) => cap(slimJob(j)));
  }
  const filter: Record<string, unknown> = {
    type: "ai-agent",
    $or: [{ chatId }, { id: chatId }],
  };
  if (input.ownerId) filter.ownerId = input.ownerId;
  const rows = await database
    .collection<Job & { _id?: unknown }>("jobs")
    .find(filter, { projection: { resultText: 0 } })
    .sort({ createdAt: 1 })
    .limit(60)
    .toArray();
  const ids = rows.map((r) => r.id).filter(Boolean);
  const texts = new Map<string, string>();
  if (ids.length) {
    const textRows = await database
      .collection<{ id: string; resultText?: string }>("jobs")
      .find({ id: { $in: ids } }, { projection: { id: 1, resultText: 1 } })
      .toArray();
    for (const t of textRows) texts.set(t.id, (t.resultText || "").slice(0, 30_000));
  }
  return rows.map((row) =>
    cap(slimJob(withoutMongoId({ ...row, resultText: texts.get(row.id) || "" }))),
  );
}

/** Lightweight job list for 0.5s live progress polling. */
export async function progressSnapshot(input: {
  ownerId?: string;
  jobIds?: string[];
  types?: string[];
}): Promise<Job[]> {
  try {
    return await readJobs(input.ownerId, {
      jobIds: input.jobIds,
      types: input.types,
      hotCap: 200,
      limit: 60,
    });
  } catch {
    return [];
  }
}

export async function getJobEmails(id: string): Promise<EmailHit[]> {
  const database = await db();
  if (!database) {
    const job = mem().jobs.find((j) => j.id === id);
    return Array.isArray(job?.emails) ? (job!.emails as EmailHit[]) : [];
  }
  try {
    // Large frontier jobs keep the full email set in job_emails and only a
    // short preview in the job document. Read the full set when available.
    const rows = await database
      .collection("job_emails")
      .find(
        { job: id },
        { projection: { _id: 0, email: 1, name: 1, role: 1, score: 1, src: 1, context: 1 } },
      )
      .sort({ score: -1 })
      .limit(50000)
      .toArray();
    if (rows.length) {
      return rows.map((r) => ({
        email: String(r.email || ""),
        name: String(r.name || ""),
        role: (r.role || "author") as EmailHit["role"],
        confidence: Number(r.score ?? 0.8),
        source: String(r.src || ""),
        context: String(r.context || "frontier"),
      })) as EmailHit[];
    }
    const row = await database.collection("jobs").findOne({ id }, { projection: { emails: 1 } });
    const emails = (row as unknown as { emails?: unknown } | null)?.emails;
    return Array.isArray(emails) ? (emails as EmailHit[]) : [];
  } catch {
    return [];
  }
}

async function writeJob(job: Job) {
  const database = await db();
  if (!database) {
    const idx = mem().jobs.findIndex((j) => j.id === job.id);
    if (idx >= 0) mem().jobs[idx] = job;
    else mem().jobs.unshift(job);
    mem().jobs = mem().jobs.slice(0, 40);
    return;
  }
  await database.collection("jobs").updateOne({ id: job.id }, { $set: job }, { upsert: true });
}

async function patchJob(id: string, patch: Partial<Job>) {
  const database = await db();
  const updatedAt = nowIso();
  if (!database) {
    const job = mem().jobs.find((j) => j.id === id);
    if (job) Object.assign(job, patch, { updatedAt });
    return;
  }
  await database.collection("jobs").updateOne({ id }, { $set: { ...patch, updatedAt } });
}

async function getCredits(): Promise<number> {
  const database = await db();
  if (!database) return mem().credits;
  const doc = await database.collection<{ value: number }>("meta").findOne({ id: "credits" });
  if (!doc) {
    await database.collection("meta").insertOne({ id: "credits", value: 999999 });
    return 999999;
  }
  return doc.value;
}

async function setCredits(value: number) {
  const database = await db();
  if (!database) {
    mem().credits = value;
    return;
  }
  await database.collection("meta").updateOne({ id: "credits" }, { $set: { id: "credits", value } }, { upsert: true });
}

function previewWorker(): WorkerBeat {
  const existing = mem().workers.find((w) => w.id === PREVIEW_ID);
  if (existing) return existing;
  const beat: WorkerBeat = {
    id: PREVIEW_ID,
    kind: "preview",
    status: "idle",
    startedAt: nowIso(),
    lastSeen: nowIso(),
    claimed: 0,
    currentJobId: "",
  };
  mem().workers.push(beat);
  return beat;
}

async function remoteAlive(): Promise<boolean> {
  const workers = await listWorkers();
  return workers.some((w) => w.kind === "github" && fresh(w));
}

async function claimNext(workerId: string): Promise<Job | null> {
  const database = await db();
  const leaseUntil = new Date(Date.now() + 10 * 60_000).toISOString();
  const stamp = nowIso();
  if (!database) {
    const job = mem()
      .jobs.filter((j) => j.status === "queued")
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))[0];
    if (!job) return null;
    job.status = "running";
    job.claimedBy = workerId;
    job.stage = `Claimed by ${workerId}`;
    job.progress = 6;
    job.updatedAt = stamp;
    return job;
  }
  const doc = await database.collection<Job>("jobs").findOneAndUpdate(
    { status: "queued" },
    {
      $set: {
        status: "running",
        claimedBy: workerId,
        stage: `Claimed by ${workerId}`,
        progress: 6,
        updatedAt: stamp,
        leaseUntil,
      },
      $inc: { attempts: 1 },
    },
    { sort: { createdAt: 1 }, returnDocument: "after" },
  );
  return doc ? withoutMongoId(doc as Job & { _id?: unknown }) : null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function finishExtraction(job: Job) {
  await patchJob(job.id, { stage: "Reading source", progress: 28 });
  await sleep(400);
  try {
    const extracted = await extractSource({
      text: job.sourceText,
      url: job.sourceType === "url" ? job.sourceUrl : "",
      mode: job.extractMode,
    });
    await patchJob(job.id, { stage: "Deobfuscating, scoring, dropping junk", progress: 72 });
    const hits = extracted.hits;
    const summary =
      hits.length === 0
        ? "Finished with no usable addresses. Junk like image filenames and noreply was dropped."
        : `Done — ${hits.length} address${hits.length === 1 ? "" : "es"} kept${
            extracted.pdfs.length ? `, ${extracted.pdfs.length} PDF link${extracted.pdfs.length === 1 ? "" : "s"} noted for the GitHub worker` : ""
          }.`;
    await patchJob(job.id, {
      status: "completed",
      stage: summary,
      progress: 100,
      emails: hits,
      pdfs: extracted.pdfs,
      resultText: extracted.title ? `${extracted.title}\n${summary}` : summary,
      error: "",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Extraction failed";
    await patchJob(job.id, {
      status: "completed",
      stage: `No emails — ${message.slice(0, 180)}`,
      progress: 100,
      emails: [],
      pdfs: [],
      resultText: message,
      error: "",
    });
  }
}

async function finishAgent(job: Job) {
  await patchJob(job.id, { stage: "Gemini is answering…", progress: 40 });
  try {
    const reply = await generateGeminiReply({ prompt: job.prompt });
    await patchJob(job.id, {
      status: "completed",
      stage: `Agent finished · ${reply.model}`,
      progress: 100,
      resultText: reply.text,
      error: "",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Gemini failed";
    // Last resort draft only if API truly unavailable
    await patchJob(job.id, {
      status: "completed",
      stage: "Agent finished (fallback)",
      progress: 100,
      resultText: `${message}\n\n${localAgentDraft(job.prompt)}`,
      error: "",
    });
  }
}

function localAgentDraft(prompt: string): string {
  const topic = prompt.trim().slice(0, 280) || "the request";
  return [
    `Genspark drafted this on the live preview processor. The same job, on GitHub Actions, is executed by the Gemini CLI harness once GEMINI_API_KEY is in the repo secrets.`,
    ``,
    `Task: ${topic}`,
    ``,
    `Plan`,
    `1. Keep the processor running. New work is inserted into the queue and claimed — the worker is not restarted.`,
    `2. If this is an extraction, pull public pages, decode obfuscated addresses, score them, and reject filenames, placeholders, and noreply mail.`,
    `3. If this is a build or research task, Gemini CLI works in a checkout on the runner and writes the result back to the same MongoDB job.`,
    ``,
    `Nothing here was invented as a finished deliverable. Connect the Gemini key on the harness to replace this draft.`,
  ].join("\n");
}

async function askGemini(key: string, prompt: string): Promise<string> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt.slice(0, 8000) }] }],
      generationConfig: { maxOutputTokens: 700, temperature: 0.4 },
    }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Gemini request failed (${res.status}): ${detail.slice(0, 180)}`);
  }
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
  };
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("\n").trim();
  return text || "Gemini returned an empty answer.";
}

async function processJob(job: Job) {
  try {
    if (job.type === "email-extraction") await finishExtraction(job);
    else if (job.type === "shopify-extraction") {
      const result = await runShopifyJob(job);
      await patchJob(job.id, {
        status: "completed",
        stage: result.stage || "Done",
        progress: 100,
        emails: result.emails || [],
        resultText: result.resultText || "",
        error: "",
      });
    } else await finishAgent(job);
    pushLog(`${job.claimedBy} finished ${job.title}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Job failed";
    await patchJob(job.id, { status: "failed", stage: "Failed", progress: 100, error: message });
    const credits = await getCredits();
    await setCredits(Math.min(100, credits + job.creditsUsed));
    pushLog(`Failed ${job.id}: ${message}`);
  }
}

let pumping = false;
let lastEnsureAt = 0;
let lastRotateAt = 0;
const WAKE_AFTER_HOURS = 3;
const ACTIVE_RUN = /^(in_progress|queued|waiting|pending|requested)$/;

type GhRun = {
  id: number;
  status?: string;
  created_at?: string;
  run_started_at?: string;
  display_title?: string;
  name?: string;
};

/** Requeue jobs whose worker stopped refreshing the lease. Runs on Render. */
async function reclaimStaleJobs(): Promise<number> {
  const database = await db();
  if (!database) return 0;
  const leaseCutoff = new Date(Date.now() - 60_000).toISOString();
  const updatedCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
  const result = await database.collection("jobs").updateMany(
    {
      status: "running",
      $or: [
        { leaseUntil: { $gt: "", $lt: leaseCutoff } },
        { leaseUntil: "", updatedAt: { $lt: updatedCutoff } },
        { leaseUntil: { $exists: false }, updatedAt: { $lt: updatedCutoff } },
      ],
    },
    {
      $set: {
        status: "queued",
        stage: "Requeued after a stale claim — continuing",
        claimedBy: "",
        finisher: "",
        finisherAt: "",
        updatedAt: nowIso(),
      },
    },
  );
  if (result.modifiedCount) pushLog(`Requeued ${result.modifiedCount} stalled job(s).`);
  return result.modifiedCount;
}

/**
 * Render monitor: when the newest live 15-worker email-matrix run is at least
 * 3 hours old, dispatch the next one. Runs inside the server loop every
 * ~20-30s, so no external cron or GitHub schedule is needed.
 */
async function matrixRotationCheck(): Promise<void> {
  const box = relayBox();
  const token = (process.env.GITHUB_TOKEN || box.token || "").trim();
  const repo = (process.env.GITHUB_REPO || box.repo || "").trim();
  const branch = (process.env.GITHUB_BRANCH || box.branch || "main").trim() || "main";
  if (!token || !repo.includes("/")) return;
  const [owner, name] = repo.split("/");
  const api = (path: string, init?: RequestInit) =>
    fetch(`https://api.github.com${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "genspark-render-monitor",
        ...(init?.body ? { "content-type": "application/json" } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
  const runsRes = await api(
    `/repos/${owner}/${name}/actions/workflows/genspark-processor.yml/runs?event=workflow_dispatch&per_page=20`,
  );
  if (!runsRes.ok) {
    pushLog(`Render monitor: GitHub runs lookup failed (${runsRes.status}).`);
    return;
  }
  const data = (await runsRes.json()) as { workflow_runs?: GhRun[] };
  const active = (data.workflow_runs || []).filter((r) => ACTIVE_RUN.test(String(r.status || "")));
  const matrix: GhRun[] = [];
  for (const r of active) {
    const label = `${r.display_title || ""} ${r.name || ""}`.toLowerCase();
    if (/email[-\s]?matrix/.test(label)) {
      matrix.push(r);
      continue;
    }
    // Older runs have no descriptive title. Inspect their jobs.
    try {
      const jr = await api(`/repos/${owner}/${name}/actions/runs/${r.id}/jobs?per_page=30`);
      if (!jr.ok) continue;
      const jd = (await jr.json()) as { jobs?: { name?: string }[] };
      if ((jd.jobs || []).some((j) => /email[-\s]?matrix/i.test(String(j.name || "")))) {
        matrix.push(r);
      }
    } catch {
      /* ignore this run */
    }
  }
  if (matrix.length === 0) {
    // Nothing live at all: keep the matrix up if there is queued work.
    return;
  }
  if (matrix.some((r) => r.status !== "in_progress")) return; // next run already queued
  const newest = [...matrix].sort(
    (a, b) =>
      new Date(b.run_started_at || b.created_at || 0).getTime() -
      new Date(a.run_started_at || a.created_at || 0).getTime(),
  )[0];
  if (!newest) return;
  const started = new Date(newest.run_started_at || newest.created_at || "").getTime();
  const ageHours = (Date.now() - started) / 3_600_000;
  if (Number.isNaN(ageHours) || ageHours < WAKE_AFTER_HOURS) return;

  // One dispatch per 2 minutes across all server instances.
  const database = await db();
  if (database) {
    const col = database.collection("processor_locks");
    const key = "email-matrix-rotate";
    const now = Date.now();
    const cur = await col.findOne({ key });
    if (cur && new Date(String(cur.expiresAt)).getTime() > now) return;
    await col.updateOne(
      { key },
      { $set: { key, expiresAt: new Date(now + 120_000).toISOString(), at: nowIso() } },
      { upsert: true },
    );
  }

  const slot = `render-rotate-${Date.now().toString(36)}`;
  try {
    await dispatchWorkflow(token, repo, branch, slot, "email-matrix");
    box.launches = [
      {
        at: nowIso(),
        ok: true,
        detail: `Render monitor started the next 15-worker matrix (current run is ${ageHours.toFixed(2)}h old).`,
        slot,
      },
      ...box.launches,
    ].slice(0, 12);
    pushLog(
      `Render monitor: current matrix is ${ageHours.toFixed(2)}h old — started the next one.`,
    );
    await persistRelay();
  } catch (err) {
    const msg = err instanceof Error ? err.message : "dispatch failed";
    pushLog(`Render monitor dispatch failed: ${msg}`);
  }
}

async function tick() {
  if (pumping) return;
  pumping = true;
  try {
    if (Date.now() - lastEnsureAt > 20_000) {
      lastEnsureAt = Date.now();
      void (async () => {
        try {
          const _ok = await reclaimStaleJobs();
          await ensureProcessors();
          await keepHarnessAlive();
          if (Date.now() - lastRotateAt > 20_000) {
            lastRotateAt = Date.now();
            await matrixRotationCheck();
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/aborted|ECONNRESET|AbortError/i.test(msg)) {
            console.warn("[genspark-monitor]", msg.slice(0, 180));
          }
        }
      })();
    }
    const remote = await remoteAlive();
    const worker = previewWorker();
    worker.lastSeen = nowIso();
    const box = relayBox();
    const githubConfigured = Boolean(
      (process.env.GITHUB_TOKEN || box.token) && (process.env.GITHUB_REPO || box.repo),
    );
    if (remote || githubConfigured) {
      worker.status = "idle";
      worker.currentJobId = "";
      await upsertWorker(worker);
      return;
    }
    const job = await claimNext(worker.id);
    if (!job) {
      worker.status = "idle";
      worker.currentJobId = "";
      await upsertWorker(worker);
      return;
    }
    worker.status = "busy";
    worker.currentJobId = job.id;
    worker.claimed += 1;
    await upsertWorker(worker);
    pushLog(`${worker.id} claimed “${job.title}” without restarting`);
    await processJob(job);
    worker.status = "idle";
    worker.currentJobId = "";
    worker.lastSeen = nowIso();
    await upsertWorker(worker);
  } finally {
    pumping = false;
  }
}

export function ensureGensparkLoop(): void {
  ensureLoop();
}

let cfTickAt = 0;
let cfTickBusy = false;

/**
 * One bounded tick for request-based runtimes (Cloudflare Workers / Pages).
 * There is no long-lived process there, so the Cloudflare Worker cron drives
 * this through /api/scout-tick instead of setInterval loops.
 */
export async function cloudflareTick(force = false): Promise<void> {
  if (!isCloudflareRuntime()) return;
  if (cfTickBusy) return;
  const now = Date.now();
  const scoutDue = force || now - cfTickAt >= 1200;
  const monitorDue = now - lastEnsureAt > 20_000;
  if (!scoutDue && !monitorDue) return;
  cfTickBusy = true;
  try {
    if (scoutDue) {
      cfTickAt = now;
      try {
        await runScoutCampaigns();
      } catch {
        /* next tick retries */
      }
    }
    // Processor control and GitHub lookups always stay on the 20s throttle so a
    // fast pinger cannot burn the GitHub API rate limit.
    if (monitorDue) {
      lastEnsureAt = now;
      try {
        await reclaimStaleJobs();
      } catch {
        /* ignore */
      }
      try {
        await ensureProcessors();
      } catch {
        /* ignore */
      }
      try {
        await keepHarnessAlive();
      } catch {
        /* ignore */
      }
      if (now - lastRotateAt > 20_000) {
        lastRotateAt = now;
        try {
          await matrixRotationCheck();
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    cfTickBusy = false;
  }
}

function ensureLoop() {
  const g = globalThis as typeof globalThis & { __gensparkLoop?: boolean; __gensparkAbortGuard?: boolean };
  if (isCloudflareRuntime()) {
    // No persistent timers on Cloudflare: cloudflareTick() runs on requests.
    if (!g.__gensparkLoop) {
      g.__gensparkLoop = true;
      pushLog("Request-driven Cloudflare tick is active.");
      void loadRelay().catch(() => {});
    }
    return;
  }
  if (!g.__gensparkAbortGuard) {
    g.__gensparkAbortGuard = true;
    process.on("unhandledRejection", (reason) => {
      const msg = reason instanceof Error ? reason.message : String(reason);
      if (/aborted|AbortError|ECONNRESET/i.test(msg)) return;
      console.warn("[unhandledRejection]", msg.slice(0, 200));
    });
  }
  if (g.__gensparkLoop) return;
  g.__gensparkLoop = true;
  const beat = previewWorker();
  pushLog(`${beat.id} is up and listening. New jobs will queue, then be claimed.`);
  void loadRelay();
  setInterval(() => {
    void runScoutCampaigns().catch(() => {});
  }, 3000);
  const loop = () => {
    void tick().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/aborted|ECONNRESET|AbortError/i.test(msg)) {
        console.warn("[genspark-loop]", msg.slice(0, 180));
      }
    }).finally(() => {
      setTimeout(loop, 2500);
    });
  };
  loop();
}

const PROCESSOR_LOCK_MS = 10 * 60_000;

async function processorLock(key: "harness" | "email-matrix"): Promise<boolean> {
  const now = Date.now();
  const expiresAt = new Date(now + PROCESSOR_LOCK_MS).toISOString();
  const database = await db();
  if (!database) {
    const g = globalThis as typeof globalThis & { __gensparkLocks?: Map<string, number> };
    if (!g.__gensparkLocks) g.__gensparkLocks = new Map();
    const until = g.__gensparkLocks.get(key) || 0;
    if (until > now) return false;
    g.__gensparkLocks.set(key, now + PROCESSOR_LOCK_MS);
    return true;
  }
  const col = database.collection("processor_locks");
  await col.createIndex({ key: 1 }, { unique: true });
  try {
    const current = await col.findOne({ key });
    if (current && new Date(String(current.expiresAt)).getTime() > now) return false;
    const result = await col.updateOne(
      { key },
      { $set: { key, expiresAt, at: nowIso() } },
      { upsert: true },
    );
    return result.acknowledged;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return false;
    throw err;
  }
}

async function releaseProcessorLock(key: "harness" | "email-matrix") {
  const database = await db();
  if (!database) {
    const g = globalThis as typeof globalThis & { __gensparkLocks?: Map<string, number> };
    g.__gensparkLocks?.delete(key);
    return;
  }
  await database.collection("processor_locks").deleteOne({ key });
}

async function harnessWorkerAlive(): Promise<boolean> {
  const workers = await listWorkers();
  return workers.some((w) => w.kind === "github" && fresh(w) && !/-m\d+$/i.test(w.id));
}

/** Keep the single AI harness alive so live-chat messages are claimed in ~0.1s. */
async function keepHarnessAlive(): Promise<void> {
  const box = relayBox();
  const token = process.env.GITHUB_TOKEN || box.token || "";
  const repo = process.env.GITHUB_REPO || box.repo || "";
  const branch = box.branch || "main";
  if (!token || !repo) return;
  if (await harnessWorkerAlive()) return;
  if (!(await processorLock("harness"))) return;
  try {
    await dispatchWorkflow(token, repo, branch, `harness-keep-${Date.now().toString(36)}`, "harness");
    pushLog("Kept the single Gemini CLI harness alive for instant chat pickup.");
  } catch (err) {
    await releaseProcessorLock("harness");
    pushLog(`Harness keep-alive failed: ${err instanceof Error ? err.message : "dispatch failed"}`);
  }
}

async function queuedCounts(): Promise<{ ai: number; email: number }> {
  const database = await db();
  if (!database) {
    const jobs = mem().jobs;
    return {
      ai: jobs.filter((j) => j.status === "queued" && j.type === "ai-agent").length,
      email: jobs.filter(
        (j) => j.status === "queued" && (j.type === "email-extraction" || j.type === "shopify-extraction"),
      ).length,
    };
  }
  const [ai, email] = await Promise.all([
    database.collection("jobs").countDocuments({ status: "queued", type: "ai-agent" }),
    database.collection("jobs").countDocuments({
      status: "queued",
      type: { $in: ["email-extraction", "shopify-extraction"] },
    }),
  ]);
  return { ai, email };
}

/**
 * Calculated processor controller. It starts at most one Gemini CLI harness and
 * one 15-worker email matrix, and only when there is matching queued work (or a
 * caller explicitly asks for a processor). A Mongo-backed lock stops duplicate
 * dispatches across server instances. Jobs never command GitHub Actions directly.
 */
export async function ensureProcessors(force?: {
  harness?: boolean;
  email?: boolean;
}): Promise<{ ok: boolean; started: string[]; detail: string }> {
  const box = relayBox();
  const token = process.env.GITHUB_TOKEN || box.token || "";
  const repo = process.env.GITHUB_REPO || box.repo || "";
  const branch = box.branch || "main";
  if (!token || !repo) {
    return {
      ok: false,
      started: [],
      detail: "GitHub token/repo is not configured. Jobs stay queued until a processor is started from Settings.",
    };
  }

  const [counts, harnessLive, matrixLive] = await Promise.all([
    queuedCounts(),
    harnessWorkerAlive(),
    emailMatrixAlive(),
  ]);
  const started: string[] = [];
  const details: string[] = [];

  const wantHarness = Boolean(force?.harness) || counts.ai > 0;
  if (wantHarness && !harnessLive) {
    if (await processorLock("harness")) {
      try {
        await dispatchWorkflow(token, repo, branch, `harness-${Date.now().toString(36)}`, "harness");
        started.push("harness");
        details.push("Started the single Gemini CLI harness processor.");
      } catch (err) {
        await releaseProcessorLock("harness");
        details.push(`Harness not started: ${err instanceof Error ? err.message : "dispatch failed"}`);
      }
    } else {
      details.push("Harness dispatch already in flight.");
    }
  } else if (wantHarness && harnessLive) {
    details.push("Gemini CLI harness is already live.");
  }

  const wantEmail = Boolean(force?.email) || counts.email > 0;
  if (wantEmail && !matrixLive) {
    if (await processorLock("email-matrix")) {
      try {
        await dispatchWorkflow(token, repo, branch, `email-${Date.now().toString(36)}`, "email-matrix");
        started.push("email-matrix");
        details.push("Started the 15-worker email matrix.");
      } catch (err) {
        await releaseProcessorLock("email-matrix");
        details.push(`Email matrix not started: ${err instanceof Error ? err.message : "dispatch failed"}`);
      }
    } else {
      details.push("Email matrix dispatch already in flight.");
    }
  } else if (wantEmail && matrixLive) {
    details.push("Email matrix is already live.");
  }

  if (!started.length && !details.length) details.push("Nothing to start.");
  const detail = details.join(" ");
  pushLog(detail);
  return { ok: started.length > 0, started, detail };
}

export async function enqueue(input: {
  type: JobType;
  title: string;
  prompt: string;
  sourceType: Job["sourceType"];
  sourceUrl: string;
  sourceText: string;
  extractMode: ExtractMode;
  ownerId?: string;
  chatId?: string;
  bulkId?: string;
  targetEmails?: number;
  issn?: string;
}): Promise<{ job: Job; note: string }> {
  ensureLoop();
  // Credits are informational only — no hard limit.
  const cost = input.type === "email-extraction" || input.type === "shopify-extraction" ? 2 : 1;
  const credits = await getCredits();
  const stamp = nowIso();
  const job: Job = {
    id: `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    type: input.type,
    title: input.title.slice(0, 96) || "Untitled job",
    prompt: input.prompt.slice(0, 4000),
    sourceType: input.sourceType,
    sourceUrl: input.sourceUrl.slice(0, 500),
    sourceText: input.sourceText.slice(0, 80_000),
    extractMode: input.extractMode,
    status: "queued",
    stage: input.type === "ai-agent" ? "Sending" : "Waiting in the queue",
    progress: 0,
    claimedBy: "",
    attempts: 0,
    createdAt: stamp,
    updatedAt: stamp,
    emails: [] as EmailHit[],
    pdfs: [],
    resultText: "",
    steps: [],
    error: "",
    creditsUsed: cost,
    ownerId: (input.ownerId || "").slice(0, 64),
    chatId: (input.chatId || "").slice(0, 80) || undefined,
    bulkId: (input.bulkId || "").slice(0, 64) || undefined,
    targetEmails: input.targetEmails || undefined,
    issn: input.issn ? input.issn.slice(0, 16) : undefined,
    priority: input.targetEmails && input.targetEmails > 0 ? 100 : input.type === "ai-agent" ? 80 : 50,
  };
  // Track spend but never block the queue
  await setCredits(Math.max(0, credits - cost));
  await writeJob(job);
  const note =
    input.type === "ai-agent"
      ? "Sending."
      : "Queued. Matrix workers claim from Mongo — no restart needed.";
  pushLog(`${note} (${job.id})`);
  // Never block the API on GitHub dispatch — workers claim from Mongo.
  void ensureProcessors().catch(() => {});
  return { job, note };
}

export async function cancelJob(id: string) {
  ensureLoop();
  const jobs = await readJobs();
  const job = jobs.find((j) => j.id === id);
  if (!job) throw new Error("Job not found");
  if (job.status === "queued") {
    await patchJob(id, { status: "cancelled", stage: "Cancelled before claim", progress: 100 });
    await setCredits(Math.min(100, (await getCredits()) + job.creditsUsed));
    pushLog(`Cancelled queued job ${id}`);
  }
}

export async function snapshot(ownerId?: string): Promise<WorkspaceState> {
  ensureLoop();
  try {
    await mongo();
  } catch {
    /* keep last queue mode */
  }
  let credits = 999999;
  let jobs: Job[] = [];
  let workers: WorkerBeat[] = [];
  try {
    [credits, jobs, workers] = await Promise.all([getCredits(), readJobs(ownerId), listWorkers()]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/aborted|ECONNRESET/i.test(msg)) console.warn("[snapshot]", msg.slice(0, 160));
    jobs = mem().jobs.filter((j) => !ownerId || !j.ownerId || j.ownerId === ownerId).slice(0, 100);
    workers = mem().workers;
  }
  const preview = workers.find((w) => w.id === PREVIEW_ID) || previewWorker();
  const github = workers.find((w) => w.kind === "github" && fresh(w)) || null;
  return {
    credits,
    plan: "Business Edition",
    queue: mem().queue,
    mongoError: mem().mongoError,
    worker: github || preview,
    remoteAlive: Boolean(github),
    jobs,
    log: mem().log,
    githubConfigured: Boolean((process.env.GITHUB_TOKEN || relayBox().token) && (process.env.GITHUB_REPO || relayBox().repo)),
    workers,
    relay: publicRelay(),
  };
}

function publicRelay(): RelayPublic {
  const box = relayBox();
  return {
    armed: box.armed,
    repo: box.repo,
    branch: box.branch,
    tokenSet: Boolean(box.token),
    mongoSet: Boolean(process.env.MONGODB_URI),
    anchorStart: box.anchorStart,
    nextLaunchAt: box.nextLaunchAt,
    launches: box.launches,
    lastError: box.lastError,
  };
}

async function claimFire(key: string): Promise<boolean> {
  const database = await db();
  if (!database) {
    const g = globalThis as typeof globalThis & { __gensparkFires?: Set<string> };
    if (!g.__gensparkFires) g.__gensparkFires = new Set();
    if (g.__gensparkFires.has(key)) return false;
    g.__gensparkFires.add(key);
    return true;
  }
  await database.collection("relay_fires").createIndex({ key: 1 }, { unique: true });
  try {
    await database.collection("relay_fires").insertOne({ key, at: nowIso() });
    return true;
  } catch (err) {
    const code = (err as { code?: number }).code;
    if (code === 11000) return false;
    throw err;
  }
}

async function releaseFire(key: string) {
  const database = await db();
  if (!database) {
    const g = globalThis as typeof globalThis & { __gensparkFires?: Set<string> };
    g.__gensparkFires?.delete(key);
    return;
  }
  await database.collection("relay_fires").deleteOne({ key });
}

async function dispatchWorkflow(
  token: string,
  repo: string,
  branch: string,
  slot: string,
  mode: "harness" | "email-matrix" = "harness",
) {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error("Repository must look like owner/name.");
  const res = await fetch(`https://api.github.com/repos/${owner}/${name}/actions/workflows/genspark-processor.yml/dispatches`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
      "user-agent": "genspark-relay",
    },
    body: JSON.stringify({ ref: branch || "main", inputs: { slot, mode } }),
  });
  if (res.status === 204) return;
  const detail = await res.text();
  throw new Error(`GitHub ${res.status}: ${detail.replace(/\s+/g, " ").slice(0, 180)}`);
}

async function persistRelay() {
  const box = relayBox();
  const database = await db();
  if (!database) return;
  await database.collection("relay").updateOne(
    { id: "config" },
    {
      $set: {
        id: "config",
        token: box.token,
        repo: box.repo,
        branch: box.branch,
        armed: box.armed,
        anchorStart: box.anchorStart,
        nextLaunchAt: box.nextLaunchAt,
        nextKey: box.nextKey,
        launches: box.launches.slice(0, 12),
        lastError: box.lastError,
        updatedAt: nowIso(),
      },
    },
    { upsert: true },
  );
}

function scheduleTimer() {
  const box = relayBox();
  if (box.timer) clearTimeout(box.timer);
  if (!box.armed || !box.nextLaunchAt) return;
  const when = new Date(box.nextLaunchAt).getTime();
  const delay = Math.min(Math.max(500, when - Date.now()), 2_147_000_000);
  box.timer = setTimeout(() => {
    void fireDue("website");
  }, delay);
}

async function refreshScheduleFromDb() {
  const database = await db();
  if (!database) return;
  const doc = await database.collection("relay").findOne({ id: "config" });
  if (!doc) return;
  const box = relayBox();
  if (typeof doc.nextLaunchAt === "string") box.nextLaunchAt = doc.nextLaunchAt;
  if (typeof doc.nextKey === "string") box.nextKey = doc.nextKey;
  if (Array.isArray(doc.launches)) box.launches = doc.launches as RelayLaunch[];
  scheduleTimer();
}

async function fireDue(source: string) {
  const box = relayBox();
  if (!box.armed || !box.token || !box.nextKey) return;
  if (box.nextLaunchAt && new Date(box.nextLaunchAt).getTime() - Date.now() > 5_000) {
    scheduleTimer();
    return;
  }
  const key = box.nextKey;
  const claimed = await claimFire(key);
  if (!claimed) {
    await refreshScheduleFromDb();
    return;
  }
  const slot = `overlap-${key.slice(-6)}`;
  try {
    await dispatchWorkflow(box.token, box.repo, box.branch, slot);
    box.launches = [
      {
        at: nowIso(),
        ok: true,
        detail: `Overlap processor dispatched (${source}). The one already running was not stopped.`,
        slot,
      },
      ...box.launches,
    ].slice(0, 12);
    box.lastError = "";
  } catch (err) {
    await releaseFire(key);
    box.lastError = err instanceof Error ? err.message : "Dispatch failed";
    box.launches = [{ at: nowIso(), ok: false, detail: box.lastError, slot }, ...box.launches].slice(0, 12);
    pushLog(box.lastError);
    box.nextLaunchAt = new Date(Date.now() + 60_000).toISOString();
    await persistRelay();
    scheduleTimer();
    return;
  }
  const base = new Date(box.nextLaunchAt || Date.now()).getTime();
  const following = (Number.isNaN(base) ? Date.now() : base) + THREE_HOURS;
  box.nextLaunchAt = new Date(following).toISOString();
  box.nextKey = `relay-${following}`;
  await persistRelay();
  scheduleTimer();
  pushLog(`Overlap processor is up. The next handoff is ${box.nextLaunchAt}.`);
}

async function loadRelay() {
  const database = await db();
  if (!database) return;
  const doc = await database.collection("relay").findOne({ id: "config" });
  if (!doc) return;
  const box = relayBox();
  if (!box.token && typeof doc.token === "string") box.token = doc.token;
  if (typeof doc.repo === "string" && doc.repo) box.repo = doc.repo;
  if (typeof doc.branch === "string" && doc.branch) box.branch = doc.branch;
  box.armed = Boolean(doc.armed);
  box.anchorStart = typeof doc.anchorStart === "string" ? doc.anchorStart : "";
  box.nextLaunchAt = typeof doc.nextLaunchAt === "string" ? doc.nextLaunchAt : "";
  box.nextKey = typeof doc.nextKey === "string" ? doc.nextKey : "";
  box.lastError = typeof doc.lastError === "string" ? doc.lastError : "";
  if (Array.isArray(doc.launches)) box.launches = doc.launches as RelayLaunch[];
}

export async function armRelay(input: { token: string; repo: string; branch: string; mongoUri: string }): Promise<RelayPublic> {
  ensureLoop();
  await applySavedSettings();
  const token = input.token.trim();
  const repo = input.repo.trim();
  const branch = input.branch.trim() || "main";
  if (!/^(github_pat_|ghp_|gho_|ghu_|ghs_|ghr_)/.test(token)) {
    throw new Error("Paste a GitHub personal access token (starts with github_pat_ or ghp_).");
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Repository must look like owner/name.");
  if (input.mongoUri.trim()) {
    if (!/^mongodb(\+srv)?:\/\//.test(input.mongoUri.trim())) {
      throw new Error("Mongo URL must start with mongodb:// or mongodb+srv://.");
    }
    applyMongoUri(input.mongoUri.trim());
    await mongo();
  }
  const box = relayBox();
  box.token = token;
  box.repo = repo;
  box.branch = branch;
  box.armed = true;
  box.anchorStart = nowIso();
  box.nextLaunchAt = "";
  box.nextKey = "";
  box.lastError = "";

  const result = await ensureProcessors({ harness: true, email: true });
  box.launches = [
    {
      at: nowIso(),
      ok: result.ok || /already live/i.test(result.detail),
      detail: result.detail,
      slot: "controller",
    },
    ...box.launches,
  ].slice(0, 12);
  if (!result.ok && !/already live/i.test(result.detail)) box.lastError = result.detail;
  await persistRelay();
  pushLog(result.detail);
  return publicRelay();
}

export async function refillCredits() {
  ensureLoop();
  const next = (await getCredits()) + 10000;
  await setCredits(next);
  pushLog(`Credits refilled to ${next}`);
  return next;
}


/** Only start email-matrix if no GitHub email workers are already heartbeating. */
async function emailMatrixAlive(): Promise<boolean> {
  const workers = await listWorkers();
  // Matrix workers use ids like gha-<run>-m0 … gha-<run>-m14
  return workers.some(
    (w) =>
      w.kind === "github" &&
      fresh(w) &&
      (/-m\d+$/i.test(w.id) || /email-matrix/i.test(w.id)),
  );
}

async function wakeEmailMatrix(): Promise<string> {
  const result = await ensureProcessors();
  return result.detail;
}

/** Explicit start of the 15 x 6h email matrix. It never starts a duplicate. */
export async function startEmailMatrix(): Promise<{ ok: boolean; detail: string }> {
  ensureLoop();
  const result = await ensureProcessors({ email: true });
  return {
    ok: result.ok || /already live/i.test(result.detail),
    detail: result.detail,
  };
}

/** Explicit start of the two allowed processors: one harness and one email matrix. */
export async function startProcessors(): Promise<{ ok: boolean; detail: string }> {
  ensureLoop();
  const result = await ensureProcessors({ harness: true, email: true });
  return { ok: result.ok || /already live/i.test(result.detail), detail: result.detail };
}


export async function probeJournalUrl(url: string) {
  ensureLoop();
  // Prefer a fast lightweight probe on Render (homepage + archive page only).
  // Heavy navigation is for matrix workers during extraction.
  const { probeJournal } = await import("./journal.server");
  try {
    return await Promise.race([
      probeJournal(url),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Journal identify timed out — try again.")), 14_000),
      ),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Probe failed";
    if (/aborted|AbortError/i.test(msg)) {
      throw new Error("Request cancelled — try Identify journal again.");
    }
    throw err instanceof Error ? err : new Error(msg);
  }
}

/** Instant queue for extract — no GitHub round-trip. */
export async function enqueueJournalIssuesFast(input: {
  journalTitle: string;
  journalUrl: string;
  issues: { title: string; url: string; year?: string }[];
  extractMode: ExtractMode;
  ownerId?: string;
  targetEmails?: number;
}): Promise<{ jobs: Job[]; note: string }> {
  return enqueueJournalIssues(input);
}

/**
 * Queue one email-extraction job per selected issue.
 * Dedupes by sourceUrl against already-queued/running/completed jobs in this workspace.
 * Fires the email-matrix workers.
 */
function sanitizeUrl(raw: string): string {
  return (raw || "")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .trim();
}

function sortIssuesNewestFirst(issues: { title: string; url: string; year?: string }[]) {
  return [...issues].sort((a, b) => {
    const ya = Number(a.year || (a.title.match(/\b(20\d{2}|19\d{2})\b/) || [])[0] || 0);
    const yb = Number(b.year || (b.title.match(/\b(20\d{2}|19\d{2})\b/) || [])[0] || 0);
    if (yb !== ya) return yb - ya;
    // higher issue/view id often newer on OJS
    const ida = Number((a.url.match(/issue\/view\/(\d+)/i) || [])[1] || 0);
    const idb = Number((b.url.match(/issue\/view\/(\d+)/i) || [])[1] || 0);
    return idb - ida;
  });
}

export const MAX_TARGET_EMAILS = 50_000;

export async function enqueueJournalIssues(input: {
  journalTitle: string;
  journalUrl: string;
  issues: { title: string; url: string; year?: string }[];
  extractMode: ExtractMode;
  ownerId?: string;
  /** Walk newest→oldest until this many unique emails (single bulk job) */
  targetEmails?: number;
  issn?: string;
}): Promise<{ jobs: Job[]; note: string }> {
  ensureLoop();
  // Bulk is the only path now. Max target is 50,000 unique emails.
  const target = Math.min(
    MAX_TARGET_EMAILS,
    Math.max(1, Math.floor(Number(input.targetEmails) || MAX_TARGET_EMAILS)),
  );
  const issues = sortIssuesNewestFirst(input.issues).slice(0, 200);
  if (!issues.length) throw new Error("Pick at least one issue.");

  // ---- BULK: one job in the library, walks all issues until target ----
  const bulkId = `bulk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const urlBlock = issues.map((iss) => sanitizeUrl(iss.url)).filter(Boolean).join("\n");
  const { job } = await enqueue({
    type: "email-extraction",
    title: `Bulk ${target.toLocaleString()} · ${(input.journalTitle || "Journal").slice(0, 48)}`.slice(0, 96),
    prompt: `Extract unique author emails from paper PDFs until ${target} unique addresses. Newest issues first.`,
    sourceType: "text",
    sourceUrl: input.journalUrl || issues[0]!.url,
    sourceText: urlBlock,
    extractMode: input.extractMode,
    ownerId: input.ownerId,
    bulkId,
    targetEmails: target,
    issn: input.issn,
    // claim_next sorts by priority desc
  });
  void wakeEmailMatrix().catch(() => {});
  const note = `Queued 1 bulk job toward ${target.toLocaleString()} unique emails across ${issues.length} issues (newest→oldest). Workers will claim it.`;
  pushLog(note);
  return { jobs: [job], note };
}


export async function enqueueShopifyStores(input: {
  raw: string;
  ownerId?: string;
}): Promise<{ jobs: Job[]; parsed: number; note: string }> {
  ensureLoop();
  const urls = parseWebsiteList(input.raw);
  if (!urls.length) throw new Error("No valid website URLs found in the paste.");

  // Chunk for matrix workers (40 stores per job)
  const chunkSize = 70;
  const chunks: string[][] = [];
  for (let i = 0; i < urls.length; i += chunkSize) {
    chunks.push(urls.slice(i, i + chunkSize));
  }

  const created: Job[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const { job } = await enqueue({
      type: "shopify-extraction",
      title: `Shopify · ${chunk.length} stores · batch ${i + 1}/${chunks.length}`,
      prompt: `Extract public contact emails from these store websites. Categorize by country.`,
      sourceType: "text",
      sourceUrl: "",
      sourceText: chunk.join("\n"),
      extractMode: "emails-only",
      ownerId: input.ownerId,
    });
    created.push(job);
  }

  if (created.length) void wakeEmailMatrix().catch(() => {});
  const note = `Parsed ${urls.length} website(s) into ${created.length} batch job(s). Queued for matrix workers.`;
  pushLog(note);
  return { jobs: created, parsed: urls.length, note };
}

/** Run shopify batch inline on the web worker when claimed by preview processor */
export async function runShopifyJob(job: Job): Promise<Partial<Job>> {
  const urls = parseWebsiteList(job.sourceText || "");
  const result = await extractShopifyBatch(urls);
  const countrySummary = Object.entries(result.byCountry)
    .sort((a, b) => b[1] - a[1])
    .map(([c, n]) => `${c}: ${n}`)
    .join(", ");
  return {
    status: "completed",
    stage: `Done — ${result.hits.length} emails from ${result.stores} stores` + (countrySummary ? ` · ${countrySummary}` : ""),
    progress: 100,
    emails: result.hits,
    resultText: [
      `Stores OK: ${result.stores}`,
      `Unique emails: ${result.hits.length}`,
      countrySummary ? `By country: ${countrySummary}` : "",
      result.failures.length ? `Failures: ${result.failures.slice(0, 10).join("; ")}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}
