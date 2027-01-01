export type JobType = "email-extraction" | "shopify-extraction" | "ai-agent";
export type ExtractMode = "emails-only" | "full-details";
export type JobStatus =
  | "queued"
  | "running"
  | "needs-input"
  | "completed"
  | "failed"
  | "cancelled";

export type EmailHit = {
  email: string;
  text?: string;
  confidence: number;
  role: string;
  context: string;
  source: string;
  name: string;
  country?: string;
};

export type Job = {
  id: string;
  type: JobType;
  title: string;
  prompt: string;
  sourceType: "text" | "url" | "sample";
  sourceUrl: string;
  sourceText: string;
  extractMode: ExtractMode;
  status: JobStatus;
  stage: string;
  progress: number;
  claimedBy: string;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  emails: EmailHit[];
  emailsTotal?: number;
  pdfs: string[];
  resultText: string;
  steps?: { at: string; text: string }[];
  error: string;
  creditsUsed: number;
  ownerId?: string;
  chatId?: string;
  bulkId?: string;
  targetEmails?: number;
  priority?: number;
  issn?: string;
};

export type WorkerBeat = {
  id: string;
  kind: "preview" | "github";
  status: "idle" | "busy";
  startedAt: string;
  lastSeen: string;
  claimed: number;
  currentJobId: string;
};

export type RelayLaunch = {
  at: string;
  ok: boolean;
  detail: string;
  slot: string;
};

export type RelayPublic = {
  armed: boolean;
  repo: string;
  branch: string;
  tokenSet: boolean;
  mongoSet: boolean;
  anchorStart: string;
  nextLaunchAt: string;
  launches: RelayLaunch[];
  lastError: string;
};

export type WorkspaceState = {
  credits: number;
  plan: string;
  queue: "memory" | "mongodb";
  mongoError: string;
  worker: WorkerBeat | null;
  remoteAlive: boolean;
  jobs: Job[];
  log: string[];
  githubConfigured: boolean;
  workers: WorkerBeat[];
  relay: RelayPublic;
};

export const SAMPLE_SOURCE = `Joem Journal — Editorial board & corresponding authors

Editor in chief: Amara Adelakun, editor [at] joem-journal [dot] org
Submissions desk: submissions@joem-journal.org
Corresponding author, Vol 12: Maria Okonkwo <maria.okonkwo@unn.edu.ng>
Co-author contact written as chinedu.okafor AT unn DOT edu DOT ng
Ignore system mail noreply@joem-journal.org and the sprite asset sprite@2x.png
Website: https://joem-journal.org/board
`;

export type JournalIssue = {
  id: string;
  title: string;
  url: string;
  volume?: string;
  number?: string;
  year?: string;
};

export type JournalArchive = {
  id: string;
  title: string;
  url: string;
  issues: JournalIssue[];
};

export type JournalProbe = {
  url: string;
  title: string;
  platform: "ojs" | "wiley" | "elsevier" | "springer" | "generic" | "unknown";
  crawlable: boolean;
  reason: string;
  archives: JournalArchive[];
  issues: JournalIssue[];
  homepage?: string;
};
