/**
 * Mega Scout — multi-account Gmail outreach using Composio connectors.
 *
 * Each slot maps to one Composio connected account (alias "slot-N") under a
 * per-workspace user id. Connect links are created with Composio's managed
 * OAuth, so no Google Cloud project is needed. When COMPOSIO_API_KEY is not
 * set the module reports configured=false and the UI shows a clear message.
 *
 * Responses are read back from each connected Gmail inbox with
 * GMAIL_FETCH_EMAILS. A message counts as a response when it is in the same
 * thread as a sent message, or when it comes from a recipient we emailed with
 * the same subject (ignoring Re:/Fwd: prefixes). Auto-replies and system mail
 * are ignored. Replies are stored in MongoDB and grouped by recipient email.
 *
 * Alerts: when new replies arrive, Mega Scout emails one summary to the alert
 * address (default abiodunafeni149@gmail.com) from a connected Gmail slot.
 * This is private: it runs only for the afeni1@gmail.com owner.
 */
import { createHash } from "node:crypto";
import { MongoClient } from "mongodb";
import { isCloudflareRuntime } from "./runtime";
import { currentMongoScope } from "./mongo-scope.server";

const COMPOSIO_BASE = "https://backend.composio.dev/api/v3.1";
const DAILY_SLOT_LIMIT = 250;
const DAILY_SLOT_LIMIT_MIN = 1;
const AUTO_SYNC_MS = 60_000;
const REPLY_SYNC_DAYS = 60;
const OUTREACH_LISTS_TTL_MS = 5 * 60_000;
const DATE_LISTS_TTL_MS = 2 * 60_000;
const DEFAULT_ALERT_EMAIL = "abiodunafeni149@gmail.com";

const ALERT_OWNER_ID = createHash("sha256").update("afeni1@gmail.com").digest("hex").slice(0, 24);
/** afeni1@gmail.com owner id. His connected Gmail accounts live under the legacy scout user. */
const AFENI1_OWNER_ID = "f4cdeb6f3955150d2c23ff58";
const LEGACY_SCOUT_OWNER_ID = "820246e8319b2997cc1c4d83";

function alertsEnabledFor(ownerId: string): boolean {
  return ownerId === ALERT_OWNER_ID;
}

function alertEmail(): string {
  return (process.env.SCOUT_ALERT_EMAIL || DEFAULT_ALERT_EMAIL).trim();
}

export type ScoutSlot = {
  slot: number;
  connected: boolean;
  alias: string;
  accountId: string;
  status: string;
  email: string;
  duplicateOf?: number;
};

export type ScoutLogRow = {
  at: string;
  slot: number;
  to: string;
  subject: string;
  status: "sent" | "failed";
  error?: string;
};

export type ScoutReply = {
  id: string;
  recipient: string;
  fromName: string;
  fromEmail: string;
  subject: string;
  snippet: string;
  receivedAt: string;
  slot: number;
  accountEmail: string;
  threadId: string;
};

export type ScoutAlertStatus = {
  toEmail: string;
  lastAlertAt: string;
  lastAlertError: string;
};

export type ScoutCampaign = {
  campaignId: string;
  rawText: string;
  subject: string;
  body: string;
  speedSeconds: number;
  status: "idle" | "running" | "stopped" | "done";
  total: number;
  sent: number;
  failed: number;
  pending: number;
  startedAt?: string;
  updatedAt?: string;
  completedAt?: string;
  waitingUntil?: string;
  lastError?: string;
};

export type ScoutStatus = {
  configured: boolean;
  slots: ScoutSlot[];
  todayTotal: number;
  overallTotal: number;
  todayBySlot: Record<string, number>;
  todayLimitBySlot: Record<string, number>;
  totalBySlot: Record<string, number>;
  log: ScoutLogRow[];
  newReplies: number;
  replies: ScoutReply[];
  replyError?: string;
  alerts: ScoutAlertStatus;
  campaign?: ScoutCampaign;
  error?: string;
};

export type ScoutOutreachLists = {
  replied: string[];
  sentNoReply: string[];
  repliedCount: number;
  sentCount: number;
  updatedAt: string;
};

export type ScoutDateMessage = {
  id: string;
  direction: "sent" | "received";
  email: string;
  name: string;
  subject: string;
  at: string;
  slot: number;
  accountEmail: string;
};

export type ScoutDateLists = {
  from: string;
  to: string;
  accountCount: number;
  messages: ScoutDateMessage[];
  received: string[];
  sent: string[];
  all: string[];
  updatedAt: string;
  error?: string;
};

type SendDoc = {
  ownerId: string;
  slot: number;
  to: string;
  subject: string;
  status: "sent" | "failed";
  error?: string;
  threadId?: string;
  fromEmail?: string;
  campaignId?: string;
  at: Date;
};

type CampaignSlotState = {
  nextAt?: number;
  waitingUntil?: number;
  lastTo?: string;
};

type CampaignDoc = {
  ownerId: string;
  campaignId: string;
  rawText: string;
  recipients: string[];
  alreadySent?: string[];
  names: Record<string, string>;
  subject: string;
  body: string;
  speedSeconds: number;
  status: "idle" | "running" | "stopped" | "done";
  startedAt?: Date;
  updatedAt: Date;
  completedAt?: Date;
  waitingUntil?: Date;
  lastError?: string;
  slotState: Record<string, CampaignSlotState>;
};

type ReplyDoc = {
  ownerId: string;
  messageId: string;
  threadId: string;
  recipient: string;
  fromName: string;
  fromEmail: string;
  subject: string;
  snippet: string;
  receivedAt: Date;
  slot: number;
  accountEmail: string;
  seen: boolean;
  createdAt: Date;
};

type SettingsDoc = {
  ownerId: string;
  lastAlertAt?: Date;
  lastAlertError?: string;
  updatedAt?: Date;
};

type SlotLimitDoc = {
  ownerId: string;
  slot: number;
  day: string;
  limit: number;
  lastHitAt?: Date;
  updatedAt: Date;
};

const memorySends: SendDoc[] = [];
const memoryReplies: ReplyDoc[] = [];
const memorySettings = new Map<string, SettingsDoc>();
const memoryCampaigns = new Map<string, CampaignDoc>();
const memorySlotLimits = new Map<string, SlotLimitDoc>();

let clientPromise: Promise<MongoClient | null> | null = null;
let clientUri = "";
let replyIndexReady: Promise<unknown> | null = null;

function connectScoutClient(uri: string, scope?: { clients: Set<MongoClient> }): Promise<MongoClient | null> {
  return new MongoClient(uri, {
    serverSelectionTimeoutMS: 6000,
    connectTimeoutMS: 6000,
  })
    .connect()
    .then((c) => {
      scope?.clients.add(c);
      return c;
    })
    .catch(() => null);
}

async function getClient(): Promise<MongoClient | null> {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) return null;
  try {
    if (isCloudflareRuntime()) {
      // Workers: one connection per request, never reused across requests.
      const scope = currentMongoScope();
      if (scope) {
        if (!scope.scout) scope.scout = connectScoutClient(uri, scope);
        return await scope.scout;
      }
      return await connectScoutClient(uri);
    }
    if (!clientPromise || clientUri !== uri) {
      clientUri = uri;
      replyIndexReady = null;
      clientPromise = connectScoutClient(uri);
    }
    return await clientPromise;
  } catch {
    return null;
  }
}

async function collection<T extends object>(name: string) {
  const client = await getClient();
  if (!client) return null;
  try {
    const db = client.db(process.env.MONGODB_DB || "genspark");
    return db.collection<T>(name);
  } catch {
    return null;
  }
}

async function sendsColl() {
  return collection<SendDoc>("scout_sends");
}

async function repliesColl() {
  const coll = await collection<ReplyDoc>("scout_replies");
  if (coll && !replyIndexReady) {
    replyIndexReady = coll
      .createIndex({ ownerId: 1, messageId: 1 }, { unique: true })
      .catch(() => null);
  }
  return coll;
}

async function settingsColl() {
  return collection<SettingsDoc>("scout_settings");
}

async function campaignsColl() {
  return collection<CampaignDoc>("scout_campaigns");
}

async function slotLimitsColl() {
  return collection<SlotLimitDoc>("scout_slot_limits");
}

function slotLimitKey(ownerId: string, slot: number): string {
  return `${ownerId}:${slot}`;
}

function dayKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function startOfTodayDate(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function nextResetDate(): Date {
  return new Date(startOfTodayDate().getTime() + 24 * 60 * 60 * 1000);
}

function clampSlotLimit(value: number): number {
  const n = Math.floor(Number(value) || 0);
  return Math.max(DAILY_SLOT_LIMIT_MIN, Math.min(DAILY_SLOT_LIMIT, n));
}

function normalizeSlotLimit(row: SlotLimitDoc): SlotLimitDoc {
  return {
    ownerId: String(row.ownerId || ""),
    slot: Number(row.slot) || 0,
    day: typeof row.day === "string" ? row.day : "",
    limit: clampSlotLimit(Number(row.limit) || DAILY_SLOT_LIMIT),
    lastHitAt: row.lastHitAt ? asDate(row.lastHitAt) : undefined,
    updatedAt: row.updatedAt ? asDate(row.updatedAt) : new Date(),
  };
}

/** Daily limit a slot is allowed on a given day from its stored state. */
function effectiveSlotLimit(doc: SlotLimitDoc | null, today: string): number {
  if (!doc) return DAILY_SLOT_LIMIT;
  const stored = clampSlotLimit(doc.limit);
  if (doc.day === today) return stored;
  // New day: try one extra send over the last known limit, up to the 250 cap.
  return stored < DAILY_SLOT_LIMIT ? clampSlotLimit(stored + 1) : DAILY_SLOT_LIMIT;
}

const slotLimitCache = new Map<string, { at: number; doc: SlotLimitDoc | null }>();

async function readSlotLimitDoc(ownerId: string, slot: number): Promise<SlotLimitDoc | null> {
  const key = slotLimitKey(ownerId, slot);
  const cached = slotLimitCache.get(key);
  if (cached && Date.now() - cached.at < 15_000) return cached.doc;
  const coll = await slotLimitsColl();
  if (coll) {
    try {
      const row = await coll.findOne({ ownerId, slot });
      const doc = row ? normalizeSlotLimit(row) : null;
      slotLimitCache.set(key, { at: Date.now(), doc });
      if (doc) return doc;
    } catch {
      /* fall through to memory */
    }
  }
  const doc = memorySlotLimits.get(key) || null;
  slotLimitCache.set(key, { at: Date.now(), doc });
  return doc;
}

async function readSlotLimitDocs(ownerId: string): Promise<Map<number, SlotLimitDoc>> {
  const out = new Map<number, SlotLimitDoc>();
  const coll = await slotLimitsColl();
  if (coll) {
    try {
      const rows = await coll.find({ ownerId }).toArray();
      for (const row of rows) {
        const doc = normalizeSlotLimit(row);
        if (doc.slot) out.set(doc.slot, doc);
      }
      return out;
    } catch {
      /* fall through to memory */
    }
  }
  for (const doc of memorySlotLimits.values()) {
    if (doc.ownerId === ownerId) out.set(doc.slot, doc);
  }
  return out;
}

async function writeSlotLimitDoc(doc: SlotLimitDoc): Promise<void> {
  memorySlotLimits.set(slotLimitKey(doc.ownerId, doc.slot), doc);
  slotLimitCache.set(slotLimitKey(doc.ownerId, doc.slot), { at: Date.now(), doc });
  const coll = await slotLimitsColl();
  if (coll) {
    try {
      await coll.updateOne({ ownerId: doc.ownerId, slot: doc.slot }, { $set: doc }, { upsert: true });
    } catch {
      /* memory copy still holds it */
    }
  }
}

/**
 * Daily send budget for one slot today.
 * A slot that hit Gmail's own sending limit keeps the send count it reached
 * that day and gains one more allowed send on each following day, up to 250.
 * When persist is true, a new day's increase is saved.
 */
async function resolveSlotDailyLimit(ownerId: string, slot: number, persist = true): Promise<number> {
  const today = dayKey();
  const doc = await readSlotLimitDoc(ownerId, slot);
  const limit = effectiveSlotLimit(doc, today);
  if (persist && doc && doc.day !== today) {
    await writeSlotLimitDoc({
      ownerId,
      slot,
      day: today,
      limit,
      lastHitAt: doc.lastHitAt,
      updatedAt: new Date(),
    });
  }
  return limit;
}

/** Gmail blocked a send because this slot used up its own sending limit. */
async function recordGmailLimitHit(ownerId: string, slot: number, sentToday: number): Promise<number> {
  const limit = clampSlotLimit(sentToday);
  await writeSlotLimitDoc({
    ownerId,
    slot,
    day: dayKey(),
    limit,
    lastHitAt: new Date(),
    updatedAt: new Date(),
  });
  return limit;
}

function isGmailLimitError(text: string): boolean {
  const t = String(text || "");
  return /(sending|send)\s+(limit|quota)|daily[\s\w-]{0,20}(limit|quota)|quota.?exceeded|rate.?limit|user-rate|too many (messages|emails|mails|sends)|limit exceeded|reached a limit|limit for sending mail|\b429\b/i.test(
    t,
  );
}

function isGmailAuthError(text: string): boolean {
  return /\b401\b|unauthori[sz]ed|invalid authentication|invalid credentials|access token is invalid|token (is|has been) (invalid|revoked|expired)|reconnect/i.test(
    String(text || ""),
  );
}

function asDate(value: unknown, fallback = new Date()): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value < 1_000_000_000_000 ? value * 1000 : value);
  }
  if (typeof value === "string" && value.trim()) {
    const text = value.trim();
    if (/^\d+$/.test(text)) {
      const n = Number(text);
      return new Date(n < 1_000_000_000_000 ? n * 1000 : n);
    }
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return fallback;
}

