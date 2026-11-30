import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { armRelay, cancelJob, enqueue, refillCredits, snapshot } from "./store.server";

export const getWorkspace = createServerFn({ method: "GET" }).handler(async () => snapshot());

const enqueueSchema = z.object({
  type: z.enum(["email-extraction", "ai-agent"]),
  title: z.string().min(1).max(120),
  prompt: z.string().max(4000),
  sourceType: z.enum(["text", "url", "sample"]),
  sourceUrl: z.string().max(500),
  sourceText: z.string().max(80_000),
  extractMode: z.enum(["emails-only", "full-details"]),
});

export const enqueueWorkspaceJob = createServerFn({ method: "POST" })
  .validator((input: unknown) => enqueueSchema.parse(input))
  .handler(async ({ data }) => enqueue(data));

export const cancelWorkspaceJob = createServerFn({ method: "POST" })
  .validator((input: unknown) => z.object({ id: z.string().min(4).max(80) }).parse(input))
  .handler(async ({ data }) => {
    await cancelJob(data.id);
    return { ok: true as const };
  });

const relaySchema = z.object({
  token: z.string().min(20).max(400),
  repo: z.string().min(3).max(120),
  branch: z.string().max(80),
  mongoUri: z.string().max(500),
});

export const armProcessorRelay = createServerFn({ method: "POST" })
  .validator((input: unknown) => relaySchema.parse(input))
  .handler(async ({ data }) => armRelay(data));

export const refillWorkspaceCredits = createServerFn({ method: "POST" })
  .validator((input: unknown) => z.object({}).parse(input ?? {}))
  .handler(async () => ({ credits: await refillCredits() }));