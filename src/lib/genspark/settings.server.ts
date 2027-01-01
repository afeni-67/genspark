import { MongoClient } from "mongodb";

/** Known project variables shown in the Settings gear table. Extra names are kept too. */
export const PROJECT_VAR_NAMES = [
  "GITHUB_TOKEN",
  "GITHUB_REPO",
  "GITHUB_BRANCH",
  "MONGODB_URI",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "COMPOSIO_API_KEY",
];

type SettingsDoc = {
  id: string;
  vars?: Record<string, string>;
  updatedAt?: string;
};

function mask(value: string) {
  const t = (value || "").trim();
  if (!t) return "";
  return t.length <= 4 ? "****" : `****${t.slice(-4)}`;
}

async function col() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("Database is not configured (MONGODB_URI).");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  const db = client.db(process.env.MONGODB_DB || "genspark");
  const c = db.collection<SettingsDoc>("project_settings");
  await c.createIndex({ id: 1 }, { unique: true });
  return { client, c };
}

/**
 * Saved project credentials are used when the server env does not set them.
 * Cached for a few seconds so every request does not read Mongo.
 */
export async function applySavedSettings(force = false): Promise<void> {
  const g = globalThis as typeof globalThis & { __gensparkSettingsAt?: number };
  const now = Date.now();
  if (!force && g.__gensparkSettingsAt && now - g.__gensparkSettingsAt < 15_000) return;
  g.__gensparkSettingsAt = now;
  try {
    const { client, c } = await col();
    try {
      const doc = await c.findOne({ id: "env" });
      const vars = doc?.vars || {};
      for (const [name, value] of Object.entries(vars)) {
        if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) continue;
        if (typeof value === "string" && value.trim() && !(process.env[name] || "").trim()) {
          process.env[name] = value.trim();
        }
      }
    } finally {
      await client.close();
    }
  } catch {
    /* database may be unavailable during page load — keep server env */
  }
}

export type ProjectSettingRow = {
  name: string;
  set: boolean;
  source: "server" | "saved" | "";
  tail: string;
};

export async function listProjectSettings(): Promise<ProjectSettingRow[]> {
  await applySavedSettings();
  const { client, c } = await col();
  try {
    const doc = await c.findOne({ id: "env" });
    const saved = doc?.vars || {};
    const names = [...new Set([...PROJECT_VAR_NAMES, ...Object.keys(saved)])].sort();
    return names.map((name) => {
      const fromServer = Boolean((process.env[name] || "").trim());
      const savedVal = (saved[name] || "").trim();
      return {
        name,
        set: fromServer || Boolean(savedVal),
        source: fromServer ? "server" : savedVal ? "saved" : "",
        tail: mask(savedVal || process.env[name] || ""),
      };
    });
  } finally {
    await client.close();
  }
}

export async function saveProjectSetting(input: { name: string; value: string }) {
  const name = input.name.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) {
    throw new Error("Variable name must look like GITHUB_TOKEN (letters, numbers, underscore).");
  }
  const value = input.value.trim();
  const { client, c } = await col();
  try {
    if (!value) {
      await c.updateOne(
        { id: "env" },
        { $unset: { [`vars.${name}`]: "" }, $set: { updatedAt: new Date().toISOString() } },
      );
    } else {
      await c.updateOne(
        { id: "env" },
        { $set: { [`vars.${name}`]: value, updatedAt: new Date().toISOString() } },
        { upsert: true },
      );
      process.env[name] = value;
    }
    return { ok: true as const, name };
  } finally {
    await client.close();
  }
}