const sentTodayCache = new Map<string, { at: number; count: number }>();
const bounceCheckedAt = new Map<string, number>();
const GMAIL_LIMIT_BOUNCE_QUERY = '"You have reached a limit for sending mail" newer_than:3d';
const GMAIL_LIMIT_BOUNCE_TEXT = /reached a limit|cannot send more|limit for sending mail|sending limit/i;

async function countSlotSentToday(ownerId: string, slot: number): Promise<number> {
  const start = startOfTodayDate();
  const coll = await sendsColl();
  if (coll) {
    try {
      return await coll.countDocuments({ ownerId, slot, status: "sent", at: { $gte: start } });
    } catch {
      /* fall through to memory */
    }
  }
  return memorySends.filter(
    (s) => s.ownerId === ownerId && s.slot === slot && s.status === "sent" && s.at.getTime() >= start.getTime(),
  ).length;
}

/**
 * Gmail sometimes accepts the send call and then bounces the message later
 * with "You have reached a limit for sending mail. Your message was not sent."
 * This checks the slot inbox for those bounces, marks the affected sends as
 * failed, and pauses the slot with its daily limit set to the delivered count.
 */
async function checkSlotBounces(
  ownerId: string,
  slot: number,
  force = false,
): Promise<{ limitHit: boolean; delivered: number; newBounces: number }> {
  const key = `${ownerId}:${slot}`;
  const now = Date.now();
  if (!force && now - (bounceCheckedAt.get(key) || 0) < 7_000) {
    return { limitHit: false, delivered: 0, newBounces: 0 };
  }
  bounceCheckedAt.set(key, now);
  const listed = await listAccounts(ownerId, "gmail");
  if (!listed.ok) return { limitHit: false, delivered: 0, newBounces: 0 };
  const acc = bestAccountsByAlias(listed.accounts).get(`slot-${slot}`);
  if (!acc?.id || !isActive(acc)) return { limitHit: false, delivered: 0, newBounces: 0 };
  const res = await executeTool(ownerId, acc.id, "GMAIL_FETCH_EMAILS", {
    query: GMAIL_LIMIT_BOUNCE_QUERY,
    max_results: 200,
    include_payload: false,
    verbose: false,
  });
  if (!res.ok) return { limitHit: false, delivered: 0, newBounces: 0 };
  const messages = asMessages(res.data);
  if (!messages.length) return { limitHit: false, delivered: 0, newBounces: 0 };
  const startToday = startOfTodayDate().getTime();
  const threadIds = new Set<string>();
  let bounceToday = false;
  for (const msg of messages) {
    const subject = String(pickField(msg, ["subject", "subject_line"]) ?? "");
    const preview = textOf(pickField(msg, ["preview", "snippet", "messageText", "message_text", "body"]));
    const text = `${subject} ${preview}`;
    if (text.trim() && !GMAIL_LIMIT_BOUNCE_TEXT.test(text)) continue;
    const threadId = String(
      pickField(msg, ["threadId", "thread_id", "threadId_ref", "messageThreadId"]) ?? "",
    ).trim();
    if (threadId) threadIds.add(threadId);
    const ts = asDate(
      pickField(msg, [
        "messageTimestamp",
        "message_timestamp",
        "internalDate",
        "internal_date",
        "timestamp",
        "date",
      ]),
    );
    if (ts.getTime() >= startToday) bounceToday = true;
  }
  let newBounces = 0;
  if (threadIds.size) {
    const errText = "Gmail limit: You have reached a limit for sending mail. Your message was not sent.";
    const coll = await sendsColl();
    if (coll) {
      try {
        const upd = await coll.updateMany(
          { ownerId, slot, status: "sent", threadId: { $in: [...threadIds] } },
          { $set: { status: "failed", error: errText, bouncedAt: new Date() } },
        );
        newBounces = upd.modifiedCount;
        if (newBounces) {
          for (const [k, v] of sentTodayCache) {
            if (k.startsWith(`${ownerId}:${slot}:`)) v.at = 0;
          }
        }
      } catch {
        /* fall through to memory */
      }
    }
    if (!newBounces) {
      for (const s of memorySends) {
        if (
          s.ownerId === ownerId &&
          s.slot === slot &&
          s.status === "sent" &&
          s.threadId &&
          threadIds.has(s.threadId)
        ) {
          s.status = "failed";
          s.error = errText;
          newBounces += 1;
        }
      }
    }
  }
  if (!bounceToday) return { limitHit: false, delivered: 0, newBounces };
  const delivered = await countSlotSentToday(ownerId, slot);
  await recordGmailLimitHit(ownerId, slot, delivered);
  return { limitHit: true, delivered, newBounces };
}

async function recordSend(doc: SendDoc): Promise<void> {
  const coll = await sendsColl();
  if (coll) {
    try {
      await coll.insertOne(doc);
      return;
    } catch {
      /* fall through to memory */
    }
  }
  memorySends.push(doc);
  if (memorySends.length > 5000) memorySends.splice(0, memorySends.length - 5000);
}

async function readSends(ownerId: string): Promise<SendDoc[]> {
  const coll = await sendsColl();
  if (coll) {
    try {
      const rows = await coll.find({ ownerId }).sort({ at: -1 }).limit(2000).toArray();
      return rows.map((r) => ({
        ownerId: r.ownerId,
        slot: Number(r.slot) || 0,
        to: String(r.to || ""),
        subject: String(r.subject || ""),
        status: r.status === "failed" ? "failed" : "sent",
        error: r.error,
        threadId: typeof r.threadId === "string" ? r.threadId : undefined,
        fromEmail: typeof r.fromEmail === "string" ? r.fromEmail : undefined,
        campaignId: typeof r.campaignId === "string" ? r.campaignId : undefined,
        at: asDate(r.at),
      }));
    } catch {
      /* fall through to memory */
    }
  }
  return memorySends
    .filter((s) => s.ownerId === ownerId)
    .slice()
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, 2000);
}

async function insertReply(doc: ReplyDoc): Promise<boolean> {
  const coll = await repliesColl();
  if (coll) {
    try {
      const res = await coll.updateOne(
        { ownerId: doc.ownerId, messageId: doc.messageId },
        { $setOnInsert: doc },
        { upsert: true },
      );
      return res.upsertedCount > 0;
    } catch (err) {
      // A duplicate-key error means another request already stored it.
      if (err && typeof err === "object" && "code" in err && (err as { code?: number }).code === 11000) {
        return false;
      }
      /* fall through to memory */
    }
  }
  if (memoryReplies.some((r) => r.ownerId === doc.ownerId && r.messageId === doc.messageId)) return false;
  memoryReplies.push(doc);
  if (memoryReplies.length > 5000) memoryReplies.splice(0, memoryReplies.length - 5000);
  return true;
}

async function readReplies(ownerId: string): Promise<ReplyDoc[]> {
  const coll = await repliesColl();
  if (coll) {
    try {
      const rows = await coll.find({ ownerId }).sort({ receivedAt: -1 }).limit(300).toArray();
      return rows.map((r) => ({
        ownerId: r.ownerId,
        messageId: String(r.messageId || ""),
        threadId: String(r.threadId || ""),
        recipient: String(r.recipient || ""),
        fromName: String(r.fromName || ""),
        fromEmail: String(r.fromEmail || ""),
        subject: String(r.subject || ""),
        snippet: String(r.snippet || ""),
        receivedAt: asDate(r.receivedAt),
        slot: Number(r.slot) || 0,
        accountEmail: String(r.accountEmail || ""),
        seen: Boolean(r.seen),
        createdAt: asDate(r.createdAt),
      }));
    } catch {
      /* fall through to memory */
    }
  }
  return memoryReplies
    .filter((r) => r.ownerId === ownerId)
    .slice()
    .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime())
    .slice(0, 300);
}

async function countNewReplies(ownerId: string): Promise<number> {
  const coll = await repliesColl();
  if (coll) {
    try {
      return await coll.countDocuments({ ownerId, seen: false });
    } catch {
      /* fall through to memory */
    }
  }
  return memoryReplies.filter((r) => r.ownerId === ownerId && !r.seen).length;
}

export async function scoutMarkRepliesSeen(ownerId: string): Promise<{ ok: boolean; error?: string }> {
  const coll = await repliesColl();
  let updated = false;
  if (coll) {
    try {
      await coll.updateMany({ ownerId, seen: false }, { $set: { seen: true } });
      updated = true;
    } catch {
      /* fall through to memory */
    }
  }
  if (!updated) {
    for (const r of memoryReplies) {
      if (r.ownerId === ownerId) r.seen = true;
    }
  }
  return { ok: true };
}

async function readSettings(ownerId: string): Promise<SettingsDoc | null> {
  const coll = await settingsColl();
  if (coll) {
    try {
      const doc = await coll.findOne({ ownerId });
      if (doc) {
        return {
          ownerId,
          lastAlertAt: doc.lastAlertAt ? asDate(doc.lastAlertAt) : undefined,
          lastAlertError: typeof doc.lastAlertError === "string" ? doc.lastAlertError : undefined,
          updatedAt: doc.updatedAt ? asDate(doc.updatedAt) : undefined,
        };
      }
    } catch {
      /* fall through to memory */
    }
  }
  return memorySettings.get(ownerId) ?? null;
}

async function writeSettings(ownerId: string, patch: Partial<SettingsDoc>): Promise<SettingsDoc> {
  const current = (await readSettings(ownerId)) || { ownerId };
  const next: SettingsDoc = { ...current, ...patch, ownerId, updatedAt: new Date() };
  const coll = await settingsColl();
  if (coll) {
    try {
      await coll.updateOne({ ownerId }, { $set: next }, { upsert: true });
      return next;
    } catch {
      /* fall through to memory */
    }
  }
  memorySettings.set(ownerId, next);
  return next;
}

function composioKey(): string {
  return (process.env.COMPOSIO_API_KEY || process.env.COMPOSIO_KEY || "").trim();
}

