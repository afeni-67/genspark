import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { MongoClient } from "mongodb";

type UserRow = {
  id: string;
  email: string;
  name: string;
  salt: string;
  hash: string;
  createdAt: string;
};

function nowIso() {
  return new Date().toISOString();
}

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString("hex");
}

function userId(email: string): string {
  return createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 24);
}

async function usersCol() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("Database is not configured (MONGODB_URI).");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 6000 });
  await client.connect();
  const db = client.db(process.env.MONGODB_DB || "genspark");
  const col = db.collection<UserRow>("users");
  await col.createIndex({ email: 1 }, { unique: true });
  return { client, col };
}

/** The only account allowed into the site. */
export const OWNER_EMAIL = "afeni1@gmail.com";
/** Shown to every other email; also the client's suspended-page switch. */
export const SUSPENDED_ERROR = "This website has been suspended";

export function isOwnerEmail(email: string): boolean {
  return email.trim().toLowerCase() === OWNER_EMAIL;
}

export async function registerUser(input: {
  email: string;
  password: string;
  name: string;
}): Promise<{ id: string; email: string; name: string }> {
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim().slice(0, 80) || email.split("@")[0] || "User";
  const password = input.password;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email.");
  if (!isOwnerEmail(email)) throw new Error(SUSPENDED_ERROR);
  if (password.length < 6) throw new Error("Password must be at least 6 characters.");

  const { client, col } = await usersCol();
  try {
    const existing = await col.findOne({ email });
    if (existing) throw new Error("An account with that email already exists.");
    const salt = randomBytes(16).toString("hex");
    const hash = hashPassword(password, salt);
    const row: UserRow = {
      id: userId(email),
      email,
      name,
      salt,
      hash,
      createdAt: nowIso(),
    };
    await col.insertOne(row);
    return { id: row.id, email: row.email, name: row.name };
  } finally {
    await client.close();
  }
}

export async function loginUser(input: {
  email: string;
  password: string;
}): Promise<{ id: string; email: string; name: string }> {
  const email = input.email.trim().toLowerCase();
  if (!isOwnerEmail(email)) throw new Error(SUSPENDED_ERROR);
  const { client, col } = await usersCol();
  try {
    const row = await col.findOne({ email });
    if (!row) throw new Error("Invalid email or password.");
    const hash = hashPassword(input.password, row.salt);
    const a = Buffer.from(hash, "hex");
    const b = Buffer.from(row.hash, "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new Error("Invalid email or password.");
    }
    return { id: row.id, email: row.email, name: row.name };
  } finally {
    await client.close();
  }
}
