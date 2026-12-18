/**
 * Mega Scout — multi-account Gmail outreach using Composio connectors.
 *
 * Each slot maps to one Composio connected account (alias "slot-N") under a
 * per-workspace user id. Connect links are created with Composio's managed
 * OAuth, so no Google Cloud project is needed. When COMPOSIO_API_KEY is not
 * set the module reports configured=false and the UI shows a clear message.
 */
import { MongoClient } from "mongodb";

const COMPOSIO_BASE = "https://backend.composio.dev/api/v3.1";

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

export type ScoutStatus = {
  configured: boolean;
  slots: ScoutSlot[];
  todayTotal: number;
  overallTotal: number;
  todayBySlot: Record<string, number>;
  totalBySlot: Record<string, number>;
  log: ScoutLogRow[];
  error?: string;
};

type SendDoc = {
  ownerId: string;
  slot: number;
  to: string;
  subject: string;
  status: "sent" | "failed";
  error?: string;
  at: Date;
};

const memorySends: SendDoc[] = [];

let clientPromise: Promise<MongoClient | null> | null = null;
let clientUri = "";

async function sendsColl() {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) return null;
  try {
    if (!clientPromise || clientUri !== uri) {
      clientUri = uri;
      clientPromise = new MongoClient(uri, {
        serverSelectionTimeoutMS: 6000,
        connectTimeoutMS: 6000,
      })
        .connect()
        .then((c) => c)
        .catch(() => null);
    }
    const client = await clientPromise;
    if (!client) return null;
    const db = client.db(process.env.MONGODB_DB || "genspark");
    return db.collection<SendDoc>("scout_sends");
  } catch {
    return null;
  }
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
        at: r.at instanceof Date ? r.at : new Date(r.at),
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

function composioKey(): string {
  return (process.env.COMPOSIO_API_KEY || "").trim();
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

async function listGmailAccounts(ownerId: string): Promise<{
  ok: boolean;
  accounts: ConnectedAccount[];
  error?: string;
}> {
  const userId = userFor(ownerId);
  const qs = new URLSearchParams();
  qs.set("toolkit_slugs", "gmail");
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
      error: "Composio is not configured. Add COMPOSIO_API_KEY to connect Gmail accounts.",
    };
  }

  const listed = await listGmailAccounts(ownerId);
  const byAlias = new Map<string, ConnectedAccount>();
  for (const acc of listed.accounts) {
    if (acc.alias) byAlias.set(acc.alias, acc);
  }
  for (let i = 1; i <= slotCount; i++) {
    const alias = `slot-${i}`;
    const acc = byAlias.get(alias);
    const active = Boolean(acc) && String(acc?.status || "").toUpperCase() === "ACTIVE";
    slots.push({
      slot: i,
      connected: active,
      alias,
      accountId: acc?.id || "",
      status: String(acc?.status || "idle"),
      email: acc ? accountEmail(acc) : "",
    });
  }
  return {
    configured: true,
    slots,
    todayTotal,
    overallTotal,
    todayBySlot,
    totalBySlot,
    log,
    error: listed.ok ? undefined : listed.error,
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

  const listed = await listGmailAccounts(ownerId);
  if (listed.ok) {
    const existing = listed.accounts.find((a) => a.alias === alias);
    if (existing && String(existing.status || "").toUpperCase() === "ACTIVE") {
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
  const configs = await composio(`/auth_configs?toolkit_slug=gmail&limit=5`);
  if (!configs.ok) {
    return { configured: true, error: session.error || configs.error || "Could not reach Composio." };
  }
  const cfgItems = Array.isArray(configs.json.items)
    ? (configs.json.items as Record<string, unknown>[])
    : Array.isArray(configs.json.data)
      ? (configs.json.data as Record<string, unknown>[])
      : [];
  const authConfigId =
    (cfgItems[0] && typeof cfgItems[0].id === "string" && (cfgItems[0].id as string)) || "";
  if (!authConfigId) {
    return {
      configured: true,
      error: "No Gmail auth config in Composio. Enable the Gmail toolkit in your Composio project.",
    };
  }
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
  const listed = await listGmailAccounts(input.ownerId);
  if (!listed.ok) return { ok: false, error: listed.error || "Could not list Gmail accounts." };
  const acc = listed.accounts.find(
    (a) => a.alias === `slot-${input.slot}` && String(a.status || "").toUpperCase() === "ACTIVE" && a.id,
  );
  if (!acc || !acc.id) {
    return { ok: false, error: `Slot ${input.slot} has no connected Gmail account.` };
  }
  const res = await composio("/tools/execute/GMAIL_SEND_EMAIL", {
    method: "POST",
    body: {
      user_id: userFor(input.ownerId),
      connected_account_id: acc.id,
      arguments: {
        recipient_email: to,
        subject: input.subject,
        body: input.body,
      },
    },
  });
  const failed = !res.ok || res.json.successful === false || Boolean(res.json.error);
  const errText = failed
    ? errorText(res.json) ||
      (typeof res.error === "string" && res.error) ||
      "Gmail send failed"
    : undefined;
  await recordSend({
    ownerId: input.ownerId,
    slot: input.slot,
    to,
    subject: input.subject,
    status: failed ? "failed" : "sent",
    error: errText ? String(errText).slice(0, 300) : undefined,
    at: new Date(),
  });
  if (failed) return { ok: false, error: errText, accountId: acc.id };
  return { ok: true, accountId: acc.id };
}
