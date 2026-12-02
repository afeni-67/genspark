import { MongoClient } from "mongodb";
import type { EmailHit, ExtractMode, Job, JobType, RelayLaunch, RelayPublic, WorkerBeat, WorkspaceState } from "./types";
import { extractSource } from "./extractor";
import { extractShopifyBatch, parseWebsiteList } from "./shopify.server";
import { generateGeminiReply } from "./gemini-api.server";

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

async function mongo(): Promise<MongoClient | null> {
  const uri = process.env.MONGODB_URI;
  if (!uri) return null;
  if (!clientPromise) {
    clientPromise = (async () => {
      try {
        const client = new MongoClient(uri, { serverSelectionTimeoutMS: 4000 });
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
    })();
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
  const rows = await database.collection<WorkerBeat>("workers").find({}).limit(20).toArray();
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

async function readJobs(ownerId?: string): Promise<Job[]> {
  const database = await db();
  if (!database) {
    let rows = [...mem().jobs];
    if (ownerId) rows = rows.filter((j) => !j.ownerId || j.ownerId === ownerId);
    return rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 300);
  }
  const filter = ownerId ? { ownerId } : {};
  const rows = await database
    .collection<Job & { _id?: unknown }>("jobs")
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(300)
    .toArray();
  return rows.map((row) => withoutMongoId(row));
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

async function tick() {
  if (pumping) return;
  pumping = true;
  try {
    const remote = await remoteAlive();
    const worker = previewWorker();
    worker.lastSeen = nowIso();
    if (remote) {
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

function ensureLoop() {
  const g = globalThis as typeof globalThis & { __gensparkLoop?: boolean };
  if (g.__gensparkLoop) return;
  g.__gensparkLoop = true;
  const beat = previewWorker();
  pushLog(`${beat.id} is up and listening. New jobs will queue, then be claimed.`);
  void loadRelay();
  const loop = () => {
    void tick().finally(() => {
      setTimeout(loop, 700);
    });
  };
  loop();
}

async function maybeWakeGithub(): Promise<string> {
  const box = relayBox();
  const token = process.env.GITHUB_TOKEN || box.token || "";
  const repo = process.env.GITHUB_REPO || box.repo || "";
  if (!token || !repo) return "GitHub Actions is not armed yet — the preview processor is claiming jobs. Paste a token in Settings to start the runner.";
  if (await remoteAlive()) return "A GitHub processor is already running, so this job was only queued.";
  if (box.armed && box.anchorStart && Date.now() - new Date(box.anchorStart).getTime() < THREE_HOURS) {
    return "The relay already started a processor. This job waits in the queue and will be claimed — the runner is not restarted.";
  }
  const [owner, name] = repo.split("/");
  if (!owner || !name) return "Repository must look like owner/name.";
  const res = await fetch(`https://api.github.com/repos/${owner}/${name}/actions/workflows/genspark-processor.yml/dispatches`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
      "user-agent": "genspark-relay",
    },
    body: JSON.stringify({ ref: box.branch || "main", inputs: { slot: "wake" } }),
  });
  if (res.status === 204) return "No live processor — woke genspark-processor.yml. It will claim the queue.";
  const detail = await res.text();
  return `Could not wake GitHub Actions (${res.status}). The preview processor will claim the job. ${detail.slice(0, 140)}`;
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
  bulkId?: string;
  targetEmails?: number;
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
    stage: "Waiting in the queue",
    progress: 0,
    claimedBy: "",
    attempts: 0,
    createdAt: stamp,
    updatedAt: stamp,
    emails: [] as EmailHit[],
    pdfs: [],
    resultText: "",
    error: "",
    creditsUsed: cost,
    ownerId: (input.ownerId || "").slice(0, 64),
    bulkId: (input.bulkId || "").slice(0, 64) || undefined,
    targetEmails: input.targetEmails || undefined,
  };
  // Track spend but never block the queue
  await setCredits(Math.max(0, credits - cost));
  await writeJob(job);
  const others = (await readJobs()).filter((item) => item.id !== job.id);
  const ahead = others.some(
    (item) => item.status === "running" || (item.status === "queued" && item.createdAt <= job.createdAt),
  );
  const note = ahead
    ? `Queued behind the live processor. It was not stopped.`
    : "Queued at the head. The processor will claim it without a restart.";
  pushLog(`${note} (${job.id})`);
  const wake = await maybeWakeGithub();
  pushLog(wake);
  return { job, note: `${note} ${wake}` };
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
  await mongo();
  const [credits, jobs, workers] = await Promise.all([getCredits(), readJobs(ownerId), listWorkers()]);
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
  mode: "single" | "email-matrix" = "single",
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
  if (box.armed) scheduleTimer();
}

export async function armRelay(input: { token: string; repo: string; branch: string; mongoUri: string }): Promise<RelayPublic> {
  ensureLoop();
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
  box.lastError = "";

  const workers = await listWorkers();
  const live = workers.filter((w) => w.kind === "github" && fresh(w));
  if (live.length >= 2) {
    box.launches = [
      {
        at: nowIso(),
        ok: true,
        detail: "Two processors are already live. Both stay up. New jobs only enter the queue.",
        slot: "hold",
      },
      ...box.launches,
    ].slice(0, 12);
    await persistRelay();
    return publicRelay();
  }
  if (live.length === 1) {
    const started = new Date(live[0].startedAt).getTime();
    const due = started + THREE_HOURS;
    box.anchorStart = live[0].startedAt;
    if (Date.now() >= due) {
      box.nextLaunchAt = new Date(Date.now() - 1000).toISOString();
      box.nextKey = `relay-late-${live[0].id}`;
      await persistRelay();
      await fireDue("already-3h");
      return publicRelay();
    }
    box.nextLaunchAt = new Date(due).toISOString();
    box.nextKey = `relay-${due}`;
    box.launches = [
      {
        at: nowIso(),
        ok: true,
        detail: "First processor is already running. The overlap one is scheduled 3 hours after it started and will not stop it.",
        slot: "schedule",
      },
      ...box.launches,
    ].slice(0, 12);
    await persistRelay();
    scheduleTimer();
    pushLog("Relay armed against the processor that is already running.");
    return publicRelay();
  }

  const slot = `primary-${Date.now().toString(36)}`;
  try {
    await dispatchWorkflow(token, repo, branch, slot);
  } catch (err) {
    box.armed = false;
    box.lastError = err instanceof Error ? err.message : "Could not start the processor";
    throw new Error(box.lastError);
  }
  const now = Date.now();
  box.anchorStart = new Date(now).toISOString();
  box.nextLaunchAt = new Date(now + THREE_HOURS).toISOString();
  box.nextKey = `relay-${now + THREE_HOURS}`;
  box.launches = [
    {
      at: box.anchorStart,
      ok: true,
      detail: "Processor started. A second one is scheduled 3 hours in and will not stop this one.",
      slot,
    },
    ...box.launches,
  ].slice(0, 12);
  await persistRelay();
  scheduleTimer();
  pushLog("Relay armed. First processor dispatched; overlap in 3 hours.");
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
  // Jobs are only inserted into MongoDB. Long-running matrix workers (15 x 6h)
  // claim them. We do NOT dispatch a new matrix on every queue.
  if (await emailMatrixAlive()) {
    return "Queued only — live email-matrix workers will claim this job (no new matrix).";
  }
  if (await remoteAlive()) {
    return "Queued only — a GitHub processor is live and will claim this job (no new matrix).";
  }
  return "Queued in MongoDB. Start the 15-worker matrix once from Settings (or Actions) if no workers are running.";
}

/** Explicit one-shot start of the 15 x 6h email matrix (Settings / admin only). */
export async function startEmailMatrix(): Promise<{ ok: boolean; detail: string }> {
  ensureLoop();
  if (await emailMatrixAlive()) {
    return { ok: true, detail: "Email-matrix already live — not starting another." };
  }
  const box = relayBox();
  const token = process.env.GITHUB_TOKEN || box.token || "";
  const repo = process.env.GITHUB_REPO || box.repo || "";
  if (!token || !repo) {
    return { ok: false, detail: "GitHub token/repo not configured in Settings." };
  }
  try {
    await dispatchWorkflow(token, repo, box.branch || "main", `email-6h-${Date.now().toString(36)}`, "email-matrix");
    pushLog("Started 15-worker email-matrix (6h). Jobs are claimed from Mongo only.");
    return { ok: true, detail: "Started 15 matrix workers for ~6 hours. Queue jobs anytime — they will not spawn more workers." };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : "Dispatch failed" };
  }
}


export async function probeJournalUrl(url: string) {
  ensureLoop();
  const { probeJournal } = await import("./journal.server");
  return probeJournal(url);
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

export async function enqueueJournalIssues(input: {
  journalTitle: string;
  journalUrl: string;
  issues: { title: string; url: string; year?: string }[];
  extractMode: ExtractMode;
  ownerId?: string;
  /** Walk newest→oldest until this many unique emails (single bulk job) */
  targetEmails?: number;
}): Promise<{ jobs: Job[]; note: string }> {
  ensureLoop();
  const target = input.targetEmails && input.targetEmails > 0 ? Math.min(5000, Math.floor(input.targetEmails)) : 0;
  const issues = sortIssuesNewestFirst(input.issues).slice(0, target ? 500 : 60);
  if (!issues.length) throw new Error("Pick at least one issue.");

  // ---- BULK: one job in the library, walks all issues until target ----
  if (target > 0) {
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
    });
    const wake = await wakeEmailMatrix();
    const note = `Queued 1 bulk job toward ${target} unique emails across ${issues.length} issues (newest→oldest). ${wake}`;
    pushLog(note);
    return { jobs: [job], note };
  }

  // ---- Manual: one job per selected issue (still fine for small picks) ----
  const existing = await readJobs();
  const seenUrls = new Set(
    existing
      .filter((j) => j.type === "email-extraction" && j.sourceUrl)
      .map((j) => j.sourceUrl.replace(/\/$/, "").toLowerCase()),
  );

  const created: Job[] = [];
  const skipped: string[] = [];
  for (const issue of issues) {
    const key = issue.url.replace(/\/$/, "").toLowerCase();
    if (seenUrls.has(key)) {
      skipped.push(issue.title || issue.url);
      continue;
    }
    seenUrls.add(key);
    const { job } = await enqueue({
      type: "email-extraction",
      title: `${(input.journalTitle || "Journal").slice(0, 40)} — ${(issue.title || "Issue").slice(0, 50)}`.slice(0, 96),
      prompt: `Extract every public author/editor email from this journal issue. No duplicates.`,
      sourceType: "url",
      sourceUrl: sanitizeUrl(issue.url),
      sourceText: "",
      extractMode: input.extractMode,
      ownerId: input.ownerId,
    });
    created.push(job);
  }

  const matrixNote = created.length ? await wakeEmailMatrix() : "No new issues to queue.";
  const skipNote = skipped.length ? ` Skipped ${skipped.length} already-queued/done.` : "";
  const note = `Queued ${created.length} issue job(s).${skipNote} ${matrixNote}`;
  pushLog(note);
  return { jobs: created, note };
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

  const matrixNote = created.length ? await wakeEmailMatrix() : "";
  const note = `Parsed ${urls.length} website(s) into ${created.length} batch job(s). ${matrixNote}`;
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