export function composioConfigured(): boolean {
  return Boolean(composioKey());
}

function userFor(ownerId: string): string {
  // afeni1@gmail.com's Gmail connections are under the legacy scout user.
  const mapped = ownerId === AFENI1_OWNER_ID ? LEGACY_SCOUT_OWNER_ID : ownerId;
  const clean = (mapped || "public").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "public";
  return `scout-${clean}`;
}

function errorText(json: Record<string, unknown>): string {
  const err = json.error;
  if (typeof err === "string" && err) return err;
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof obj.message === "string" && obj.message) parts.push(obj.message);
    if (Array.isArray(obj.errors) && obj.errors.length) {
      parts.push(obj.errors.map((e) => String(e)).join("; "));
    }
    if (typeof obj.suggested_fix === "string" && obj.suggested_fix) parts.push(obj.suggested_fix);
    if (parts.length) return parts.join(" — ");
  }
  if (typeof json.message === "string" && json.message) return json.message;
  return "";
}

async function composio(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ ok: boolean; status: number; json: Record<string, unknown>; error?: string }> {
  const key = composioKey();
  if (!key) {
    return { ok: false, status: 0, json: {}, error: "Composio is not configured. Add COMPOSIO_API_KEY." };
  }
  const method = init.method || "GET";
  const attempts = method === "GET" ? 2 : 1;
  let last: { ok: boolean; status: number; json: Record<string, unknown>; error?: string } = {
    ok: false,
    status: 0,
    json: {},
    error: "Composio request failed",
  };
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(`${COMPOSIO_BASE}${path}`, {
        method,
        headers: {
          "x-api-key": key,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      let json: Record<string, unknown> = {};
      if (text) {
        try {
          json = JSON.parse(text) as Record<string, unknown>;
        } catch {
          json = {};
        }
      }
      if (!res.ok) {
        const msg = errorText(json) || `Composio HTTP ${res.status}`;
        last = { ok: false, status: res.status, json, error: msg };
        if (attempt + 1 < attempts && res.status >= 500) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        return last;
      }
      return { ok: true, status: res.status, json };
    } catch (err) {
      last = {
        ok: false,
        status: 0,
        json: {},
        error: err instanceof Error ? err.message : "Composio request failed",
      };
      if (attempt + 1 < attempts) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
    }
  }
  return last;
}

async function ensureAuthConfig(
  toolkitSlug: string,
  label: string,
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const configs = await composio(`/auth_configs?toolkit_slug=${encodeURIComponent(toolkitSlug)}&limit=5`);
  if (!configs.ok) return { ok: false, error: configs.error || "Could not reach Composio." };
  const items = Array.isArray(configs.json.items)
    ? (configs.json.items as Record<string, unknown>[])
    : Array.isArray(configs.json.data)
      ? (configs.json.data as Record<string, unknown>[])
      : [];
  const found = items.find((c) => c && typeof c.id === "string" && c.id) as Record<string, unknown> | undefined;
  if (found && typeof found.id === "string") return { ok: true, id: found.id };

  // No auth config yet: create one with Composio managed auth.
  const created = await composio(`/auth_configs`, {
    method: "POST",
    body: {
      toolkit: { slug: toolkitSlug },
      auth_config: { type: "use_composio_managed_auth", name: label },
    },
  });
  if (created.ok) {
    const ac = created.json.auth_config as Record<string, unknown> | undefined;
    const id = (ac && typeof ac.id === "string" && ac.id) || (typeof created.json.id === "string" && created.json.id) || "";
    if (id) return { ok: true, id };
  }
  return {
    ok: false,
    error:
      created.error ||
      `No ${label} auth config in Composio and Composio managed auth is not available for this toolkit.`,
  };
}

type ConnectedAccount = {
  id?: string;
  alias?: string;
  status?: string;
  email?: string;
  created_at?: string;
  params?: Record<string, unknown>;
  state?: Record<string, unknown>;
};

function accountList(json: Record<string, unknown>): ConnectedAccount[] {
  const raw = Array.isArray(json.items)
    ? json.items
    : Array.isArray(json.data)
      ? json.data
      : Array.isArray(json.connected_accounts)
        ? json.connected_accounts
        : [];
  return raw.filter((x): x is ConnectedAccount => Boolean(x) && typeof x === "object");
}

const accountsCache = new Map<string, { at: number; res: { ok: boolean; accounts: ConnectedAccount[]; error?: string } }>();

async function listAccounts(
  ownerId: string,
  toolkitSlug: string,
): Promise<{ ok: boolean; accounts: ConnectedAccount[]; error?: string }> {
  const cacheKey = `${ownerId}:${toolkitSlug}`;
  const cached = accountsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 4_000) return cached.res;
  const userId = userFor(ownerId);
  const qs = new URLSearchParams();
  qs.set("toolkit_slugs", toolkitSlug);
  qs.set("user_ids", userId);
  qs.set("limit", "50");
  const res = await composio(`/connected_accounts?${qs.toString()}`);
  if (!res.ok) return { ok: false, accounts: [], error: res.error };
  const out = { ok: true, accounts: accountList(res.json) };
  accountsCache.set(cacheKey, { at: Date.now(), res: out });
  return out;
}

function accountEmail(acc: ConnectedAccount): string {
  const seen = new Set<unknown>();
  const search = (value: unknown, depth: number): string => {
    if (!value || typeof value !== "object" || depth > 4 || seen.has(value)) return "";
    seen.add(value);
    const obj = value as Record<string, unknown>;
    for (const key of ["email", "email_address", "account_email", "user_email", "displayName", "display_name"]) {
      const v = obj[key];
      if (typeof v === "string" && v.includes("@")) return v.trim();
    }
    for (const key of ["params", "state", "val", "auth", "data"]) {
      const found = search(obj[key], depth + 1);
      if (found) return found;
    }
    return "";
  };
  return search(acc, 0);
}

function isActive(acc: ConnectedAccount | null | undefined): boolean {
  return Boolean(acc) && String(acc?.status || "").toUpperCase() === "ACTIVE";
}

const accountEmailCache = new Map<string, { at: number; email: string }>();

async function fetchAccountEmail(accountId: string): Promise<string> {
  if (!accountId) return "";
  const cached = accountEmailCache.get(accountId);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.email;
  const res = await composio(`/connected_accounts/${encodeURIComponent(accountId)}`);
  let email = "";
  if (res.ok) email = accountEmail(res.json as unknown as ConnectedAccount);
  accountEmailCache.set(accountId, { at: Date.now(), email });
  return email;
}

/** One account per alias, preferring ACTIVE and then the newest connection. */
function bestAccountsByAlias(accounts: ConnectedAccount[]): Map<string, ConnectedAccount> {
  const map = new Map<string, ConnectedAccount>();
  for (const acc of accounts) {
    if (!acc.alias) continue;
    const cur = map.get(acc.alias);
    if (!cur) {
      map.set(acc.alias, acc);
      continue;
    }
    const accActive = isActive(acc);
    const curActive = isActive(cur);
    if (accActive !== curActive) {
      if (accActive) map.set(acc.alias, acc);
      continue;
    }
    const accTime = Date.parse(String(acc.created_at || "")) || 0;
    const curTime = Date.parse(String(cur.created_at || "")) || 0;
    if (accTime >= curTime) map.set(acc.alias, acc);
  }
  return map;
}

function toolData(json: Record<string, unknown>): unknown {
  let data: unknown = json.data ?? json.response ?? json.result ?? json;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data) as unknown;
    } catch {
      /* keep string */
    }
  }
  return data;
}

async function executeTool(
  ownerId: string,
  accountId: string,
  slug: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; data: unknown; error?: string }> {
  const res = await composio(`/tools/execute/${slug}`, {
    method: "POST",
    body: {
      user_id: userFor(ownerId),
      connected_account_id: accountId,
      arguments: args,
    },
  });
  const failed = !res.ok || res.json.successful === false || Boolean(res.json.error);
  if (failed) {
    const msg = errorText(res.json) || (typeof res.error === "string" && res.error) || "Composio tool failed";
    return { ok: false, data: null, error: msg };
  }
  return { ok: true, data: toolData(res.json) };
}

function deepString(value: unknown, keys: string[], depth = 0): string {
  if (depth > 5 || value == null) return "";
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = deepString(item, keys, depth + 1);
      if (found) return found;
    }
    return "";
  }
  if (typeof value !== "object") return "";
  const obj = value as Record<string, unknown>;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  for (const v of Object.values(obj)) {
    const found = deepString(v, keys, depth + 1);
    if (found) return found;
  }
  return "";
}

function normalizeSubject(raw: string): string {
  let s = String(raw || "").replace(/\s+/g, " ").trim().toLowerCase();
  const prefix = /^(re|fw|fwd|aw|sv|vs|antw|tr)\s*:\s*/i;
  let guard = 0;
  while (prefix.test(s) && guard < 8) {
    s = s.replace(prefix, "").trim();
    guard += 1;
  }
  return s;
}

function pickField(msg: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const v = msg[key];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  const headers = msg.headers;
  if (headers) {
    const lowerKeys = new Set(keys.map((k) => k.toLowerCase()));
    if (Array.isArray(headers)) {
      for (const raw of headers) {
        if (!raw || typeof raw !== "object") continue;
        const h = raw as Record<string, unknown>;
        const name = String(h.name ?? h.key ?? "").toLowerCase();
        if (lowerKeys.has(name) && h.value != null && h.value !== "") return h.value;
      }
    } else if (typeof headers === "object") {
      const h = headers as Record<string, unknown>;
      for (const [k, v] of Object.entries(h)) {
        if (lowerKeys.has(k.toLowerCase()) && v != null && v !== "") return v;
      }
    }
  }
  return undefined;
}

function textOf(value: unknown, depth = 0): string {
  if (value == null || depth > 3) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((v) => textOf(v, depth + 1)).filter(Boolean).join(" ");
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["body", "text", "snippet", "preview", "content", "messageText", "message_text", "value"]) {
      const text = textOf(obj[key], depth + 1);
      if (text) return text;
    }
  }
  return "";
}

function cleanSnippet(raw: unknown): string {
  let s = textOf(raw);
  s = s
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
  const quoted = s.search(/\bOn .{0,200} wrote:\s/i);
  if (quoted > 30) s = s.slice(0, quoted).trim();
  return s.slice(0, 600);
}

function parseAddress(raw: unknown): { email: string; name: string } {
  if (typeof raw === "string") {
    const s = raw.trim();
    const angled = s.match(/<([^>\s]+@[^>\s]+)>/);
    if (angled) {
      return {
        email: angled[1]!.toLowerCase(),
        name: s.slice(0, angled.index).replace(/^["']|["']$/g, "").trim(),
      };
    }
    const plain = s.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    return { email: (plain?.[0] || "").toLowerCase(), name: "" };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const email = String(obj.email ?? obj.address ?? obj.value ?? "")
      .replace(/^.*<|>.*$/g, "")
      .trim()
      .toLowerCase();
    const name = String(obj.name ?? obj.displayName ?? obj.display_name ?? "").trim();
    return { email, name };
  }
  return { email: "", name: "" };
}

function parseAddressList(raw: unknown): { email: string; name: string }[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw.flatMap((v) => parseAddressList(v));
  if (typeof raw === "object") {
    const one = parseAddress(raw);
    return one.email ? [one] : [];
  }
  const text = String(raw).trim();
  if (!text) return [];
  const parts: string[] = [];
  let cur = "";
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && (ch === "," || ch === ";")) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  const out: { email: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const p = parseAddress(part);
    if (!p.email || seen.has(p.email)) continue;
    seen.add(p.email);
    out.push(p);
  }
  return out;
}

function headerValue(msg: Record<string, unknown>, name: string): unknown {
  const wanted = name.toLowerCase();
  const scan = (headers: unknown): unknown => {
    if (Array.isArray(headers)) {
      for (const raw of headers) {
        if (!raw || typeof raw !== "object") continue;
        const h = raw as Record<string, unknown>;
        if (String(h.name ?? h.key ?? "").trim().toLowerCase() === wanted) return h.value;
      }
    } else if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
        if (k.trim().toLowerCase() === wanted) return v;
      }
    }
    return undefined;
  };
  const direct = scan(msg.headers);
  if (direct !== undefined && direct !== "") return direct;
  const payload = msg.payload;
  if (payload && typeof payload === "object") {
    const nested = scan((payload as Record<string, unknown>).headers);
    if (nested !== undefined && nested !== "") return nested;
  }
  return undefined;
}

