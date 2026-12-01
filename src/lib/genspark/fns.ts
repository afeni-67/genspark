import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  armRelay,
  cancelJob,
  enqueue,
  enqueueJournalIssues,
  probeJournalUrl,
  refillCredits,
  snapshot,
} from "./store.server";
import { loginUser, registerUser } from "./auth-simple.server";

export const getWorkspace = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z.object({ ownerId: z.string().max(64).optional() }).parse(input ?? {}),
  )
  .handler(async ({ data }) => snapshot(data?.ownerId));

const enqueueSchema = z.object({
  type: z.enum(["email-extraction", "ai-agent"]),
  title: z.string().min(1).max(120),
  prompt: z.string().max(4000),
  sourceType: z.enum(["text", "url", "sample"]),
  sourceUrl: z.string().max(500),
  sourceText: z.string().max(80_000),
  extractMode: z.enum(["emails-only", "full-details"]),
  ownerId: z.string().max(64).optional(),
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

export const probeJournal = createServerFn({ method: "POST" })
  .validator((input: unknown) => z.object({ url: z.string().url().max(500) }).parse(input))
  .handler(async ({ data }) => probeJournalUrl(data.url));

const journalEnqueueSchema = z.object({
  journalTitle: z.string().max(180),
  journalUrl: z.string().max(500),
  issues: z
    .array(z.object({ title: z.string().max(200), url: z.string().url().max(500) }))
    .min(1)
    .max(40),
  extractMode: z.enum(["emails-only", "full-details"]),
  ownerId: z.string().max(64).optional(),
});

export const startJournalExtraction = createServerFn({ method: "POST" })
  .validator((input: unknown) => journalEnqueueSchema.parse(input))
  .handler(async ({ data }) => enqueueJournalIssues(data));


export const registerWorkspaceUser = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({
        email: z.string().email().max(120),
        password: z.string().min(6).max(120),
        name: z.string().max(80),
      })
      .parse(input),
  )
  .handler(async ({ data }) => registerUser(data));

export const loginWorkspaceUser = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({
        email: z.string().email().max(120),
        password: z.string().min(6).max(120),
      })
      .parse(input),
  )
  .handler(async ({ data }) => loginUser(data));
