import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  aiChatMessages,
  aiChats,
  aiHistory,
  armRelay,
  cancelJob,
  getJobEmails as getJobEmailsStore,
  ensureGensparkLoop,
  enqueue,
  enqueueJournalIssues,
  enqueueShopifyStores,
  probeJournalUrl,
  progressSnapshot,
  startEmailMatrix,
  startProcessors,
  refillCredits,
  snapshot,
  cloudflareTick,
} from "./store.server";
import { isCloudflareRuntime } from "./runtime";
import { parseWebsiteList } from "./shopify.server";
import { loginUser, registerUser } from "./auth-simple.server";
import {
  addGeminiKey,
  listGeminiKeysPublic,
  listGeminiModels,
  removeGeminiKey,
  setGeminiKeyEnabled,
} from "./gemini-keys.server";
import { fetchGeminiModels, generateGeminiReply } from "./gemini-api.server";
import {
  listProjectSettings,
  saveProjectSetting as saveProjectSettingStore,
} from "./settings.server";
import {
  runScoutCampaigns,
  scoutConnectGmail,
  scoutDateLists,
  scoutDisconnectGmail,
  scoutMarkRepliesSeen,
  scoutOutreachLists,
  scoutSaveCampaign,
  scoutSendEmail,
  scoutStartCampaign,
  scoutStatus,
  scoutStopCampaign,
  scoutSyncReplies,
} from "./scout.server";

export const getWorkspace = createServerFn({ method: "GET" })
  .validator((input: unknown) => {
    if (input == null || input === undefined) return {};
    return z.object({ ownerId: z.string().max(64).optional() }).parse(input);
  })
  .handler(async ({ data }) => {
    try {
      return await snapshot(data?.ownerId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/aborted|AbortError|ECONNRESET/i.test(msg)) {
        return {
          credits: 999999,
          plan: "Business Edition",
          queue: "memory" as const,
          mongoError: "",
          worker: null,
          remoteAlive: false,
          jobs: [],
          log: [],
          githubConfigured: false,
          workers: [],
          relay: {
            armed: false,
            repo: "",
            branch: "",
            tokenSet: false,
            mongoSet: false,
            anchorStart: "",
            nextLaunchAt: "",
            launches: [],
            lastError: "",
          },
        };
      }
      throw err;
    }
  });

export const getWorkspaceProgress = createServerFn({ method: "GET" })
  .validator((input: unknown) => {
    if (input == null || input === undefined) return {};
    return z
      .object({
        ownerId: z.string().max(64).optional(),
        jobIds: z.array(z.string().max(90)).max(60).optional(),
        types: z.array(z.string().max(40)).max(6).optional(),
      })
      .parse(input);
  })
  .handler(async ({ data }) => progressSnapshot(data));

export const getJobEmails = createServerFn({ method: "GET" })
  .validator((input: unknown) => z.object({ id: z.string().min(4).max(80) }).parse(input))
  .handler(async ({ data }) => getJobEmailsStore(data.id));

const enqueueSchema = z.object({
  type: z.enum(["email-extraction", "ai-agent", "shopify-extraction"]),
  title: z.string().min(1).max(120),
  prompt: z.string().max(4000),
  sourceType: z.enum(["text", "url", "sample"]),
  sourceUrl: z.string().max(500),
  sourceText: z.string().max(80_000),
  extractMode: z.enum(["emails-only", "full-details"]),
  ownerId: z.string().max(64).optional(),
  chatId: z.string().max(80).optional(),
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
  .handler(async ({ data }) => {
    try {
      return await probeJournalUrl(data.url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/aborted|AbortError/i.test(msg)) {
        throw new Error("Identify cancelled — press Identify journal again.");
      }
      throw err instanceof Error ? err : new Error(String(err));
    }
  });

const journalEnqueueSchema = z.object({
  journalTitle: z.string().max(180),
  journalUrl: z.string().max(500),
  issues: z
    .array(
      z.object({
        title: z.string().max(200),
        url: z.string().url().max(500),
        year: z.string().max(8).optional(),
      }),
    )
    .min(1)
    .max(200),
  extractMode: z.enum(["emails-only", "full-details"]),
  ownerId: z.string().max(64).optional(),
  targetEmails: z.number().int().min(0).max(50000).optional(),
  issn: z.string().max(16).optional(),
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


export const getAiHistory = createServerFn({ method: "GET" })
  .validator((input: unknown) => {
    if (input == null || input === undefined) return {};
    return z.object({ ownerId: z.string().max(64).optional(), limit: z.number().int().min(1).max(20).optional() }).parse(input);
  })
  .handler(async ({ data }) => aiHistory(data || {}));

export const getAiChats = createServerFn({ method: "GET" })
  .validator((input: unknown) => {
    if (input == null || input === undefined) return {};
    return z.object({ ownerId: z.string().max(64).optional(), limit: z.number().int().min(1).max(80).optional() }).parse(input);
  })
  .handler(async ({ data }) => aiChats(data || {}));

export const getAiChat = createServerFn({ method: "GET" })
  .validator((input: unknown) =>
    z.object({ ownerId: z.string().max(64).optional(), chatId: z.string().min(1).max(90) }).parse(input),
  )
  .handler(async ({ data }) => aiChatMessages(data));

export const getProjectSettings = createServerFn({ method: "GET" }).handler(async () =>
  listProjectSettings(),
);

export const saveProjectSetting = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z.object({ name: z.string().min(2).max(64), value: z.string().max(4000) }).parse(input),
  )
  .handler(async ({ data }) => saveProjectSettingStore(data));

export const getGeminiModels = createServerFn({ method: "GET" }).handler(async () => listGeminiModels());

export const getGeminiKeys = createServerFn({ method: "GET" }).handler(async () => listGeminiKeysPublic());

export const addWorkspaceGeminiKey = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z.object({ key: z.string().min(20).max(200), label: z.string().max(60).optional() }).parse(input),
  )
  .handler(async ({ data }) => addGeminiKey(data));

export const removeWorkspaceGeminiKey = createServerFn({ method: "POST" })
  .validator((input: unknown) => z.object({ id: z.string().min(4).max(40) }).parse(input))
  .handler(async ({ data }) => removeGeminiKey(data.id));

export const toggleWorkspaceGeminiKey = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z.object({ id: z.string().min(4).max(40), enabled: z.boolean() }).parse(input),
  )
  .handler(async ({ data }) => setGeminiKeyEnabled(data.id, data.enabled));


export const parseShopifyWebsites = createServerFn({ method: "POST" })
  .validator((input: unknown) => z.object({ raw: z.string().max(500_000) }).parse(input))
  .handler(async ({ data }) => {
    const urls = parseWebsiteList(data.raw);
    return { count: urls.length, sample: urls.slice(0, 12) };
  });

export const startShopifyExtraction = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z.object({ raw: z.string().min(3).max(500_000), ownerId: z.string().max(64).optional() }).parse(input),
  )
  .handler(async ({ data }) => enqueueShopifyStores(data));