function asMessages(payload: unknown, depth = 0): Record<string, unknown>[] {
  if (payload == null || depth > 5) return [];
  if (typeof payload === "string") {
    try {
      return asMessages(JSON.parse(payload) as unknown, depth + 1);
    } catch {
      return [];
    }
  }
  if (Array.isArray(payload)) {
    return payload.filter(
      (x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x),
    );
  }
  if (typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    for (const key of ["messages", "emails", "items", "data", "response_data", "response", "result"]) {
      if (key in obj) {
        const found = asMessages(obj[key], depth + 1);
        if (found.length) return found;
      }
    }
  }
  return [];
}

function isAutomatedReply(fromEmail: string, subject: string): boolean {
  if (/^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|notifications?)@/i.test(fromEmail)) return true;
  return /\b(automatic reply|auto[- ]?reply|autoreply|out of office|out-of-office|vacation reply|delivery status notification|undeliverable|mail delivery failed|failure notice)\b/i.test(
    subject,
  );
}

async function alertsStatusFrom(ownerId: string): Promise<ScoutAlertStatus> {
  if (!alertsEnabledFor(ownerId)) {
    return { toEmail: "", lastAlertAt: "", lastAlertError: "" };
  }
  const settings = await readSettings(ownerId);
  return {
    toEmail: alertEmail(),
    lastAlertAt: settings?.lastAlertAt ? settings.lastAlertAt.toISOString() : "",
    lastAlertError: settings?.lastAlertError || "",
  };
}

async function sendReplyAlertEmail(ownerId: string, docs: ReplyDoc[]): Promise<{ ok: boolean; error?: string }> {
  if (!docs.length) return { ok: true };
  if (!alertsEnabledFor(ownerId)) return { ok: true };
  const to = alertEmail();
  if (!composioConfigured()) return { ok: false, error: "Composio is not configured." };

  const listed = await listAccounts(ownerId, "gmail");
  if (!listed.ok) {
    const error = String(listed.error || "Could not list Gmail accounts.").slice(0, 300);
    await writeSettings(ownerId, { lastAlertError: error });
    return { ok: false, error };
  }
  const active = listed.accounts.filter((a): a is ConnectedAccount & { id: string } => Boolean(a.id) && isActive(a));
  const wanted = new Set(docs.map((d) => `slot-${d.slot}`));
  const acc = active.find((a) => wanted.has(a.alias || "")) || active[0];
  if (!acc) {
    const error = "No connected Gmail account can send the alert email.";
    await writeSettings(ownerId, { lastAlertError: error });
    return { ok: false, error };
  }

  const count = docs.length;
  const lines: string[] = [
    `Mega Scout found ${count} new email ${count === 1 ? "reply" : "replies"}.`,
    "",
  ];
  for (const d of docs) {
    lines.push(`From: ${d.fromName ? `${d.fromName} <${d.fromEmail}>` : d.fromEmail}`);
    lines.push(`Subject: ${d.subject || "(no subject)"}`);
    lines.push(`Received: ${d.receivedAt.toISOString()}`);
    lines.push(`Sent to: ${d.recipient}`);
    lines.push(`Inbox: ${d.accountEmail || `Slot ${d.slot}`}`);
    if (d.snippet) lines.push(`Message: ${d.snippet}`);
    lines.push("", "---", "");
  }
  lines.push("Open Mega Scout -> Responses to read and reply.");

  const subject = `Mega Scout: ${count} new ${count === 1 ? "reply" : "replies"}${
    count === 1 ? ` from ${docs[0]!.fromEmail}` : ""
  }`;
  const res = await executeTool(ownerId, acc.id, "GMAIL_SEND_EMAIL", {
    recipient_email: to,
    subject,
    body: lines.join("\n").slice(0, 20_000),
  });
  if (!res.ok) {
    const error = String(res.error || "Alert email failed").slice(0, 300);
    await writeSettings(ownerId, { lastAlertError: error });
    return { ok: false, error };
  }
  await writeSettings(ownerId, { lastAlertAt: new Date(), lastAlertError: "" });
  return { ok: true };
}

type SlotTarget = {
  slot: number;
  accountId: string;
  accountEmail: string;
  recipients: Set<string>;
  subjects: Set<string>;
  threadTo: Map<string, string>;
};

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const idx = next;
      next += 1;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return out;
}

const autoSyncAt = new Map<string, number>();
const outreachListsCache = new Map<string, { at: number; lists: ScoutOutreachLists }>();
const dateListsCache = new Map<string, { at: number; lists: ScoutDateLists }>();
const activeSyncs = new Map<string, Promise<{ ok: boolean; added: number; error?: string }>>();
const syncErrors = new Map<string, string>();

async function doSyncReplies(
  ownerId: string,
  alreadyListed?: { ok: boolean; accounts: ConnectedAccount[]; error?: string },
): Promise<{ ok: boolean; added: number; error?: string }> {
  const sends = (await readSends(ownerId)).filter((s) => s.status === "sent");
  if (!sends.length) {
    syncErrors.delete(ownerId);
    return { ok: true, added: 0 };
  }
  const listed = alreadyListed ?? (await listAccounts(ownerId, "gmail"));
  if (!listed.ok) {
    const error = listed.error || "Could not list Gmail accounts.";
    syncErrors.set(ownerId, error);
    return { ok: false, added: 0, error };
  }

  const activeBySlot = new Map<number, ConnectedAccount>();
  for (const [alias, acc] of bestAccountsByAlias(listed.accounts)) {
    if (!isActive(acc) || !acc.id) continue;
    const match = /^slot-(\d+)$/.exec(alias);
    if (match) activeBySlot.set(Number(match[1]), acc);
  }

  const targets = new Map<number, SlotTarget>();
  for (const s of sends) {
    const slot = Number(s.slot) || 0;
    if (!slot) continue;
    const acc = activeBySlot.get(slot);
    // Replies to an email can only arrive in the mailbox that sent it.
    if (!acc?.id) continue;
    let target = targets.get(slot);
    if (!target) {
      target = {
        slot,
        accountId: acc.id,
        accountEmail: accountEmail(acc),
        recipients: new Set<string>(),
        subjects: new Set<string>(),
        threadTo: new Map<string, string>(),
      };
      targets.set(slot, target);
    }
    const to = s.to.trim().toLowerCase();
    if (!to) continue;
    target.recipients.add(to);
    const subject = normalizeSubject(s.subject);
    if (subject) target.subjects.add(subject);
    if (s.threadId) target.threadTo.set(s.threadId, to);
    if (!target.accountEmail && s.fromEmail) target.accountEmail = s.fromEmail;
  }

  const list = [...targets.values()];
  if (!list.length) {
    syncErrors.delete(ownerId);
    return { ok: true, added: 0 };
  }

  const errors: string[] = [];
  const newDocs: ReplyDoc[] = [];

  await mapLimit(list, 4, async (target) => {
    const res = await executeTool(ownerId, target.accountId, "GMAIL_FETCH_EMAILS", {
      query: `in:inbox newer_than:${REPLY_SYNC_DAYS}d`,
      max_results: 100,
      include_payload: false,
      verbose: false,
    });
    if (!res.ok) {
      errors.push(`Slot ${target.slot}: ${res.error || "Gmail read failed"}`);
      return;
    }
    const messages = asMessages(res.data);
    const ownEmail = target.accountEmail.trim().toLowerCase();
    for (const msg of messages) {
      const senderRaw = pickField(msg, ["sender", "from", "from_email", "sender_email", "fromAddress"]);
      const sender = parseAddress(senderRaw);
      const fromEmail = sender.email;
      if (!fromEmail) continue;
      if (ownEmail && fromEmail === ownEmail) continue;

      const subject = String(pickField(msg, ["subject", "subject_line"]) ?? "").trim();
      const threadId = String(
        pickField(msg, ["threadId", "thread_id", "thread_id_ref", "messageThreadId"]) ?? "",
      ).trim();
      const messageIdRaw = String(
        pickField(msg, ["messageId", "message_id", "id", "gmail_message_id"]) ?? "",
      ).trim();

      let recipient = "";
      if (threadId && target.threadTo.has(threadId)) {
        recipient = target.threadTo.get(threadId)!;
      } else if (target.recipients.has(fromEmail) && target.subjects.has(normalizeSubject(subject))) {
        recipient = fromEmail;
      }
      if (!recipient) continue;
      if (isAutomatedReply(fromEmail, subject)) continue;

      const receivedAt = asDate(
        pickField(msg, [
          "messageTimestamp",
          "message_timestamp",
          "internalDate",
          "internal_date",
          "timestamp",
          "date",
          "receivedAt",
          "received_at",
        ]),
      );
      const snippet = cleanSnippet(
        pickField(msg, [
          "preview",
          "snippet",
          "body",
          "messageText",
          "message_text",
          "text",
          "summary",
          "content",
        ]),
      );
      const messageId =
        messageIdRaw ||
        createHash("sha1")
          .update(`${threadId}|${fromEmail}|${receivedAt.toISOString()}|${subject}`)
          .digest("hex");

      const doc: ReplyDoc = {
        ownerId,
        messageId,
        threadId,
        recipient,
        fromName: sender.name,
        fromEmail,
        subject,
        snippet,
        receivedAt,
        slot: target.slot,
        accountEmail: target.accountEmail,
        seen: false,
        createdAt: new Date(),
      };
      if (await insertReply(doc)) newDocs.push(doc);
    }
  });

  if (errors.length) syncErrors.set(ownerId, errors.join(" · "));
  else syncErrors.delete(ownerId);

  if (newDocs.length) {
    await sendReplyAlertEmail(ownerId, newDocs);
  }

  return { ok: errors.length === 0, added: newDocs.length, error: errors.length ? errors[0] : undefined };
}

export async function scoutSyncReplies(
  ownerId: string,
  force = false,
): Promise<{ ok: boolean; added: number; error?: string }> {
  if (!composioConfigured()) {
    return { ok: false, added: 0, error: "Composio is not configured. Add COMPOSIO_API_KEY." };
  }
  const inFlight = activeSyncs.get(ownerId);
  if (inFlight) return inFlight;
  if (!force) {
    const last = autoSyncAt.get(ownerId) || 0;
    if (Date.now() - last < AUTO_SYNC_MS) return { ok: true, added: 0 };
  }
  autoSyncAt.set(ownerId, Date.now());
  const run = doSyncReplies(ownerId).finally(() => {
    outreachListsCache.delete(ownerId);
    activeSyncs.delete(ownerId);
  });
  activeSyncs.set(ownerId, run);
  return run;
}

async function readSentRecipientSet(ownerId: string): Promise<Set<string>> {
  const out = new Set<string>();
  const coll = await sendsColl();
  if (coll) {
    try {
      const rows = await coll
        .find({ ownerId, status: "sent" }, { projection: { to: 1 } })
        .toArray();
      for (const row of rows) {
        const to = String(row.to || "").trim().toLowerCase();
        if (to) out.add(to);
      }
      return out;
    } catch {
      /* fall through to memory */
    }
  }
  for (const s of memorySends) {
    if (s.ownerId !== ownerId || s.status !== "sent") continue;
    const to = s.to.trim().toLowerCase();
    if (to) out.add(to);
  }
  return out;
}

