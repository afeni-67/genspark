import { createHash, randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";

export type GeminiModelInfo = {
  id: string;
  name: string;
  /** Soft daily token budget we track per key (approximate free-tier style limits) */
  dailyTokenLimit: number;
  contextWindow: number;
};

/** Models the workspace can route through Gemini CLI / API */
export const GEMINI_MODELS: GeminiModelInfo[] = [
  { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", dailyTokenLimit: 1_000_000, contextWindow: 1_048_576 },
  { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", dailyTokenLimit: 2_000_000, contextWindow: 1_048_576 },
  { id: "gemini-2.0-flash", name: "Gemini 2.0 Flash", dailyTokenLimit: 1_500_000, contextWindow: 1_048_576 },
  { id: "gemini-2.0-flash-lite", name: "Gemini 2.0 Flash Lite", dailyTokenLimit: 2_000_000, contextWindow: 1_048_576 },
  { id: "gemini-1.5-pro", name: "Gemini 1.5 Pro", dailyTokenLimit: 1_000_000, contextWindow: 2_097_152 },
  { id: "gemini-1.5-flash", name: "Gemini 1.5 Flash", dailyTokenLimit: 1_500_000, contextWindow: 1_048_576 },
];

export type GeminiKeyRow = {
  id: string;
  label: string;
  /** Full API key — only returned when needed for runners */
  key: string;
  /** last 4 chars for UI */
  tail: string;
  enabled: boolean;
  createdAt: string;
  /** total tokens observed across all models */
  totalTokens: number;
  /** per-model daily usage: modelId -> { day: YYYY-MM-DD, tokens: number, calls: number } */
  usage: Record<string, { day: string; tokens: number; calls: number }>;
  lastUsedAt: string;
  lastError: string;
};

function nowIso() {
  return new Date().toISOString();
}

function dayKey(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

async function col() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("Database is not configured (MONGODB_URI).");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  const db = client.db(process.env.MONGODB_DB || "genspark");
  const c = db.collection<GeminiKeyRow>("gemini_keys");
  await c.createIndex({ id: 1 }, { unique: true });
  return { client, c };
}

function mask(key: string) {
  const t = key.trim();
  return t.length <= 4 ? "****" : `****${t.slice(-4)}`;
}

export async function listGeminiKeysPublic(): Promise<
  {
    id: string;
    label: string;
    tail: string;
    enabled: boolean;
    totalTokens: number;
    lastUsedAt: string;
    lastError: string;
    models: {
      id: string;
      name: string;
      dailyTokenLimit: number;
      usedToday: number;
      callsToday: number;
      remaining: number;
    }[];
  }[]
> {
  const { client, c } = await col();
  try {
    const rows = await c.find({}).sort({ createdAt: 1 }).toArray();
    const today = dayKey();
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      tail: r.tail || mask(r.key),
      enabled: r.enabled !== false,
      totalTokens: r.totalTokens || 0,
      lastUsedAt: r.lastUsedAt || "",
      lastError: r.lastError || "",
      models: GEMINI_MODELS.map((m) => {
        const u = r.usage?.[m.id];
        const used = u && u.day === today ? u.tokens : 0;
        const calls = u && u.day === today ? u.calls : 0;
        return {
          id: m.id,
          name: m.name,
          dailyTokenLimit: m.dailyTokenLimit,
          usedToday: used,
          callsToday: calls,
          remaining: Math.max(0, m.dailyTokenLimit - used),
        };
      }),
    }));
  } finally {
    await client.close();
  }
}

export async function addGeminiKey(input: { key: string; label?: string }) {
  const key = input.key.trim();
  if (key.length < 20) throw new Error("That does not look like a valid Gemini API key.");
  const { client, c } = await col();
  try {
    const exists = await c.findOne({ key });
    if (exists) throw new Error("This API key is already registered.");
    const id = createHash("sha256").update(key).digest("hex").slice(0, 16);
    const row: GeminiKeyRow = {
      id,
      label: (input.label || `Key ${mask(key)}`).slice(0, 60),
      key,
      tail: mask(key),
      enabled: true,
      createdAt: nowIso(),
      totalTokens: 0,
      usage: {},
      lastUsedAt: "",
      lastError: "",
    };
    await c.insertOne(row);
    return { id: row.id, label: row.label, tail: row.tail };
  } finally {
    await client.close();
  }
}

export async function removeGeminiKey(id: string) {
  const { client, c } = await col();
  try {
    await c.deleteOne({ id });
    return { ok: true as const };
  } finally {
    await client.close();
  }
}

export async function setGeminiKeyEnabled(id: string, enabled: boolean) {
  const { client, c } = await col();
  try {
    await c.updateOne({ id }, { $set: { enabled } });
    return { ok: true as const };
  } finally {
    await client.close();
  }
}

/**
 * Pick a key that still has remaining daily tokens for the model.
 * Rotates by least tokens used today.
 */
export async function pickGeminiKey(modelId: string): Promise<{ key: string; keyId: string; model: string } | null> {
  const model = GEMINI_MODELS.find((m) => m.id === modelId) || GEMINI_MODELS[1]!;
  const { client, c } = await col();
  try {
    const rows = await c.find({ enabled: { $ne: false } }).toArray();
    // Also accept env keys as fallback pool
    const envKeys = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const today = dayKey();
    type Cand = { key: string; keyId: string; used: number };
    const cands: Cand[] = [];

    for (const r of rows) {
      const u = r.usage?.[model.id];
      const used = u && u.day === today ? u.tokens : 0;
      if (used < model.dailyTokenLimit) {
        cands.push({ key: r.key, keyId: r.id, used });
      }
    }
    for (const k of envKeys) {
      // env keys tracked under synthetic ids
      cands.push({ key: k, keyId: `env-${createHash("sha256").update(k).digest("hex").slice(0, 8)}`, used: 0 });
    }

    if (!cands.length) return null;
    cands.sort((a, b) => a.used - b.used);
    const pick = cands[0]!;
    return { key: pick.key, keyId: pick.keyId, model: model.id };
  } finally {
    await client.close();
  }
}

export async function recordGeminiUsage(input: {
  keyId: string;
  modelId: string;
  tokens: number;
  error?: string;
}) {
  const tokens = Math.max(0, Math.floor(input.tokens || 0));
  const { client, c } = await col();
  try {
    const row = await c.findOne({ id: input.keyId });
    if (!row) return;
    const today = dayKey();
    const usage = { ...(row.usage || {}) };
    const prev = usage[input.modelId];
    if (prev && prev.day === today) {
      usage[input.modelId] = {
        day: today,
        tokens: prev.tokens + tokens,
        calls: prev.calls + 1,
      };
    } else {
      usage[input.modelId] = { day: today, tokens, calls: 1 };
    }
    await c.updateOne(
      { id: input.keyId },
      {
        $set: {
          usage,
          totalTokens: (row.totalTokens || 0) + tokens,
          lastUsedAt: nowIso(),
          lastError: input.error || "",
        },
      },
    );
  } finally {
    await client.close();
  }
}

export function listGeminiModels() {
  return GEMINI_MODELS;
}
