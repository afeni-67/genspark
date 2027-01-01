/**
 * Per-request MongoDB scope.
 *
 * Cloudflare Workers cannot reuse a socket opened in one request inside a
 * different request ("Cannot perform I/O on behalf of a different request").
 * A module-level MongoClient therefore poisons a Worker isolate after the first
 * request: later requests hang and Cloudflare returns "Error 1101".
 *
 * The request middleware wraps every request in withMongoScope(). Inside the
 * scope, db helpers open one client per request and close it when the request
 * finishes. On Node (Render) the old cached client path is still used.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { MongoClient } from "mongodb";

export type MongoRequestScope = {
  store?: Promise<MongoClient | null>;
  scout?: Promise<MongoClient | null>;
  clients: Set<MongoClient>;
};

const als = new AsyncLocalStorage<MongoRequestScope>();

export function currentMongoScope(): MongoRequestScope | undefined {
  return als.getStore();
}

export async function withMongoScope<T>(fn: () => T | Promise<T>): Promise<T> {
  const scope: MongoRequestScope = { clients: new Set() };
  try {
    return await als.run(scope, fn);
  } finally {
    const closing = [...scope.clients];
    scope.clients.clear();
    scope.store = undefined;
    scope.scout = undefined;
    for (const client of closing) {
      try {
        await client.close(true);
      } catch {
        /* socket already gone */
      }
    }
  }
}