async function readRepliedRecipientSet(ownerId: string): Promise<Set<string>> {
  const out = new Set<string>();
  const coll = await repliesColl();
  if (coll) {
    try {
      const rows = await coll
        .find({ ownerId }, { projection: { recipient: 1, fromEmail: 1 } })
        .toArray();
      for (const row of rows) {
        const email = String(row.recipient || row.fromEmail || "").trim().toLowerCase();
        if (email) out.add(email);
      }
      return out;
    } catch {
      /* fall through to memory */
    }
  }
  for (const r of memoryReplies) {
    if (r.ownerId !== ownerId) continue;
    const email = String(r.recipient || r.fromEmail || "").trim().toLowerCase();
    if (email) out.add(email);
  }
  return out;
}

/**
 * Two copy-ready lists for an owner:
 *  - replied: everyone who replied.
 *  - sentNoReply: everyone marked as sent who did not reply.
 * Gmail has no seen/read status, so the second list is all sent recipients
 * minus the ones in the first list.
 * Cached for 5 minutes; pass force=true (manual sync) to recompute now.
 */
export async function scoutOutreachLists(ownerId: string, force = false): Promise<ScoutOutreachLists> {
  const cached = outreachListsCache.get(ownerId);
  if (!force && cached && Date.now() - cached.at < OUTREACH_LISTS_TTL_MS) return cached.lists;
  const [sent, replied] = await Promise.all([
    readSentRecipientSet(ownerId),
    readRepliedRecipientSet(ownerId),
  ]);
  const repliedList = [...replied].sort();
  const sentNoReplyList = [...sent].filter((e) => !replied.has(e)).sort();
  const lists: ScoutOutreachLists = {
    replied: repliedList,
    sentNoReply: sentNoReplyList,
    repliedCount: repliedList.length,
    sentCount: sent.size,
    updatedAt: new Date().toISOString(),
  };
  outreachListsCache.set(ownerId, { at: Date.now(), lists });
  return lists;
}

function gmailDateParam(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Copy-ready email lists for an arbitrary date range across all connected
 * Gmail accounts in Mega Scout. It does not use a campaign: it reads Gmail
 * sent mail and received mail in the time frame, takes the other party's
 * email address, and sorts every message by date (newest first).
 * The "received" list holds senders of incoming messages; the "sent" list
 * holds recipients of outgoing messages. "all" merges both by recent date.
 * Cached for 2 minutes; pass force=true to update now.
 */
export async function scoutDateLists(
  ownerId: string,
  from: string,
  to: string,
  force = false,
): Promise<ScoutDateLists> {
  const cacheKey = `${ownerId}:${from}:${to}`;
  const cached = dateListsCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.at < DATE_LISTS_TTL_MS) return cached.lists;
  const base: ScoutDateLists = {
    from,
    to,
    accountCount: 0,
    messages: [],
    received: [],
    sent: [],
    all: [],
    updatedAt: new Date().toISOString(),
  };
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toStartMs = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toStartMs)) {
    return { ...base, error: "Use valid dates in YYYY-MM-DD format." };
  }
  if (fromMs > toStartMs) {
    return { ...base, error: "The start date must be on or before the end date." };
  }
  if (toStartMs - fromMs > 366 * 24 * 60 * 60 * 1000) {
    return { ...base, error: "Choose a time frame of one year or less." };
  }
  const toEndMs = toStartMs + 24 * 60 * 60 * 1000;
  if (!composioConfigured()) {
    return { ...base, error: "Composio is not configured. Add COMPOSIO_API_KEY." };
  }
  const listed = await listAccounts(ownerId, "gmail");
  if (!listed.ok) {
    return { ...base, error: listed.error || "Could not list Gmail accounts." };
  }
  const byAlias = bestAccountsByAlias(listed.accounts);
  const accounts: { slot: number; accountId: string; email: string }[] = [];
  const seenEmails = new Set<string>();
  for (let i = 1; i <= 15; i++) {
    const acc = byAlias.get(`slot-${i}`);
    if (!acc?.id || !isActive(acc)) continue;
    const email = (((await fetchAccountEmail(acc.id)) || accountEmail(acc)) || "").trim().toLowerCase();
    if (email && seenEmails.has(email)) continue;
    if (email) seenEmails.add(email);
    accounts.push({ slot: i, accountId: acc.id, email });
  }
  if (!accounts.length) {
    return { ...base, error: "No connected Gmail account. Connect a slot in Mega Scout first." };
  }
  // Pad the Gmail date query by one day on each side and filter exact
  // timestamps below, so time-zone offsets do not drop messages.
  const qAfter = gmailDateParam(fromMs - 24 * 60 * 60 * 1000);
  const qBefore = gmailDateParam(toEndMs + 24 * 60 * 60 * 1000);
  const tasks: { acc: { slot: number; accountId: string; email: string }; direction: "sent" | "received" }[] = [];
  for (const acc of accounts) {
    tasks.push({ acc, direction: "sent" });
    tasks.push({ acc, direction: "received" });
  }
  const errors: string[] = [];
  const messages: ScoutDateMessage[] = [];
  const seenKeys = new Set<string>();
  await mapLimit(tasks, 4, async (task) => {
    const query =
      task.direction === "sent"
        ? `in:sent after:${qAfter} before:${qBefore}`
        : `-in:sent -in:drafts -in:spam -in:trash -in:chats after:${qAfter} before:${qBefore}`;
    const res = await executeTool(ownerId, task.acc.accountId, "GMAIL_FETCH_EMAILS", {
      query,
      max_results: 100,
      include_payload: false,
      verbose: false,
    });
    if (!res.ok) {
      errors.push(`Slot ${task.acc.slot}: ${res.error || "Gmail read failed"}`);
      return;
    }
    const own = task.acc.email;
    for (const msg of asMessages(res.data)) {
      const ts = asDate(
        pickField(msg, [
          "messageTimestamp",
          "message_timestamp",
          "internalDate",
          "internal_date",
          "timestamp",
          "date",
          "receivedAt",
          "received_at",
        ]),
      );
      const atMs = ts.getTime();
      if (atMs < fromMs || atMs >= toEndMs) continue;
      const subject = String(pickField(msg, ["subject", "subject_line"]) ?? "").trim();
      const threadId = String(
        pickField(msg, ["threadId", "thread_id", "threadId_ref", "messageThreadId"]) ?? "",
      ).trim();
      const rawId = String(
        pickField(msg, ["messageId", "message_id", "id", "gmail_message_id"]) ?? "",
      ).trim();
      const messageId =
        rawId ||
        createHash("sha1")
          .update(`${threadId}|${atMs}|${subject}|${task.direction}`)
          .digest("hex");
      const add = (email: string, name: string) => {
        const e = email.trim().toLowerCase();
        if (!e || (own && e === own)) return;
        const key = `${task.direction}:${messageId}:${e}`;
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
        messages.push({
          id: key,
          direction: task.direction,
          email: e,
          name: name || "",
          subject,
          at: ts.toISOString(),
          slot: task.acc.slot,
          accountEmail: task.acc.email,
        });
      };
      if (task.direction === "sent") {
        const rawTo =
          pickField(msg, [
            "to",
            "recipient",
            "recipients",
            "to_addresses",
            "to_emails",
            "recipient_email",
            "recipient_emails",
          ]) ?? headerValue(msg, "to");
        for (const p of parseAddressList(rawTo)) add(p.email, p.name);
      } else {
        const rawFrom =
          pickField(msg, ["sender", "from", "from_email", "sender_email", "fromAddress"]) ??
          headerValue(msg, "from");
        const sender = parseAddress(rawFrom);
        if (!sender.email) continue;
        if (own && sender.email === own) continue;
        if (isAutomatedReply(sender.email, subject)) continue;
        add(sender.email, sender.name);
      }
    }
  });
  messages.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const sentSeen = new Set<string>();
  const receivedSeen = new Set<string>();
  const allSeen = new Set<string>();
  const sent: string[] = [];
  const received: string[] = [];
  const all: string[] = [];
  for (const m of messages) {
    if (m.direction === "sent" && !sentSeen.has(m.email)) {
      sentSeen.add(m.email);
      sent.push(m.email);
    }
    if (m.direction === "received" && !receivedSeen.has(m.email)) {
      receivedSeen.add(m.email);
      received.push(m.email);
    }
    if (!allSeen.has(m.email)) {
      allSeen.add(m.email);
      all.push(m.email);
    }
  }
  const lists: ScoutDateLists = {
    from,
    to,
    accountCount: accounts.length,
    messages,
    received,
    sent,
    all,
    updatedAt: new Date().toISOString(),
    error: errors.length ? errors.join(" · ") : undefined,
  };
  dateListsCache.set(cacheKey, { at: Date.now(), lists });
  return lists;
}

async function listRawAccounts(userId: string): Promise<ConnectedAccount[]> {
  const qs = new URLSearchParams();
  qs.set("toolkit_slugs", "gmail");
  qs.set("user_ids", userId);
  qs.set("limit", "100");
  const res = await composio(`/connected_accounts?${qs.toString()}`);
  if (!res.ok) throw new Error(res.error || "Could not list connected Gmail accounts.");
  return accountList(res.json);
}

async function deleteConnectedAccount(acc: ConnectedAccount): Promise<boolean> {
  if (!acc.id) return true;
  const id = encodeURIComponent(acc.id);
  let res = await composio(`/connected_accounts/${id}?revoke_on_delete=true`, { method: "DELETE" });
  if (!res.ok && res.status !== 404) {
    res = await composio(`/connected_accounts/${id}`, { method: "DELETE" });
  }
  return res.ok || res.status === 404;
}

/**
 * One-time repair for afeni1@gmail.com's Mega Scout connections:
 * 1. Remove the Gmail accounts currently under afeni1's own Composio user.
 * 2. Point afeni1@gmail.com at the legacy scout user that holds his Gmail accounts.
 * 3. Move the scout history/settings/campaign records to afeni1@gmail.com.
 */
export async function migrateScoutOwnerOnce(): Promise<void> {
  if (!composioConfigured()) return;
  const client = await getClient();
  if (!client) return;
  try {
    const mdb = client.db(process.env.MONGODB_DB || "genspark");
    const meta = mdb.collection<{ id: string; done?: boolean; claimAt?: string; result?: unknown }>("meta");
    const existing = await meta.findOne({ id: "scout_migration_v1" });
    if (existing?.done) return;
    const nowIso = new Date().toISOString();
    const stale = new Date(Date.now() - 5 * 60_000).toISOString();
    if (existing?.claimAt && existing.claimAt > stale) return;
    await meta.updateOne(
      { id: "scout_migration_v1" },
      { $set: { id: "scout_migration_v1", done: false, claimAt: nowIso } },
      { upsert: true },
    );

    const currentUserId = `scout-${AFENI1_OWNER_ID}`;
    const legacyUserId = `scout-${LEGACY_SCOUT_OWNER_ID}`;

    // 1) Remove the accounts currently connected to afeni1's own user.
    const removed: string[] = [];
    try {
      const current = await listRawAccounts(currentUserId);
      for (const acc of current) {
        const em = acc.id ? (await fetchAccountEmail(acc.id)) || accountEmail(acc) : "";
        if (await deleteConnectedAccount(acc)) {
          if (em) removed.push(em.toLowerCase());
          if (acc.id) accountEmailCache.delete(acc.id);
        }
      }
    } catch (err) {
      console.warn("[scout-migration] cleanup", err instanceof Error ? err.message : String(err));
    }

    // 2) Move scout DB records from the legacy owner to afeni1@gmail.com.
    await mdb.collection("scout_campaigns").deleteMany({ ownerId: AFENI1_OWNER_ID, campaignId: "" });
    for (const name of [
      "scout_sends",
      "scout_replies",
      "scout_campaigns",
      "scout_settings",
      "scout_slot_limits",
    ]) {
      await mdb
        .collection(name)
        .updateMany({ ownerId: LEGACY_SCOUT_OWNER_ID }, { $set: { ownerId: AFENI1_OWNER_ID } });
    }

    // 3) Record the Gmail accounts that belong to afeni1@gmail.com now.
    const kept: string[] = [];
    try {
      const legacy = await listRawAccounts(legacyUserId);
      for (const acc of legacy) {
        const em = acc.id ? (await fetchAccountEmail(acc.id)) || accountEmail(acc) : "";
        if (em && !kept.includes(em.toLowerCase())) kept.push(em.toLowerCase());
      }
    } catch (err) {
      console.warn("[scout-migration] verify", err instanceof Error ? err.message : String(err));
    }

    await meta.updateOne(
      { id: "scout_migration_v1" },
      {
        $set: {
          id: "scout_migration_v1",
          done: true,
          at: nowIso,
          result: { removed, kept, afeni1OwnerId: AFENI1_OWNER_ID, legacyOwnerId: LEGACY_SCOUT_OWNER_ID },
        },
      },
      { upsert: true },
    );
    accountsCache.clear();
    accountEmailCache.clear();
  } catch (err) {
    console.warn("[scout-migration]", err instanceof Error ? err.message : String(err));
  }
}