export const startEmailMatrixWorkers = createServerFn({ method: "POST" })
  .validator((input: unknown) => z.object({}).parse(input ?? {}))
  .handler(async () => startEmailMatrix());

export const startControlledProcessors = createServerFn({ method: "POST" })
  .validator((input: unknown) => z.object({}).parse(input ?? {}))
  .handler(async () => startProcessors());


export const listLiveGeminiModels = createServerFn({ method: "GET" }).handler(async () => {
  return fetchGeminiModels();
});

export const getScoutStatus = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z.object({ ownerId: z.string().max(64).optional() }).parse(input ?? {}),
  )
  .handler(async ({ data }) => scoutStatus(data.ownerId || "public"));

export const connectScoutGmail = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({ ownerId: z.string().max(64).optional(), slot: z.number().int().min(1).max(15) })
      .parse(input),
  )
  .handler(async ({ data }) => scoutConnectGmail(data.ownerId || "public", data.slot));

export const disconnectScoutGmail = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({ ownerId: z.string().max(64).optional(), slot: z.number().int().min(1).max(15) })
      .parse(input),
  )
  .handler(async ({ data }) => scoutDisconnectGmail(data.ownerId || "public", data.slot));

export const sendScoutEmail = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({
        ownerId: z.string().max(64).optional(),
        slot: z.number().int().min(1).max(15),
        to: z.string().email().max(200),
        subject: z.string().max(300),
        body: z.string().max(20_000),
        toName: z.string().max(200).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => scoutSendEmail({ ...data, ownerId: data.ownerId || "public" }));

export const saveScoutCampaign = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({
        ownerId: z.string().max(64).optional(),
        rawText: z.string().max(500_000).optional(),
        subject: z.string().max(300).optional(),
        body: z.string().max(20_000).optional(),
        speedSeconds: z.number().int().min(1).max(3600).optional(),
      })
      .parse(input ?? {}),
  )
  .handler(async ({ data }) => {
    const { ownerId, ...rest } = data;
    return scoutSaveCampaign(ownerId || "public", rest);
  });

export const startScoutCampaign = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({
        ownerId: z.string().max(64).optional(),
        rawText: z.string().max(500_000),
        subject: z.string().max(300),
        body: z.string().max(20_000),
        speedSeconds: z.number().int().min(1).max(3600),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const { ownerId, ...rest } = data;
    const res = await scoutStartCampaign(ownerId || "public", rest);
    if (res.ok) {
      if (isCloudflareRuntime()) {
        void cloudflareTick(true).catch(() => {});
      } else {
        ensureGensparkLoop();
        void runScoutCampaigns().catch(() => {});
      }
    }
    return res;
  });

export const stopScoutCampaign = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z.object({ ownerId: z.string().max(64).optional() }).parse(input ?? {}),
  )
  .handler(async ({ data }) => scoutStopCampaign(data.ownerId || "public"));

export const syncScoutReplies = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z.object({ ownerId: z.string().max(64).optional() }).parse(input ?? {}),
  )
  .handler(async ({ data }) => scoutSyncReplies(data.ownerId || "public", true));

export const getScoutOutreachLists = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z.object({ ownerId: z.string().max(64).optional(), force: z.boolean().optional() }).parse(input ?? {}),
  )
  .handler(async ({ data }) => scoutOutreachLists(data.ownerId || "public", Boolean(data.force)));

const scoutDateSchema = z.object({
  ownerId: z.string().max(64).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  force: z.boolean().optional(),
});

export const getScoutDateLists = createServerFn({ method: "POST" })
  .validator((input: unknown) => scoutDateSchema.parse(input ?? {}))
  .handler(async ({ data }) =>
    scoutDateLists(data.ownerId || "public", data.from, data.to, Boolean(data.force)),
  );

export const markScoutRepliesSeen = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z.object({ ownerId: z.string().max(64).optional() }).parse(input ?? {}),
  )
  .handler(async ({ data }) => scoutMarkRepliesSeen(data.ownerId || "public"));


export const chatWithGemini = createServerFn({ method: "POST" })
  .validator((input: unknown) =>
    z
      .object({
        prompt: z.string().min(1).max(8000),
        model: z.string().max(120).optional(),
        history: z
          .array(z.object({ role: z.enum(["user", "model"]), text: z.string().max(8000) }))
          .max(40)
          .optional(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => generateGeminiReply(data));
