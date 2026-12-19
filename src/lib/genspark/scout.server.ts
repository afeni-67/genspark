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
 * WhatsApp alerts use Composio's WhatsApp toolkit (WhatsApp Business API).
 * They are optional: when a destination number is saved, new replies trigger
 * one WhatsApp text message from the connected business number.
 */
import { createHash } from "node:crypto";
import { MongoClient } from "mongodb";

const COMPOSIO_BASE = "https://backend.composio.dev/api/v3.1";
const AUTO_SYNC_MS = 60_000;
const REPLY_SYNC_DAYS = 60;

export type ScoutSlot = {
  slot: number;
  connected: boolean;
  alias: string;
  accountId: string;
  status: string;
  email: string;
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

export type ScoutWhatsappStatus = {
  configured: boolean;
  connected: boolean;
  accountId: string;
  status: string;
  toNumber: string;
  phoneNumberId: string;
  lastAlertAt: string;
  lastAlertError: string;
};

export type ScoutStatus = {
  configured: boolean;
  slots: ScoutSlot[];
  todayTotal: number;
  overallTotal: number;
  todayBySlot: Record<string, number>;
  totalBySlot: Record<string, number>;
  log: ScoutLogRow[];
  newReplies: number;
  replies: ScoutReply[];
  replyError?: string;
  whatsapp: ScoutWhatsappStatus;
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
  at: Date;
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
  toNumber?: string;
  phoneNumberId?: string;
  lastAlertAt?: Date;
  lastAlertError?: string;
  updatedAt?: Date;
};

const memorySends: SendDoc[] = [];
const memoryReplies: ReplyDoc[] = [];
const memorySettings = new Map<string, SettingsDoc>();

let clientPromise: Promise<MongoClient | null> | null = null;
let clientUri = "";
let replyIndexReady: Promise<unknown> | null = null;

async function getClient(): Promise<MongoClient | null> {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) return null;
  try {
    if (!clientPromise || clientUri !== uri) {
      clientUri = uri;
      replyIndexReady = null;
      clientPromise = new MongoClient(uri, {
        serverSelectionTimeoutMS: 6000,
        connectTimeoutMS: 6000,
      })
        .connect()
        .then((c) => c)
        .catch(() => null);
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
          toNumber: typeof doc.toNumber === "string" ? doc.toNumber : undefined,
          phoneNumberId: typeof doc.phoneNumberId === "string" ? doc.phoneNumberId : undefined,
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
  const clean = (ownerId || "public").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "public";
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
  try {
    const res = await fetch(`${COMPOSIO_BASE}${path}`, {
      method: init.method || "GET",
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
      return { ok: false, status: res.status, json, error: msg };
    }
    return { ok: true, status: res.status, json };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      json: {},
      error: err instanceof Error ? err.message : "Composio request failed",
    };
  }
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

async function listAccounts(
  ownerId: string,
  toolkitSlug: string,
): Promise<{ ok: boolean; accounts: ConnectedAccount[]; error?: string }> {
  const userId = userFor(ownerId);
  const qs = new URLSearchParams();
  qs.set("toolkit_slugs", toolkitSlug);
  qs.set("user_ids", userId);
  qs.set("limit", "50");
  const res = await composio(`/connected_accounts?${qs.toString()}`);
  if (!res.ok) return { ok: false, accounts: [], error: res.error };
  return { ok: true, accounts: accountList(res.json) };
}

function accountEmail(acc: ConnectedAccount): string {
  const anyAcc = acc as ConnectedAccount & { params?: Record<string, unknown>; state?: Record<string, unknown> };
  for (const src of [anyAcc, anyAcc.params, anyAcc.state]) {
    if (!src) continue;
    for (const key of ["email", "email_address", "account_email", "user_email"]) {
      const v = (src as Record<string, unknown>)[key];
      if (typeof v === "string" && v.includes("@")) return v;
    }
  }
  return "";
}

function isActive(acc: ConnectedAccount | null | undefined): boolean {
  return Boolean(acc) && String(acc?.status || "").toUpperCase() === "ACTIVE";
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

function findPhoneNumberId(value: unknown, inPhoneList = false, depth = 0): string {
  if (depth > 6 || value == null) return "";
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPhoneNumberId(item, inPhoneList, depth + 1);
      if (found) return found;
    }
    return "";
  }
  if (typeof value !== "object") return "";
  const obj = value as Record<string, unknown>;
  for (const key of ["phone_numbers", "phoneNumbers", "phone_number_list"]) {
    if (key in obj) {
      const found = findPhoneNumberId(obj[key], true, depth + 1);
      if (found) return found;
    }
  }
  if (inPhoneList) {
    for (const key of ["id", "phone_number_id", "phoneNumberId"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
  }
  for (const key of ["data", "response", "items", "result", "response_data"]) {
    if (key in obj) {
      const found = findPhoneNumberId(obj[key], inPhoneList, depth + 1);
      if (found) return found;
    }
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

async function detectPhoneNumberId(ownerId: string, accountId: string): Promise<string> {
  const res = await executeTool(ownerId, accountId, "WHATSAPP_GET_PHONE_NUMBERS", {});
  if (!res.ok) return "";
  return findPhoneNumberId(res.data) || deepString(res.data, ["phone_number_id", "phoneNumberId"]);
}

function pickWhatsappAccount(accounts: ConnectedAccount[]): ConnectedAccount | null {
  const aliased = accounts.find((a) => a.alias === "alerts");
  if (aliased) return aliased;
  return accounts.find((a) => isActive(a)) || accounts[0] || null;
}

async function whatsappStatusFrom(
  ownerId: string,
  listed: { ok: boolean; accounts: ConnectedAccount[]; error?: string },
): Promise<ScoutWhatsappStatus> {
  const settings = await readSettings(ownerId);
  const acc = pickWhatsappAccount(listed.accounts);
  return {
    configured: composioConfigured(),
    connected: isActive(acc),
    accountId: acc?.id || "",
    status: String(acc?.status || "idle"),
    toNumber: settings?.toNumber || "",
    phoneNumberId: settings?.phoneNumberId || "",
    lastAlertAt: settings?.lastAlertAt ? settings.lastAlertAt.toISOString() : "",
    lastAlertError: settings?.lastAlertError || "",
  };
}

async function sendWhatsappAlert(
  ownerId: string,
  text: string,
): Promise<{ ok: boolean; error?: string; skipped?: boolean }> {
  const settings = await readSettings(ownerId);
  if (!settings?.toNumber) {
    return { ok: false, skipped: true, error: "Add your WhatsApp number first." };
  }
  const listed = await listAccounts(ownerId, "whatsapp");
  if (!listed.ok) return { ok: false, skipped: true, error: listed.error || "Could not list WhatsApp accounts." };
  const acc = pickWhatsappAccount(listed.accounts);
  if (!acc?.id || !isActive(acc)) {
    return { ok: false, skipped: true, error: "Connect WhatsApp Business first." };
  }
  let phoneNumberId = settings.phoneNumberId || "";
  if (!phoneNumberId) {
    phoneNumberId = await detectPhoneNumberId(ownerId, acc.id);
    if (phoneNumberId) await writeSettings(ownerId, { phoneNumberId });
  }
  if (!phoneNumberId) {
    return { ok: false, skipped: true, error: "Add the WhatsApp phone number ID first." };
  }
  const res = await executeTool(ownerId, acc.id, "WHATSAPP_SEND_MESSAGE", {
    to_number: settings.toNumber,
    phone_number_id: phoneNumberId,
    text: text.slice(0, 4000),
  });
  if (!res.ok) {
    const error = String(res.error || "WhatsApp message failed").slice(0, 300);
    await writeSettings(ownerId, { lastAlertError: error });
    return { ok: false, error };
  }
  await writeSettings(ownerId, { lastAlertAt: new Date(), lastAlertError: "" });
  return { ok: true };
}

export async function scoutConnectWhatsapp(
  ownerId: string,
): Promise<{ configured: boolean; connected?: boolean; url?: string; error?: string }> {
  if (!composioConfigured()) {
    return {
      configured: false,
      error: "Composio is not configured. Add COMPOSIO_API_KEY (Render → Environment) first.",
    };
  }
  const listed = await listAccounts(ownerId, "whatsapp");
  if (listed.ok) {
    const existing = pickWhatsappAccount(listed.accounts);
    if (isActive(existing)) return { configured: true, connected: true };
  }

  const cfg = await ensureAuthConfig("whatsapp", "WhatsApp");
  if (!cfg.ok || !cfg.id) {
    return {
      configured: true,
      error:
        cfg.error ||
        "No WhatsApp auth config in Composio. Enable the WhatsApp toolkit in your Composio project, then try again.",
    };
  }
  const authConfigId = cfg.id;
  const link = await composio(`/connected_accounts/link`, {
    method: "POST",
    body: { auth_config_id: authConfigId, user_id: userFor(ownerId), alias: "alerts" },
  });
  if (!link.ok) return { configured: true, error: link.error || "Could not create the WhatsApp link." };
  const url =
    (typeof link.json.redirect_url === "string" && link.json.redirect_url) ||
    (typeof link.json.url === "string" && link.json.url) ||
    "";
  return url
    ? { configured: true, url }
    : { configured: true, error: "Composio returned no WhatsApp sign-in link." };
}

export async function scoutSaveWhatsapp(
  ownerId: string,
  input: { toNumber: string; phoneNumberId?: string },
): Promise<{ ok: boolean; phoneNumberId: string; warning?: string; error?: string }> {
  const digits = String(input.toNumber || "").replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) {
    return {
      ok: false,
      phoneNumberId: input.phoneNumberId || "",
      error: "Enter your WhatsApp number with country code, for example 14155551234.",
    };
  }
  let phoneNumberId = String(input.phoneNumberId || "").replace(/[^\w-]/g, "");
  let warning = "";
  if (!phoneNumberId && composioConfigured()) {
    const listed = await listAccounts(ownerId, "whatsapp");
    const acc = pickWhatsappAccount(listed.accounts);
    if (listed.ok && acc?.id && isActive(acc)) {
      phoneNumberId = await detectPhoneNumberId(ownerId, acc.id);
      if (!phoneNumberId) {
        warning =
          "Could not find the WhatsApp business phone number ID automatically. Add it manually and save again.";
      }
    }
  }
  await writeSettings(ownerId, { toNumber: digits, ...(phoneNumberId ? { phoneNumberId } : {}) });
  return { ok: true, phoneNumberId, warning: warning || undefined };
}

export async function scoutTestWhatsapp(ownerId: string): Promise<{ ok: boolean; error?: string }> {
  if (!composioConfigured()) {
    return { ok: false, error: "Composio is not configured. Add COMPOSIO_API_KEY first." };
  }
  return sendWhatsappAlert(
    ownerId,
    "Mega Scout test: WhatsApp alerts are ready. I will message you here when new email replies arrive.",
  );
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
  for (const acc of listed.accounts) {
    if (!isActive(acc) || !acc.id) continue;
    const match = /^slot-(\d+)$/.exec(acc.alias || "");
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
    const addresses = [...new Set(newDocs.map((d) => d.recipient))];
    const shown = addresses.slice(0, 4).join(", ");
    const more = addresses.length > 4 ? ` and ${addresses.length - 4} more` : "";
    const count = newDocs.length;
    await sendWhatsappAlert(
      ownerId,
      `Mega Scout: ${count} new email ${count === 1 ? "reply" : "replies"} from ${shown}${more}. Open Mega Scout → Responses to read ${count === 1 ? "it" : "them"}.`,
    );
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
    activeSyncs.delete(ownerId);
  });
  activeSyncs.set(ownerId, run);
  return run;
}

export async function scoutStatus(ownerId: string, slotCount = 15): Promise<ScoutStatus> {
  const sends = await readSends(ownerId);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todayBySlot: Record<string, number> = {};
  const totalBySlot: Record<string, number> = {};
  let todayTotal = 0;
  let overallTotal = 0;
  for (const s of sends) {
    if (s.status !== "sent") continue;
    overallTotal += 1;
    totalBySlot[String(s.slot)] = (totalBySlot[String(s.slot)] || 0) + 1;
    if (s.at.getTime() >= startOfToday.getTime()) {
      todayTotal += 1;
      todayBySlot[String(s.slot)] = (todayBySlot[String(s.slot)] || 0) + 1;
    }
  }
  const log: ScoutLogRow[] = sends.slice(0, 40).map((s) => ({
    at: s.at.toISOString(),
    slot: s.slot,
    to: s.to,
    subject: s.subject,
    status: s.status,
    error: s.error,
  }));

  const configured = composioConfigured();
  const emptyWhatsapp: ScoutWhatsappStatus = {
    configured: false,
    connected: false,
    accountId: "",
    status: "idle",
    toNumber: "",
    phoneNumberId: "",
    lastAlertAt: "",
    lastAlertError: "",
  };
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
      totalBySlot,
      log,
      newReplies: await countNewReplies(ownerId),
      replies: (await readReplies(ownerId)).map(publicReply),
      replyError: syncErrors.get(ownerId),
      whatsapp: emptyWhatsapp,
      error: "Composio is not configured. Add COMPOSIO_API_KEY to connect Gmail accounts.",
    };
  }

  // Never block the status response on a slow reply sync.
  if (!activeSyncs.has(ownerId)) {
    const last = autoSyncAt.get(ownerId) || 0;
    if (Date.now() - last >= AUTO_SYNC_MS) void scoutSyncReplies(ownerId, false);
  }

  const [listed, waListed] = await Promise.all([
    listAccounts(ownerId, "gmail"),
    listAccounts(ownerId, "whatsapp"),
  ]);
  const byAlias = new Map<string, ConnectedAccount>();
  for (const acc of listed.accounts) {
    if (acc.alias) byAlias.set(acc.alias, acc);
  }
  for (let i = 1; i <= slotCount; i++) {
    const alias = `slot-${i}`;
    const acc = byAlias.get(alias);
    slots.push({
      slot: i,
      connected: isActive(acc),
      alias,
      accountId: acc?.id || "",
      status: String(acc?.status || "idle"),
      email: acc ? accountEmail(acc) : "",
    });
  }

  const replies = (await readReplies(ownerId)).map(publicReply);
  const newReplies = await countNewReplies(ownerId);
  const whatsapp = waListed.ok
    ? await whatsappStatusFrom(ownerId, waListed)
    : await whatsappStatusFrom(ownerId, { ok: false, accounts: [], error: waListed.error });

  return {
    configured: true,
    slots,
    todayTotal,
    overallTotal,
    todayBySlot,
    totalBySlot,
    log,
    newReplies,
    replies,
    replyError: syncErrors.get(ownerId),
    whatsapp,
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
    const existing = listed.accounts.find((a) => a.alias === alias);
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

export async function scoutSendEmail(input: {
  ownerId: string;
  slot: number;
  to: string;
  subject: string;
  body: string;
}): Promise<{ ok: boolean; error?: string; accountId?: string }> {
  if (!composioConfigured()) {
    return { ok: false, error: "Composio is not configured. Add COMPOSIO_API_KEY first." };
  }
  const to = input.to.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return { ok: false, error: "Invalid recipient email address." };
  }
  const listed = await listAccounts(input.ownerId, "gmail");
  if (!listed.ok) return { ok: false, error: listed.error || "Could not list Gmail accounts." };
  const acc = listed.accounts.find(
    (a) => a.alias === `slot-${input.slot}` && isActive(a) && a.id,
  );
  if (!acc || !acc.id) {
    return { ok: false, error: `Slot ${input.slot} has no connected Gmail account.` };
  }
  const res = await executeTool(input.ownerId, acc.id, "GMAIL_SEND_EMAIL", {
    recipient_email: to,
    subject: input.subject,
    body: input.body,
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
    subject: input.subject,
    status: failed ? "failed" : "sent",
    error: errText ? String(errText).slice(0, 300) : undefined,
    threadId: threadId || undefined,
    fromEmail: accountEmail(acc) || undefined,
    at: new Date(),
  });
  if (failed) return { ok: false, error: errText, accountId: acc.id };
  return { ok: true, accountId: acc.id };
}