export async function scoutStatus(ownerId: string, slotCount = 15): Promise<ScoutStatus> {
  const sends = await readSends(ownerId);
  const campaignDoc = await readCampaign(ownerId);
  const startOfToday = startOfTodayDate();
  const today = dayKey();
  const slotLimitDocs = await readSlotLimitDocs(ownerId);
  const todayLimitBySlot: Record<string, number> = {};
  for (let i = 1; i <= slotCount; i++) {
    todayLimitBySlot[String(i)] = effectiveSlotLimit(slotLimitDocs.get(i) || null, today);
  }
  const todayBySlot: Record<string, number> = {};
  const totalBySlot: Record<string, number> = {};
  const todayRecipients = new Set<string>();
  const overallRecipients = new Set<string>();
  const seenToday = new Set<string>();
  const seenOverall = new Set<string>();
  if (campaignDoc) {
    for (const r of campaignDoc.alreadySent || []) overallRecipients.add(r.toLowerCase());
  }
  for (const s of sends) {
    if (s.status !== "sent") continue;
    const to = s.to.toLowerCase();
    if (campaignDoc && s.campaignId !== campaignDoc.campaignId) continue;
    const overallKey = campaignDoc ? to : `${s.slot}:${to}`;
    if (!seenOverall.has(overallKey)) {
      seenOverall.add(overallKey);
      if (!campaignDoc) totalBySlot[String(s.slot)] = (totalBySlot[String(s.slot)] || 0) + 1;
    }
    overallRecipients.add(overallKey);
    if (s.at.getTime() >= startOfToday.getTime() && !seenToday.has(to)) {
      seenToday.add(to);
      todayRecipients.add(to);
      todayBySlot[String(s.slot)] = (todayBySlot[String(s.slot)] || 0) + 1;
    }
  }
  const todayTotal = todayRecipients.size;
  const overallTotal = overallRecipients.size;
  const log: ScoutLogRow[] = sends.slice(0, 40).map((s) => ({
    at: s.at.toISOString(),
    slot: s.slot,
    to: s.to,
    subject: s.subject,
    status: s.status,
    error: s.error,
  }));

  const configured = composioConfigured();
  const alerts = await alertsStatusFrom(ownerId);
  const slots: ScoutSlot[] = [];
  if (!configured) {
    for (let i = 1; i <= slotCount; i++) {
      slots.push({ slot: i, connected: false, alias: `slot-${i}`, accountId: "", status: "idle", email: "" });
    }
    return {
      configured: false,
      slots,
      todayTotal,
      overallTotal,
      todayBySlot,
      todayLimitBySlot,
      totalBySlot,
      log,
      newReplies: await countNewReplies(ownerId),
      replies: (await readReplies(ownerId)).map(publicReply),
      replyError: syncErrors.get(ownerId),
      alerts,
      campaign: publicCampaign(campaignDoc, sends),
      error: "Composio is not configured. Add COMPOSIO_API_KEY to connect Gmail accounts.",
    };
  }

  // Never block the status response on a slow reply sync.
  if (!activeSyncs.has(ownerId)) {
    const last = autoSyncAt.get(ownerId) || 0;
    if (Date.now() - last >= AUTO_SYNC_MS) void scoutSyncReplies(ownerId, false);
  }

  const listed = await listAccounts(ownerId, "gmail");
  const byAlias = bestAccountsByAlias(listed.accounts);
  const seenEmails = new Map<string, number>();
  for (let i = 1; i <= slotCount; i++) {
    const alias = `slot-${i}`;
    const acc = byAlias.get(alias);
    const connected = isActive(acc);
    const email = acc?.id ? (await fetchAccountEmail(acc.id)) || accountEmail(acc) : "";
    const emailKey = email.toLowerCase();
    let duplicateOf: number | undefined;
    if (connected && emailKey) {
      duplicateOf = seenEmails.get(emailKey);
      if (duplicateOf === undefined) seenEmails.set(emailKey, i);
    }
    slots.push({
      slot: i,
      connected,
      alias,
      accountId: acc?.id || "",
      status: String(acc?.status || "idle"),
      email,
      duplicateOf,
    });
  }

  const replies = (await readReplies(ownerId)).map(publicReply);
  const newReplies = await countNewReplies(ownerId);

  return {
    configured: true,
    slots,
    todayTotal,
    overallTotal,
    todayBySlot,
    todayLimitBySlot,
    totalBySlot,
    log,
    newReplies,
    replies,
    replyError: syncErrors.get(ownerId),
    alerts,
    campaign: publicCampaign(campaignDoc, sends),
    error: listed.ok ? undefined : listed.error,
  };
}

function publicReply(r: ReplyDoc): ScoutReply {
  return {
    id: r.messageId,
    recipient: r.recipient,
    fromName: r.fromName,
    fromEmail: r.fromEmail,
    subject: r.subject,
    snippet: r.snippet,
    receivedAt: r.receivedAt.toISOString(),
    slot: r.slot,
    accountEmail: r.accountEmail,
    threadId: r.threadId,
  };
}

export async function scoutDisconnectGmail(
  ownerId: string,
  slot: number,
): Promise<{ configured: boolean; disconnected?: boolean; error?: string }> {
  if (!composioConfigured()) {
    return {
      configured: false,
      error: "Composio is not configured. Add COMPOSIO_API_KEY (Render → Environment) first.",
    };
  }
  const alias = `slot-${slot}`;
  const listed = await listAccounts(ownerId, "gmail");
  if (!listed.ok) {
    return { configured: true, error: listed.error || "Could not list Gmail accounts." };
  }
  // Delete every Composio account under this slot alias, including failed
  // and expired leftovers, so a reconnect starts clean.
  const targets = listed.accounts.filter((a) => a.alias === alias && a.id);
  if (!targets.length) {
    return { configured: true, disconnected: true };
  }
  const errors: string[] = [];
  for (const acc of targets) {
    const id = encodeURIComponent(acc.id!);
    let res = await composio(`/connected_accounts/${id}?revoke_on_delete=true`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) {
      // A broken or expired Gmail token can fail the revoke step. Still remove
      // the Composio account so the slot can be reconnected.
      res = await composio(`/connected_accounts/${id}`, { method: "DELETE" });
    }
    if (res.ok || res.status === 404) accountEmailCache.delete(acc.id!);
    else errors.push(res.error || "Could not disconnect that Gmail account.");
  }
  if (errors.length) return { configured: true, error: errors[0] };
  return { configured: true, disconnected: true };
}

export async function scoutConnectGmail(
  ownerId: string,
  slot: number,
): Promise<{ configured: boolean; connected?: boolean; url?: string; error?: string }> {
  if (!composioConfigured()) {
    return {
      configured: false,
      error: "Composio is not configured. Add COMPOSIO_API_KEY (Render → Environment) first.",
    };
  }
  const alias = `slot-${slot}`;
  const userId = userFor(ownerId);

  const listed = await listAccounts(ownerId, "gmail");
  if (listed.ok) {
    const existing = bestAccountsByAlias(listed.accounts).get(alias);
    if (isActive(existing)) {
      return { configured: true, connected: true };
    }
  }

  // Preferred path: tool-router session with multi-account enabled.
  const session = await composio("/tool_router/session", {
    method: "POST",
    body: {
      user_id: userId,
      toolkits: { enable: ["gmail"] },
      multi_account: { enable: true },
    },
  });
  if (session.ok) {
    const sid =
      (typeof session.json.session_id === "string" && session.json.session_id) ||
      (typeof session.json.id === "string" && session.json.id) ||
      "";
    if (sid) {
      const link = await composio(`/tool_router/session/${encodeURIComponent(sid)}/link`, {
        method: "POST",
        body: { toolkit: "gmail", alias },
      });
      if (link.ok) {
        const url =
          (typeof link.json.redirect_url === "string" && link.json.redirect_url) ||
          (typeof link.json.url === "string" && link.json.url) ||
          "";
        if (url) return { configured: true, url };
        return { configured: true, error: "Composio returned no Gmail sign-in link." };
      }
      return { configured: true, error: link.error || "Could not create the Gmail link." };
    }
  }

  // Fallback: auth config + connected account link.
  const cfg = await ensureAuthConfig("gmail", "Gmail");
  if (!cfg.ok || !cfg.id) {
    return {
      configured: true,
      error: session.error || cfg.error || "No Gmail auth config in Composio. Enable the Gmail toolkit in your Composio project.",
    };
  }
  const authConfigId = cfg.id;
  const link = await composio("/connected_accounts/link", {
    method: "POST",
    body: { auth_config_id: authConfigId, user_id: userId, alias },
  });
  if (!link.ok) return { configured: true, error: link.error || "Could not create the Gmail link." };
  const url =
    (typeof link.json.redirect_url === "string" && link.json.redirect_url) ||
    (typeof link.json.url === "string" && link.json.url) ||
    "";
  return url ? { configured: true, url } : { configured: true, error: "Composio returned no Gmail sign-in link." };
}

const SCOUT_GENERIC_EMAIL_LOCALS = new Set([
  "info", "contact", "support", "admin", "administrator", "sales", "hello",
  "team", "office", "mail", "webmaster", "postmaster", "noreply", "no-reply",
  "notifications", "notification", "marketing", "billing", "accounts", "account",
  "help", "enquiries", "enquiry", "inquiry", "inquiries",
]);

function scoutNameForEmail(email: string, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const local = (email.split("@")[0] || "").trim();
  const lower = local.toLowerCase();
  if (!local || SCOUT_GENERIC_EMAIL_LOCALS.has(lower)) return "there";
  const parts = local.split(/[._-]/).map((p) => p.replace(/\d+$/g, "").trim()).filter(Boolean);
  if (parts.length === 0) return "there";
  const cleaned = parts.map((p) => p.toLowerCase());
  if (cleaned.some((p) => !/^[a-z]{2,}$/i.test(p))) return "there";
  if (cleaned.length === 1) {
    return cleaned[0].charAt(0).toUpperCase() + cleaned[0].slice(1);
  }
  return cleaned.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(" ");
}

function applyScoutPlaceholders(text: string, to: string, toName?: string): string {
  const name = scoutNameForEmail(to, toName);
  return text
    .replaceAll("{{email}}", to)
    .replace(/\{\{\s*name\s*\}\}/gi, name)
    .replace(/\{\s*name\s*\}/gi, name);
}

