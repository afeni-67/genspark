/**
 * Live Gemini Generative Language API (not CLI draft).
 * Multi-key rotation + model discovery from the API.
 */
import { MongoClient } from "mongodb";

const BASE = "https://generativelanguage.googleapis.com/v1beta";

async function loadKeys(): Promise<string[]> {
  // Merge environment keys with keys saved in the Gemini API keys table.
  const keys: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const k = raw.trim();
    if (k && !seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  };
  for (const k of (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "").split(",")) {
    add(k);
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) return keys;
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
  try {
    await client.connect();
    const db = client.db(process.env.MONGODB_DB || "genspark");
    const rows = await db
      .collection<{ key: string; enabled?: boolean }>("gemini_keys")
      .find({ enabled: { $ne: false } })
      .limit(50)
      .toArray();
    for (const r of rows) add(r.key || "");
    return keys;
  } catch {
    return keys;
  } finally {
    await client.close();
  }
}

export type GeminiModel = {
  id: string;
  name: string;
  displayName: string;
  description: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
};

/** Discover models the key can actually call. */
export async function fetchGeminiModels(): Promise<GeminiModel[]> {
  const keys = await loadKeys();
  if (!keys.length) {
    throw new Error("No Gemini API keys configured. Add keys in Settings.");
  }

  let lastErr = "";
  for (const key of keys) {
    try {
      const res = await fetch(`${BASE}/models?key=${encodeURIComponent(key)}`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        lastErr = `HTTP ${res.status}: ${(await res.text()).slice(0, 180)}`;
        continue;
      }
      const data = (await res.json()) as {
        models?: {
          name?: string;
          displayName?: string;
          description?: string;
          supportedGenerationMethods?: string[];
          inputTokenLimit?: number;
          outputTokenLimit?: number;
        }[];
      };
      const models = (data.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
        .map((m) => {
          const full = m.name || "";
          const id = full.replace(/^models\//, "");
          return {
            id,
            name: full,
            displayName: m.displayName || id,
            description: (m.description || "").slice(0, 200),
            inputTokenLimit: m.inputTokenLimit,
            outputTokenLimit: m.outputTokenLimit,
          };
        })
        .filter((m) => /gemini/i.test(m.id))
        .sort((a, b) => a.displayName.localeCompare(b.displayName));
      if (models.length) return models;
      lastErr = "No generateContent Gemini models returned";
    } catch (err) {
      lastErr = err instanceof Error ? err.message : "list models failed";
    }
  }
  throw new Error(lastErr || "Could not list Gemini models with any key.");
}

export async function generateGeminiReply(input: {
  prompt: string;
  model?: string;
  history?: { role: "user" | "model"; text: string }[];
}): Promise<{ text: string; model: string; keyTail: string }> {
  const keys = await loadKeys();
  if (!keys.length) {
    throw new Error("No Gemini API keys configured. Add keys in Settings.");
  }

  let modelId = (input.model || "").replace(/^models\//, "").trim();
  if (!modelId) {
    // Prefer a flash model from live list
    try {
      const models = await fetchGeminiModels();
      modelId =
        models.find((m) => /flash/i.test(m.id))?.id ||
        models[0]?.id ||
        "gemini-2.0-flash";
    } catch {
      modelId = "gemini-2.0-flash";
    }
  }

  const contents: { role: string; parts: { text: string }[] }[] = [];
  for (const turn of input.history || []) {
    contents.push({
      role: turn.role === "model" ? "model" : "user",
      parts: [{ text: turn.text }],
    });
  }
  contents.push({ role: "user", parts: [{ text: input.prompt }] });

  let lastErr = "";
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const url = `${BASE}/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(key)}`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: {
            parts: [
              {
                text:
                  "You are Gemini inside Genspark AI Studio. Be concise and helpful. " +
                  "For casual chat, reply naturally in short paragraphs. " +
                  "When the user asks to build a website or app, do NOT dump a giant HTML file in chat. " +
                  "Instead outline a short plan and say the Processor Harness will generate project files. " +
                  "Never claim you cannot host — the platform queues a harness job for builds.",
              },
            ],
          },
          contents,
          generationConfig: {
            temperature: 0.75,
            maxOutputTokens: 4096,
          },
        }),
        signal: AbortSignal.timeout(45_000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = JSON.stringify(body).slice(0, 240);
        lastErr = `Key …${key.slice(-4)}: HTTP ${res.status} ${msg}`;
        // rotate on quota / rate
        if (res.status === 429 || /quota|rate|resource/i.test(msg)) continue;
        if (res.status === 404 || /not found/i.test(msg)) {
          // bad model id — try next key still, or throw with hint
          lastErr = `Model "${modelId}" not available: ${msg}`;
          continue;
        }
        continue;
      }
      const text =
        body?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || "").join("") ||
        body?.candidates?.[0]?.content?.parts?.[0]?.text ||
        "";
      if (!text.trim()) {
        lastErr = `Key …${key.slice(-4)}: empty response`;
        continue;
      }
      return { text: String(text).trim(), model: modelId, keyTail: key.slice(-4) };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : "generate failed";
    }
  }
  throw new Error(lastErr || "All Gemini API keys failed.");
}