export async function scoutSendEmail(input: {
  ownerId: string;
  slot: number;
  to: string;
  subject: string;
  body: string;
  toName?: string;
  campaignId?: string;
}): Promise<{
  ok: boolean;
  error?: string;
  accountId?: string;
  limitReached?: boolean;
  gmailLimit?: boolean;
  authError?: boolean;
  dailyLimit?: number;
  resetsAt?: string;
}> {
  if (!composioConfigured()) {
    return { ok: false, error: "Composio is not configured. Add COMPOSIO_API_KEY first." };
  }
  const todayKey = `${input.ownerId}:${input.slot}:${dayKey()}`;
  let cachedToday = sentTodayCache.get(todayKey);
  if (!cachedToday || Date.now() - cachedToday.at > 20_000) {
    cachedToday = { at: Date.now(), count: await countSlotSentToday(input.ownerId, input.slot) };
    sentTodayCache.set(todayKey, cachedToday);
  }
  const sentToday = cachedToday.count;
  const dailyLimit = await resolveSlotDailyLimit(input.ownerId, input.slot);
  if (sentToday >= dailyLimit) {
    const resetsAt = nextResetDate();
    return {
      ok: false,
      limitReached: true,
      dailyLimit,
      resetsAt: resetsAt.toISOString(),
      error: `Slot ${input.slot} reached its daily limit of ${dailyLimit} emails. It resumes after ${resetsAt.toISOString()}.`,
    };
  }
  const to = input.to.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return { ok: false, error: "Invalid recipient email address." };
  }
  const finalSubject = applyScoutPlaceholders(input.subject, to, input.toName);
  const finalBody = applyScoutPlaceholders(input.body, to, input.toName);
  const listed = await listAccounts(input.ownerId, "gmail");
  if (!listed.ok) return { ok: false, error: listed.error || "Could not list Gmail accounts." };
  const acc = bestAccountsByAlias(listed.accounts).get(`slot-${input.slot}`);
  if (!acc || !acc.id || !isActive(acc)) {
    return { ok: false, error: `Slot ${input.slot} has no connected Gmail account.` };
  }
  const fromEmail = (await fetchAccountEmail(acc.id)) || accountEmail(acc);
  const res = await executeTool(input.ownerId, acc.id, "GMAIL_SEND_EMAIL", {
    recipient_email: to,
    subject: finalSubject,
    body: finalBody,
  });
  const failed = !res.ok;
  const errText = failed ? res.error || "Gmail send failed" : undefined;
  const threadId = failed
    ? ""
    : deepString(res.data, ["threadId", "thread_id", "messageThreadId"]);
  await recordSend({
    ownerId: input.ownerId,
    slot: input.slot,
    to,
    subject: finalSubject,
    status: failed ? "failed" : "sent",
    error: errText ? String(errText).slice(0, 300) : undefined,
    threadId: threadId || undefined,
    fromEmail: fromEmail || undefined,
    campaignId: input.campaignId,
    at: new Date(),
  });
  outreachListsCache.delete(input.ownerId);
  if (!failed) {
    sentTodayCache.set(todayKey, { at: Date.now(), count: sentToday + 1 });
  }
  if (failed && isGmailLimitError(errText || "")) {
    // Gmail itself stopped this slot before the 250 cap. Pause the slot and
    // lock its daily limit to the sends it completed today. The limit rises
    // by one each new day and falls back here if Gmail blocks again.
    const newLimit = await recordGmailLimitHit(input.ownerId, input.slot, sentToday);
    const resetsAt = nextResetDate();
    return {
      ok: false,
      limitReached: true,
      gmailLimit: true,
      dailyLimit: newLimit,
      resetsAt: resetsAt.toISOString(),
      accountId: acc.id,
      error: `Gmail's sending limit was reached on slot ${input.slot} after ${sentToday} sends today. The slot paused and its daily limit is now ${newLimit}. It resumes after ${resetsAt.toISOString()}.`,
    };
  }
  if (failed && isGmailAuthError(errText || "")) {
    return { ok: false, error: errText, accountId: acc.id, authError: true };
  }
  if (failed) return { ok: false, error: errText, accountId: acc.id };
  return { ok: true, accountId: acc.id, dailyLimit };
}

function parseScoutEmails(raw: string): string[] {
  const found = raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of found) {
    const k = e.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

function scoutNamesFromRaw(raw: string): Record<string, string> {
  const map: Record<string, string> = {};
  const re = /([^\n<>]+?)\s*<([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const name = m[1].trim().replace(/^['"]|['"]$/g, "").trim();
    if (name) map[m[2].toLowerCase()] = name;
  }
  return map;
}

function normalizeCampaign(row: CampaignDoc): CampaignDoc {
  return {
    ownerId: String(row.ownerId || ""),
    campaignId: String(row.campaignId || ""),
    rawText: String(row.rawText || ""),
    recipients: Array.isArray(row.recipients) ? row.recipients.map((r) => String(r)) : [],
    alreadySent: Array.isArray(row.alreadySent) ? row.alreadySent.map((r) => String(r)) : [],
    names: row.names && typeof row.names === "object" ? row.names : {},
    subject: String(row.subject || ""),
    body: String(row.body || ""),
    speedSeconds: 1,
    status: row.status === "running" || row.status === "stopped" || row.status === "done" ? row.status : "idle",
    startedAt: row.startedAt ? asDate(row.startedAt) : undefined,
    updatedAt: row.updatedAt ? asDate(row.updatedAt) : new Date(),
    completedAt: row.completedAt ? asDate(row.completedAt) : undefined,
    waitingUntil: row.waitingUntil ? asDate(row.waitingUntil) : undefined,
    lastError: typeof row.lastError === "string" ? row.lastError : undefined,
    slotState: row.slotState && typeof row.slotState === "object" ? row.slotState : {},
  };
}

async function readCampaign(ownerId: string): Promise<CampaignDoc | null> {
  const coll = await campaignsColl();
  if (coll) {
    try {
      const row = await coll.findOne({ ownerId });
      if (row) return normalizeCampaign(row);
    } catch {
      /* fall through to memory */
    }
  }
  return memoryCampaigns.get(ownerId) || null;
}

async function saveCampaign(doc: CampaignDoc): Promise<void> {
  memoryCampaigns.set(doc.ownerId, doc);
  const coll = await campaignsColl();
  if (coll) {
    try {
      await coll.updateOne({ ownerId: doc.ownerId }, { $set: doc }, { upsert: true });
    } catch {
      /* memory copy still holds it */
    }
  }
}

async function listRunningCampaigns(): Promise<CampaignDoc[]> {
  const coll = await campaignsColl();
  if (coll) {
    try {
      const rows = await coll.find({ status: "running" }).limit(50).toArray();
      return rows.map(normalizeCampaign);
    } catch {
      /* fall through to memory */
    }
  }
  return [...memoryCampaigns.values()].filter((c) => c.status === "running");
}

function publicCampaign(doc: CampaignDoc | null, sends: SendDoc[]): ScoutCampaign | undefined {
  if (!doc) return undefined;
  const cs = sends.filter((s) => s.campaignId === doc.campaignId);
  const delivered = new Set<string>(doc.alreadySent || []);
  const failures = new Map<string, number>();
  const retryBlocked = new Set<string>();
  for (const s of cs) {
    if (s.status === "sent") {
      delivered.add(s.to);
      continue;
    }
    if (isGmailLimitError(s.error || "")) continue;
    const n = (failures.get(s.to) || 0) + 1;
    failures.set(s.to, n);
    if (n >= 3) retryBlocked.add(s.to);
  }
  const recipientSet = new Set(doc.recipients);
  const sent = doc.recipients.filter((r) => delivered.has(r)).length;
  const failed = doc.recipients.filter((r) => !delivered.has(r) && retryBlocked.has(r)).length;
  const pendingCount = doc.recipients.length - sent - failed;
  return {
    campaignId: doc.campaignId,
    rawText: doc.rawText,
    subject: doc.subject,
    body: doc.body,
    speedSeconds: doc.speedSeconds,
    status: doc.status,
    total: doc.recipients.length,
    sent,
    failed,
    pending: pendingCount,
    startedAt: doc.startedAt?.toISOString(),
    updatedAt: doc.updatedAt?.toISOString(),
    completedAt: doc.completedAt?.toISOString(),
    waitingUntil: doc.waitingUntil?.toISOString(),
    lastError: doc.lastError,
  };
}

const slotNumberCache = new Map<string, { at: number; slots: number[] }>();

async function activeSlotNumbers(ownerId: string): Promise<number[]> {
  const cached = slotNumberCache.get(ownerId);
  if (cached && Date.now() - cached.at < 8_000) return cached.slots;
  const listed = await listAccounts(ownerId, "gmail");
  if (!listed.ok) return cached?.slots || [];
  const byAlias = bestAccountsByAlias(listed.accounts);
  const slots: number[] = [];
  const seenEmails = new Set<string>();
  for (let i = 1; i <= 15; i++) {
    const acc = byAlias.get(`slot-${i}`);
    if (!isActive(acc)) continue;
    const email = ((acc?.id ? await fetchAccountEmail(acc.id) : "") || accountEmail(acc || {})).toLowerCase();
    if (email) {
      // Never send from the same Gmail mailbox on two slots at once.
      if (seenEmails.has(email)) continue;
      seenEmails.add(email);
    }
    slots.push(i);
  }
  slotNumberCache.set(ownerId, { at: Date.now(), slots });
  return slots;
}

async function readCampaignAttempts(
  ownerId: string,
  campaignId: string,
): Promise<{ to: string; status: "sent" | "failed"; error?: string }[]> {
  const coll = await sendsColl();
  if (coll) {
    try {
      const rows = await coll.find({ ownerId, campaignId }).toArray();
      return rows.map((r) => ({
        to: String(r.to || ""),
        status: r.status === "failed" ? "failed" : "sent",
        error: typeof r.error === "string" ? r.error : undefined,
      }));
    } catch {
      /* fall through to memory */
    }
  }
  return memorySends
    .filter((s) => s.ownerId === ownerId && s.campaignId === campaignId)
    .map((s) => ({ to: s.to, status: s.status, error: s.error }));
}

async function readPreviouslySent(ownerId: string, recipients: string[]): Promise<string[]> {
  if (!recipients.length) return [];
  const wanted = new Set(recipients);
  const coll = await sendsColl();
  if (coll) {
    try {
      const rows = await coll
        .find({ ownerId, status: "sent", to: { $in: recipients } }, { projection: { to: 1 } })
        .toArray();
      const out = new Set<string>();
      for (const row of rows) {
        const to = String(row.to || "");
        if (wanted.has(to)) out.add(to);
      }
      return [...out];
    } catch {
      /* fall through to memory */
    }
  }
  const out = new Set<string>();
  for (const s of memorySends) {
    if (s.ownerId === ownerId && s.status === "sent" && wanted.has(s.to)) out.add(s.to);
  }
  return [...out];
}

async function acquireCampaignLock(ownerId: string, ttlMs = 120_000): Promise<string | null> {
  const client = await getClient();
  if (!client) return "mem";
  try {
    const col = client.db(process.env.MONGODB_DB || "genspark").collection("processor_locks");
    const key = `scout-campaign-${ownerId}`;
    const now = Date.now();
    const token = `${now}-${Math.random().toString(36).slice(2, 10)}`;
    const expiresAt = new Date(now + ttlMs).toISOString();
    const at = new Date(now).toISOString();
    // Take over an expired lock atomically, otherwise insert a fresh one.
    const upd = await col.updateOne(
      { key, expiresAt: { $lte: at } },
      { $set: { token, expiresAt, at } },
    );
    if (upd.modifiedCount === 1) return token;
    const cur = await col.findOne({ key });
    if (cur) return null;
    try {
      await col.insertOne({ key, token, expiresAt, at });
      return token;
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

async function renewCampaignLock(ownerId: string, token: string, ttlMs = 120_000): Promise<void> {
  const client = await getClient();
  if (!client || token === "mem") return;
  try {
    const col = client.db(process.env.MONGODB_DB || "genspark").collection("processor_locks");
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    await col.updateOne({ key: `scout-campaign-${ownerId}`, token }, { $set: { expiresAt } });
  } catch {
    /* lock keeps its shorter expiry */
  }
}

async function releaseCampaignLock(ownerId: string, token: string): Promise<void> {
  const client = await getClient();
  if (!client || token === "mem") return;
  try {
    const col = client.db(process.env.MONGODB_DB || "genspark").collection("processor_locks");
    await col.deleteOne({ key: `scout-campaign-${ownerId}`, token });
  } catch {
    /* lock expires on its own */
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let lastScoutKeepAlive = 0;
async function maybeScoutKeepAlive(): Promise<void> {
  if (Date.now() - lastScoutKeepAlive < 10 * 60_000) return;
  lastScoutKeepAlive = Date.now();
  const base = (process.env.RENDER_EXTERNAL_URL || process.env.WAKE_URL || "https://genspark-ai.pages.dev")
    .trim()
    .replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) return;
  try {
    await fetch(`${base}/api/scout-ping`, { method: "GET", signal: AbortSignal.timeout(10_000) });
  } catch {
    /* best effort */
  }
}

async function processScoutCampaign(doc: CampaignDoc, lockToken = "mem"): Promise<void> {
  if (doc.status !== "running") return;
  const slots = await activeSlotNumbers(doc.ownerId);
  if (!slots.length) {
    doc.lastError = "No connected Gmail slot. Connect one to continue.";
    doc.updatedAt = new Date();
    await saveCampaign(doc);
    return;
  }
  const attempts = await readCampaignAttempts(doc.ownerId, doc.campaignId);
  // Only delivered recipients are final. Sends blocked by a sending limit are
  // always retried; other failures retire after a few tries.
  const retryBlocked = new Set<string>();
  const failureCounts = new Map<string, number>();
  const delivered = new Set<string>(doc.alreadySent || []);
  for (const a of attempts) {
    if (a.status === "sent") {
      delivered.add(a.to);
      continue;
    }
    if (isGmailLimitError(a.error || "")) continue;
    const n = (failureCounts.get(a.to) || 0) + 1;
    failureCounts.set(a.to, n);
    if (n >= 3) retryBlocked.add(a.to);
  }
  const attempted = new Set([...delivered, ...retryBlocked]);
  const pending = doc.recipients.filter((r) => !attempted.has(r));
  if (!pending.length) {
    doc.status = "done";
    doc.completedAt = new Date();
    doc.waitingUntil = undefined;
    doc.updatedAt = new Date();
    await saveCampaign(doc);
    return;
  }
  const queue = pending.slice();
  // Keep one worker loop alive for a long window so sends never stop at a
  // short cycle boundary. A slot that is paused for a long time (daily limit)
  // exits its own worker; the campaign lock is renewed while running.
  // Cloudflare has a 30s request window and 50 external fetches per request
  // on the free plan: send a bounded batch, then let the next tick continue.
  const cfRuntime = isCloudflareRuntime();
  const deadline = Date.now() + (cfRuntime ? 20_000 : 10 * 60_000);
  const maxSends = cfRuntime ? 35 : Number.MAX_SAFE_INTEGER;
  let sendsStarted = 0;
  const bouncePaused = new Set<number>();
  const lastBounceCheck = new Map<number, number>();
  const stop = { flag: false };
  // Each slot runs its own worker. Slots never wait for each other, so every
  // slot sends about 1 email per second independently.
  const slotWorker = async (slot: number) => {
    const key = String(slot);
    while (!stop.flag && Date.now() < deadline) {
      const st = doc.slotState[key] || {};
      const now = Date.now();
      const waitUntil = Math.max(Number(st.waitingUntil || 0), Number(st.nextAt || 0));
      if (waitUntil > now) {
        // A short pace wait stays in the loop. A long pause (daily limit or
        // Gmail limit until reset) lets this slot worker exit.
        if (waitUntil - now > 60_000) break;
        await sleepMs(Math.min(500, waitUntil - now, Math.max(1, deadline - now)));
        continue;
      }
      if (bouncePaused.has(slot)) {
        await sleepMs(200);
        continue;
      }
      if (!queue.length) break;
      // Check the inbox for Gmail limit bounces in the background so it
      // never slows the 1-email-per-second-per-slot pace.
      if (!cfRuntime && now - (lastBounceCheck.get(slot) || 0) >= 30_000) {
        lastBounceCheck.set(slot, now);
        void checkSlotBounces(doc.ownerId, slot).then((bounce) => {
          if (!bounce.limitHit) return;
          bouncePaused.add(slot);
          const until = nextResetDate().getTime();
          doc.slotState[key] = { nextAt: until, waitingUntil: until, lastTo: doc.slotState[key]?.lastTo };
        }).catch(() => {});
      }
      const to = queue.shift();
      if (!to) break;
      // Never send the same recipient twice: the queue excludes everyone
      // who already has a successful send in this campaign.
      if (delivered.has(to)) continue;
      if (sendsStarted >= maxSends) break;
      sendsStarted += 1;
      const startedAt = Date.now();
      const res = await scoutSendEmail({
        ownerId: doc.ownerId,
        slot,
        to,
        subject: doc.subject,
        body: doc.body,
        toName: doc.names[to] || undefined,
        campaignId: doc.campaignId,
      });
      if (res.limitReached) {
        queue.unshift(to);
        const until = res.resetsAt ? new Date(res.resetsAt).getTime() : Date.now() + 24 * 60 * 60 * 1000;
        doc.slotState[key] = { nextAt: until, waitingUntil: until, lastTo: to };
        continue;
      }
      if (res.authError) {
        // Gmail login is invalid: pause this slot for a while instead of
        // retrying every tick. The user needs to reconnect this slot.
        queue.unshift(to);
        const until = Date.now() + 30 * 60_000;
        doc.slotState[key] = { nextAt: until, waitingUntil: until, lastTo: to };
        doc.lastError = `Slot ${slot}: Gmail login is invalid. Disconnect and reconnect this slot.`;
        continue;
      }
      if (!res.ok && /fetch failed|ECONNRESET|ETIMEDOUT|socket|network/i.test(res.error || "")) {
        // Temporary network error: put the recipient back and retry soon.
        queue.unshift(to);
        doc.slotState[key] = { nextAt: Date.now() + 1000, lastTo: doc.slotState[key]?.lastTo };
        doc.lastError = res.error || "Send failed";
        continue;
      }
      if (res.ok) {
        delivered.add(to);
        if (doc.lastError && /fetch failed|ECONNRESET|ETIMEDOUT|network/i.test(doc.lastError)) {
          doc.lastError = undefined;
        }
      }
      // Pace from the start of the send: 1 email per second per slot.
      const delay = Math.max(1, doc.speedSeconds) * 1000;
      doc.slotState[key] = { nextAt: startedAt + delay, lastTo: to };
      if (!res.ok) doc.lastError = res.error || "Send failed";
    }
  };
  let lastRenew = Date.now();
  const monitor = (async () => {
    while (!stop.flag && Date.now() < deadline) {
      await sleepMs(5000);
      if (stop.flag) break;
      if (Date.now() - lastRenew >= 30_000) {
        lastRenew = Date.now();
        await renewCampaignLock(doc.ownerId, lockToken);
      }
      const fresh = await readCampaign(doc.ownerId);
      if (!fresh || fresh.status !== "running") {
        stop.flag = true;
        break;
      }
      doc.updatedAt = new Date();
      await saveCampaign(doc);
    }
  })();
  await Promise.all(slots.map((slot) => slotWorker(slot)));
  stop.flag = true;
  await monitor;
  const remaining = doc.recipients.filter((r) => !delivered.has(r) && !retryBlocked.has(r));
  const slotTimes = slots.map((slot) => {
    const st = doc.slotState[String(slot)] || {};
    return Number(st.waitingUntil || 0);
  });
  const allWaiting = slotTimes.every((t) => t > Date.now());
  const minWaiting = Math.min(...slotTimes);
  if (!remaining.length) {
    doc.status = "done";
    doc.completedAt = new Date();
    doc.waitingUntil = undefined;
  } else if (allWaiting && Number.isFinite(minWaiting)) {
    doc.waitingUntil = new Date(minWaiting);
  } else {
    doc.waitingUntil = undefined;
  }
  doc.updatedAt = new Date();
  await saveCampaign(doc);
}

let scoutTickRunning = false;

export async function runScoutCampaigns(): Promise<void> {
  if (scoutTickRunning) return;
  scoutTickRunning = true;
  try {
    void migrateScoutOwnerOnce().catch(() => {});
    const docs = await listRunningCampaigns();
    if (!docs.length) return;
    for (const doc of docs) {
      const lock = await acquireCampaignLock(doc.ownerId);
      if (!lock) continue;
      try {
        await processScoutCampaign(doc, lock);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[scout-campaign]", msg.slice(0, 180));
      } finally {
        await releaseCampaignLock(doc.ownerId, lock);
      }
    }
    void maybeScoutKeepAlive().catch(() => {});
  } finally {
    scoutTickRunning = false;
  }
}

export async function scoutSaveCampaign(
  ownerId: string,
  input: { rawText?: string; subject?: string; body?: string; speedSeconds?: number },
): Promise<{ ok: boolean }> {
  const existing = await readCampaign(ownerId);
  const doc: CampaignDoc = existing || {
    ownerId,
    campaignId: "",
    rawText: "",
    recipients: [],
    names: {},
    subject: "",
    body: "",
    speedSeconds: 1,
    status: "idle",
    updatedAt: new Date(),
    slotState: {},
  };
  if (input.rawText !== undefined) doc.rawText = String(input.rawText).slice(0, 500_000);
  if (input.subject !== undefined) doc.subject = String(input.subject).slice(0, 300);
  if (input.body !== undefined) doc.body = String(input.body).slice(0, 20_000);
  // Sending pace is fixed at 1 email per second per slot.
  doc.speedSeconds = 1;
  doc.updatedAt = new Date();
  await saveCampaign(doc);
  return { ok: true };
}

export async function scoutStartCampaign(
  ownerId: string,
  input: { rawText: string; subject: string; body: string; speedSeconds: number },
): Promise<{ ok: boolean; error?: string }> {
  if (!composioConfigured()) {
    return { ok: false, error: "Composio is not configured. Add COMPOSIO_API_KEY first." };
  }
  const recipients = parseScoutEmails(input.rawText || "");
  if (!recipients.length) return { ok: false, error: "Upload or paste recipient emails first." };
  const existing = await readCampaign(ownerId);
  const sameRecipients =
    Boolean(existing) &&
    existing!.recipients.length === recipients.length &&
    existing!.recipients.every((r, i) => r === recipients[i]);
  const continuing = Boolean(existing && existing.campaignId && sameRecipients && existing.status !== "done");
  const campaignId = continuing
    ? existing!.campaignId
    : `sc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const alreadySent = continuing
    ? existing!.alreadySent || []
    : await readPreviouslySent(ownerId, recipients);
  const doc: CampaignDoc = {
    ownerId,
    campaignId,
    rawText: String(input.rawText || "").slice(0, 500_000),
    recipients,
    alreadySent,
    names: scoutNamesFromRaw(input.rawText || ""),
    subject: String(input.subject || "").slice(0, 300),
    body: String(input.body || "").slice(0, 20_000),
    speedSeconds: 1,
    status: "running",
    startedAt: continuing ? existing!.startedAt || new Date() : new Date(),
    updatedAt: new Date(),
    completedAt: undefined,
    waitingUntil: undefined,
    lastError: undefined,
    slotState: {},
  };
  await saveCampaign(doc);
  void runScoutCampaigns().catch(() => {});
  return { ok: true };
}

export async function scoutStopCampaign(ownerId: string): Promise<{ ok: boolean }> {
  const existing = await readCampaign(ownerId);
  if (!existing) return { ok: true };
  if (existing.status !== "done") existing.status = "stopped";
  existing.updatedAt = new Date();
  await saveCampaign(existing);
  return { ok: true };
}
