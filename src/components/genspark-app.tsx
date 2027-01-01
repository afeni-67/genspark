import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowUp,
  BadgeCheck,
  BookOpen,
  Check,
  CloudUpload,
  List,
  Play,
  Send,
  Square,
  Upload,
  Zap,
  Building2,
  ChevronDown,
  CircleHelp,
  Clock3,
  Copy,
  Download,
  FolderClosed,
  Gem,
  House,
  LayoutGrid,
  LogOut,
  Mail,
  Menu,
  Mic,
  Moon,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Settings,
  Share2,
  Sun,
  Workflow,
  X,
} from "lucide-react";
import {
  armProcessorRelay,
  cancelWorkspaceJob,
  enqueueWorkspaceJob,
  getJobEmails,
  getWorkspace,
  getWorkspaceProgress,
  probeJournal,
  refillWorkspaceCredits,
  startJournalExtraction,
  startShopifyExtraction,
  parseShopifyWebsites,
  startControlledProcessors,
  chatWithGemini,
  listLiveGeminiModels,
  loginWorkspaceUser,
  registerWorkspaceUser,
  getAiChat,
  getAiChats,
  getAiHistory,
  getGeminiKeys,
  getGeminiModels,
  getProjectSettings,
  saveProjectSetting,
  addWorkspaceGeminiKey,
  removeWorkspaceGeminiKey,
  toggleWorkspaceGeminiKey,
  connectScoutGmail,
  disconnectScoutGmail,
  getScoutDateLists,
  getScoutOutreachLists,
  getScoutStatus,
  markScoutRepliesSeen,
  saveScoutCampaign,
  startScoutCampaign,
  stopScoutCampaign,
  syncScoutReplies,
} from "@/lib/genspark/fns";
import {
  SAMPLE_SOURCE,
  type EmailHit,
  type ExtractMode,
  type Job,
  type JournalIssue,
  type JournalProbe,
  type WorkspaceState,
} from "@/lib/genspark/types";

type Phase = "idle" | "need-source" | "need-mode";
type ChatMsg = { role: "user" | "assistant"; text: string };
type View = "home" | "chat" | "library" | "settings" | "journal" | "shopify" | "aistudio" | "scout" | "scoutdates";

const VIEW_PATHS: Record<View, string> = {
  home: "/",
  chat: "/chat",
  library: "/library",
  settings: "/settings",
  journal: "/extract",
  shopify: "/shopify",
  aistudio: "/aistudio",
  scout: "/scout",
  scoutdates: "/scout-dates",
};

const SALE_END = Date.parse("2026-12-02T23:59:59Z");

/** Only this account may enter the app; every other email sees the suspended page. */
const OWNER_EMAIL = "afeni1@gmail.com";
const SUSPENDED_TEXT = "This website has been suspended";

function isOwnerEmail(email: string): boolean {
  return email.trim().toLowerCase() === OWNER_EMAIL;
}

const ASK = `Yes, I can do that — I just need a few details first, since there's nothing to extract from yet.

1. What's the source? For example:
• An uploaded file (CSV, PDF, .eml/.mbox email export, Excel, screenshot)
• Text pasted directly into the chat
• A webpage URL
• A file in your AI Drive

2. What should I extract?
• Just the email addresses themselves
• Or full message details (sender, recipient, subject, date, body)`;

const RELAY_SCRIPT = `# Zero-downtime relay — runs on the server when you press Start.
# The token is not written into the page and is not printed back.

# 1. Start processor A now (GitHub Actions, up to 6h)
gh workflow run genspark-processor.yml --repo "$REPO" --ref "$BRANCH" -f slot=primary

# 2. Three hours into A, start processor B.
#    A is not cancelled. Both claim from the same MongoDB queue.
sleep 10800
gh workflow run genspark-processor.yml --repo "$REPO" --ref "$BRANCH" -f slot=overlap

# Later handoffs repeat every 3 hours from whichever runner is still alive.`;

function pad(n: number) {
  return String(n).padStart(2, "0");
}

function useCountdown(end: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const diff = Math.max(0, end - now);
  return {
    d: Math.floor(diff / 86_400_000),
    h: Math.floor((diff % 86_400_000) / 3_600_000),
    m: Math.floor((diff % 3_600_000) / 60_000),
    s: Math.floor((diff % 60_000) / 1000),
    done: diff <= 0,
  };
}

async function downloadCsv(job: Job) {
  const full = job.extractMode === "full-details";
  const header = full ? "author_name,email" : "email";
  let emails = job.emails || [];
  try {
    const fetched = await getJobEmails({ data: { id: job.id } });
    if (Array.isArray(fetched) && fetched.length > emails.length) emails = fetched;
  } catch {
    /* fall back to slimmed emails */
  }
  const lines = emails.map((hit: EmailHit) =>
    (full ? [hit.name, hit.email] : [hit.email])
      .map((cell) => `"${String(cell).replaceAll('"', '""')}"`)
      .join(","),
  );
  const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${job.title.replace(/[^\w.-]+/g, "_").slice(0, 48) || job.id}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

export function GensparkApp({ initialView = "home", initialJobId }: { initialView?: View; initialJobId?: string } = {}) {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [view, setView] = useState<View>(initialView);
  const [navOpen, setNavOpen] = useState(false);
  const [appsOpen, setAppsOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [salesOpen, setSalesOpen] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [suspended, setSuspended] = useState(false);
  const [authUser, setAuthUser] = useState<{ id: string; email: string; name: string } | null>(null);
  useEffect(() => {
    try {
      const raw = localStorage.getItem("genspark-user");
      if (raw) {
        const u = JSON.parse(raw) as { id: string; email: string; name: string };
        if (u?.email) {
          if (!isOwnerEmail(u.email)) {
            localStorage.removeItem("genspark-user");
            setSuspended(true);
            return;
          }
          setAuthUser(u);
          setSignedIn(true);
        }
      }
    } catch { /* ignore */ }
  }, []);
  const [state, setState] = useState<WorkspaceState | null>(null);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [chatDraft, setChatDraft] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [phase, setPhase] = useState<Phase>("idle");
  const [pending, setPending] = useState({ text: "", url: "", title: "Email extraction" });
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState("New chat");
  const [editingTitle, setEditingTitle] = useState(false);
  const [copied, setCopied] = useState("");
  const [standardOpen, setStandardOpen] = useState(false);
  const [model, setModel] = useState("Standard");
  const fileRef = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const saved = localStorage.getItem("genspark-theme");
    if (saved === "light" || saved === "dark") setTheme(saved);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }, [theme]);

  useEffect(() => {
    const path = VIEW_PATHS[view];
    const cur = window.location.pathname.replace(/\/+$/, "") || "/";
    // Keep /extract/:jobId deep links intact while on journal view
    if (view === "journal" && cur.startsWith("/extract/")) return;
    if (cur !== path) {
      window.history.pushState({ view }, "", path);
    }
  }, [view]);

  useEffect(() => {
    const onPop = () => {
      const path = window.location.pathname.replace(/\/+$/, "") || "/";
      if (path.startsWith("/extract/")) {
        setView("journal");
        return;
      }
      const found = (Object.entries(VIEW_PATHS) as [View, string][]).find(([, value]) => value === path);
      if (found) setView(found[0]);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const hasLiveJob = Boolean(
    state?.jobs?.some((j) => j.status === "running" || j.status === "queued"),
  );
  useEffect(() => {
    let stop = false;
    let inFlight = false;
    const pull = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await getWorkspace({ data: { ownerId: authUser?.id } });
        if (!stop) {
          setState(next);
          setError("");
        }
      } catch (err) {
        if (!stop) setError(err instanceof Error ? err.message : "The workspace could not be read.");
      } finally {
        inFlight = false;
      }
    };
    void pull();
    // 0.5s live progress while a job is active; calm 2.5s when idle.
    const id = window.setInterval(() => void pull(), hasLiveJob ? 500 : 2500);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, [authUser?.id, hasLiveJob]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [messages, view]);

  const myJobs = useMemo(() => {
    const jobs = state?.jobs ?? [];
    if (!authUser?.id) return [];
    return jobs.filter((j) => !j.ownerId || j.ownerId === authUser.id);
  }, [state, authUser?.id]);
  const openJob = useMemo(() => myJobs[0] ?? null, [myJobs]);

  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    localStorage.setItem("genspark-theme", next);
  }

  function pushAssistant(text: string) {
    setMessages((prev) => [...prev, { role: "assistant", text }]);
    setView("chat");
  }

  async function submitJob(input: {
    type: "email-extraction" | "ai-agent";
    title: string;
    prompt: string;
    sourceType: "text" | "url" | "sample";
    sourceUrl: string;
    sourceText: string;
    extractMode: ExtractMode;
  }) {
    setBusy(true);
    setError("");
    try {
      const result = await enqueueWorkspaceJob({ data: { ...input, ownerId: authUser?.id } });
      setTitle(input.title);
      return result.note;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not queue that job.";
      if (/credits/i.test(message)) {
        // Credits are not a hard gate anymore
        pushAssistant("Queueing continued. Credits are tracked but not limited.");
        return "";
      }
      setError(message);
      return "";
    } finally {
      setBusy(false);
    }
  }

  async function handleUtterance(text: string) {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setMessages((prev) => [...prev, { role: "user", text: trimmed }]);
    setView("chat");
    setAppsOpen(false);
    setNavOpen(false);
    const lower = trimmed.toLowerCase();

    if (phase === "need-source") {
      const found = trimmed.match(/https?:\/\/\S+/i)?.[0] ?? "";
      if (lower.includes("sample") || lower.includes("joem") || lower.includes("jisem") || lower.includes("drive")) {
        const label = lower.includes("jisem") ? "jisem-journal.com request" : "Joem Journal sample";
        setPending({ text: SAMPLE_SOURCE, url: "", title: `Email extraction from ${label}` });
        setPhase("need-mode");
        pushAssistant("Using the journal sample in your drive. Just the email addresses themselves, or full message details?");
        return;
      }
      setPending({
        text: found ? "" : trimmed,
        url: found,
        title: found ? `Email extraction from ${found.replace(/^https?:\/\//, "").slice(0, 42)} request` : "Email extraction from pasted source",
      });
      setPhase("need-mode");
      pushAssistant(
        found
          ? "Got the page. Should I keep just the email addresses themselves, or full message details (sender, recipient, subject, date, body)?"
          : "Got the text. Just the email addresses themselves, or full message details?",
      );
      return;
    }

    if (phase === "need-mode") {
      const extractMode: ExtractMode = lower.includes("full") || lower.includes("detail") || lower.includes("subject") ? "full-details" : "emails-only";
      setPhase("idle");
      const note = await submitJob({
        type: "email-extraction",
        title: pending.title,
        prompt: trimmed,
        sourceType: pending.url ? "url" : pending.text === SAMPLE_SOURCE ? "sample" : "text",
        sourceUrl: pending.url,
        sourceText: pending.text,
        extractMode,
      });
      if (note) {
        pushAssistant(
          `${note}\n\nThe running processor is left alone. Your job is sent to it.`,
        );
      }
      return;
    }

    if ((lower.includes("extract") && (lower.includes("mail") || lower.includes("email"))) || lower.includes("genmail")) {
      setPhase("need-source");
      setTitle("Email extraction from jisem-journal.com request");
      pushAssistant(ASK);
      return;
    }

    const note = await submitJob({
      type: "ai-agent",
      title: trimmed.slice(0, 72),
      prompt: trimmed,
      sourceType: "text",
      sourceUrl: "",
      sourceText: "",
      extractMode: "emails-only",
    });
    if (note) pushAssistant(note);
  }

  async function onFile(file: File) {
    const text = await file.text();
    setMessages((prev) => [...prev, { role: "user", text: `Uploaded ${file.name}` }]);
    setView("chat");
    setPending({ text: text.slice(0, 80_000), url: "", title: `Email extraction from ${file.name}` });
    setPhase("need-mode");
    setTitle(`Email extraction from ${file.name}`);
    pushAssistant(`Read ${file.name}. Just the email addresses themselves, or full message details?`);
  }

  function closeMenus() {
    setNavOpen(false);
    setAppsOpen(false);
    setAccountOpen(false);
    setStandardOpen(false);
  }

  if (suspended) return <SuspendedPage />;

  if (!signedIn) {
    return (
      <AuthScreen
        onSuspended={() => {
          localStorage.removeItem("genspark-user");
          setAuthUser(null);
          setSuspended(true);
        }}
        onAuthed={(user) => {
          if (!isOwnerEmail(user.email)) {
            localStorage.removeItem("genspark-user");
            setSuspended(true);
            return;
          }
          setAuthUser(user);
          setSignedIn(true);
          localStorage.setItem("genspark-user", JSON.stringify(user));
        }}
      />
    );
  }

  return (
    <div className="flex h-dvh overflow-hidden bg-bg text-fg">
      <Rail
        view={view}
        onHome={() => {
          closeMenus();
          setView("home");
        }}
        onApps={() => {
          setNavOpen(false);
          setAccountOpen(false);
          setAppsOpen((v) => !v);
        }}
        onNav={() => {
          setAppsOpen(false);
          setAccountOpen(false);
          setNavOpen((v) => !v);
        }}
        onHistory={() => {
          closeMenus();
          setView("library");
        }}
        onAccount={() => {
          setNavOpen(false);
          setAppsOpen(false);
          setAccountOpen((v) => !v);
        }}
      />

      <div className="relative flex min-w-0 flex-1 flex-col">
        <SettingsGear />
        {view === "home" ? (
          <Home
            theme={theme}
            draft={draft}
            busy={busy}
            onDraft={setDraft}
            onToggleTheme={toggleTheme}
            onSales={() => setSalesOpen(true)}
            onDeal={() => setUpgradeOpen(true)}
            onPlus={() => {
              setNavOpen(false);
              setAccountOpen(false);
              setAppsOpen((v) => !v);
            }}
            onSend={() => {
              const value = draft;
              setDraft("");
              void handleUtterance(value);
            }}
            onTool={(prompt) => void handleUtterance(prompt)}
            onMic={() => {
              const Ctor =
                (window as unknown as { SpeechRecognition?: new () => SpeechRec; webkitSpeechRecognition?: new () => SpeechRec })
                  .SpeechRecognition ||
                (window as unknown as { webkitSpeechRecognition?: new () => SpeechRec }).webkitSpeechRecognition;
              if (!Ctor) {
                setError("This browser has no speech input. Type instead.");
                return;
              }
              const rec = new Ctor();
              rec.lang = "en-US";
              rec.onresult = (event) => {
                const said = event.results[0]?.[0]?.transcript ?? "";
                if (said) void handleUtterance(said);
              };
              rec.start();
            }}
          />
        ) : null}

        {view === "chat" ? (
          <Chat
            title={title}
            editing={editingTitle}
            messages={messages}
            draft={chatDraft}
            busy={busy}
            model={model}
            standardOpen={standardOpen}
            scroller={scroller}
            copied={copied}
            onTitle={setTitle}
            onEditing={setEditingTitle}
            onDraft={setChatDraft}
            onBack={() => setView("home")}
            onShare={async () => {
              try {
                await navigator.clipboard.writeText(window.location.href);
                setCopied("Link copied");
              } catch {
                setCopied("Could not copy");
              }
            }}
            onCopy={async () => {
              const last = [...messages].reverse().find((m) => m.role === "assistant")?.text ?? "";
              try {
                await navigator.clipboard.writeText(last);
                setCopied("Copied");
              } catch {
                setCopied("Could not copy");
              }
            }}
            onModel={() => setStandardOpen((v) => !v)}
            onPickModel={(name) => {
              setModel(name);
              setStandardOpen(false);
            }}
            onConnectors={() => setView("settings")}
            onPlus={() => setAppsOpen((v) => !v)}
            onSend={() => {
              const value = chatDraft;
              setChatDraft("");
              void handleUtterance(value);
            }}
            onUpgrade={() => setUpgradeOpen(true)}
            onDeal={() => setUpgradeOpen(true)}
            job={openJob}
            onDownload={() => openJob && downloadCsv(openJob)}
            onCancel={(id) => void cancelWorkspaceJob({ data: { id } })}
            onUpload={() => fileRef.current?.click()}
          />
        ) : null}

        {view === "library" ? (
          <Library
            jobs={myJobs}
            queue={state?.queue}
            remoteAlive={Boolean(state?.remoteAlive)}
            onOpen={() => setView("chat")}
            onDownload={downloadCsv}
            onCancel={(id) => void cancelWorkspaceJob({ data: { id } })}
          />
        ) : null}

        {view === "journal" ? (
          <JournalExtractPage
            onBack={() => setView("home")}
            onOpenLibrary={() => setView("library")}
            ownerId={authUser?.id}
            initialJobId={initialJobId}
          />
        ) : null}

        {view === "shopify" ? (
          <ShopifyExtractPage
            onBack={() => setView("home")}
            onOpenLibrary={() => setView("library")}
            ownerId={authUser?.id}
          />
        ) : null}

        {view === "aistudio" ? (
          <AiStudioPage onBack={() => setView("home")} ownerId={authUser?.id} />
        ) : null}

        {view === "scout" ? (
          <MegaScoutPage
            onBack={() => setView("home")}
            onOpenDateLists={() => setView("scoutdates")}
            ownerId={authUser?.id}
          />
        ) : null}

        {view === "scoutdates" ? (
          <ScoutDateListsPage onBack={() => setView("scout")} ownerId={authUser?.id} />
        ) : null}

        {view === "settings" ? (
          <SettingsPanel
            state={state}
            theme={theme}
            onTheme={toggleTheme}
            onBack={() => setView("home")}
          />
        ) : null}

        {error ? (
          <p className="pointer-events-none absolute bottom-24 left-1/2 z-20 w-[min(32rem,calc(100%-2rem))] -translate-x-1/2 rounded-2xl bg-bad/15 px-4 py-2 text-center text-sm text-bad">
            {error}
          </p>
        ) : null}
      </div>

      {navOpen ? (
        <NavFlyout
          onClose={() => setNavOpen(false)}
          onPick={(target) => {
            setNavOpen(false);
            if (target === "mail") void handleUtterance("I need you to extract mail for me can you do that ?");
            else if (target === "settings") setView("settings");
            else if (target === "library") setView("library");
            else setView("home");
          }}
        />
      ) : null}

      {appsOpen ? (
        <AppsPanel
          onClose={() => setAppsOpen(false)}
          onPick={(prompt) => {
            setAppsOpen(false);
            if (prompt === "__OPEN_JOURNAL_EXTRACT__") {
              setView("journal");
              return;
            }
            if (prompt === "__OPEN_SHOPIFY_EXTRACT__") {
              setView("shopify");
              return;
            }
            if (prompt === "__OPEN_AI_STUDIO__") {
              setView("aistudio");
              return;
            }
            if (prompt === "__OPEN_MEGA_SCOUT__") {
              setView("scout");
              return;
            }
            void handleUtterance(prompt);
          }}
          onUpload={() => fileRef.current?.click()}
          onAll={() => {
            setAppsOpen(false);
            setView("library");
          }}
        />
      ) : null}

      {accountOpen ? (
        <AccountCard
          credits={state?.credits ?? 100}
          plan={state?.plan ?? "Business Edition"}
          theme={theme}
          onClose={() => setAccountOpen(false)}
          onUpgrade={() => {
            setAccountOpen(false);
            setUpgradeOpen(true);
          }}
          onLibrary={() => {
            setAccountOpen(false);
            setView("library");
          }}
          onSettings={() => {
            setAccountOpen(false);
            setView("settings");
          }}
          onDownload={() => {
            if (openJob?.emails.length) downloadCsv(openJob);
            else setView("library");
            setAccountOpen(false);
          }}
          onTheme={toggleTheme}
          onSignOut={() => {
            setSignedIn(false);
            setAuthUser(null);
            localStorage.removeItem("genspark-user");
            localStorage.setItem("genspark-signed-in", "0");
            setAccountOpen(false);
          }}
        />
      ) : null}

      {upgradeOpen ? (
        <UpgradeModal
          credits={state?.credits ?? 0}
          onClose={() => setUpgradeOpen(false)}
          onRefill={async () => {
            const next = await refillWorkspaceCredits({ data: {} });
            setState((prev) => (prev ? { ...prev, credits: next.credits } : prev));
            pushAssistant(`Credits are ${next.credits}. Ask again and I’ll queue the extraction without touching the processor.`);
            setUpgradeOpen(false);
          }}
        />
      ) : null}

      {salesOpen ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4" onClick={() => setSalesOpen(false)}>
          <div className="w-full max-w-md rounded-3xl border border-line bg-menu p-6 text-fg" onClick={(event) => event.stopPropagation()}>
            <h2 className="text-lg font-semibold">Contact sales</h2>
            <p className="mt-2 text-sm leading-relaxed text-muted">
              Business Edition keeps two GitHub Actions processors overlapping so the queue never waits on a runner timeout.
            </p>
            <a className="mt-4 inline-flex h-11 items-center rounded-full bg-fg px-4 text-sm font-medium text-bg" href="mailto:afenitobi17@gmail.com">
              Email afenitobi17@gmail.com
            </a>
          </div>
        </div>
      ) : null}

      <input
        ref={fileRef}
        type="file"
        accept=".txt,.csv,.eml,.mbox,.md,.json,.html,.tsv"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void onFile(file);
        }}
      />

      <nav className="fixed inset-x-0 bottom-0 z-30 flex border-t border-line bg-bg/95 backdrop-blur md:hidden">
        <BottomButton label="Home" onClick={() => setView("home")}>
          <House className="size-5" />
        </BottomButton>
        <BottomButton label="Apps" onClick={() => setAppsOpen((v) => !v)}>
          <LayoutGrid className="size-5" />
        </BottomButton>
        <BottomButton label="Library" onClick={() => setView("library")}>
          <FolderClosed className="size-5" />
        </BottomButton>
        <BottomButton label="Relay" onClick={() => setView("settings")}>
          <Settings className="size-5" />
        </BottomButton>
        <BottomButton label={theme === "dark" ? "Light" : "Dark"} onClick={toggleTheme}>
          {theme === "dark" ? <Sun className="size-5" /> : <Moon className="size-5" />}
        </BottomButton>
      </nav>
    </div>
  );
}

type SpeechRec = {
  lang: string;
  start: () => void;
  onresult: (event: { results: { [index: number]: { [index: number]: { transcript: string } } } }) => void;
};

function Mark() {
  return (
    <span className="mx-auto grid size-10 place-items-center rounded-xl bg-white text-black">
      <svg viewBox="0 0 24 24" className="size-5" aria-hidden="true">
        <path fill="currentColor" d="M12 1.5 13.6 10.4 22.5 12 13.6 13.6 12 22.5 10.4 13.6 1.5 12 10.4 10.4Z" />
      </svg>
    </span>
  );
}

function Rail({
  onHome,
  onApps,
  onNav,
  onHistory,
  onAccount,
}: {
  view: View;
  onHome: () => void;
  onApps: () => void;
  onNav: () => void;
  onHistory: () => void;
  onAccount: () => void;
}) {
  return (
    <aside className="hidden w-[68px] shrink-0 flex-col items-center justify-between py-3 md:flex">
      <div className="flex flex-col items-center gap-1.5">
        <button type="button" aria-label="Genspark" onClick={onHome} className="mb-1 grid size-10 place-items-center rounded-xl bg-white text-black">
          <svg viewBox="0 0 24 24" className="size-5" aria-hidden="true">
            <path fill="currentColor" d="M12 1.5 13.6 10.4 22.5 12 13.6 13.6 12 22.5 10.4 13.6 1.5 12 10.4 10.4Z" />
          </svg>
        </button>
        <IconButton label="Menu" onClick={onNav}>
          <Menu className="size-[18px]" />
        </IconButton>
        <IconButton label="Apps" onClick={onApps}>
          <LayoutGrid className="size-[18px]" />
        </IconButton>
        <IconButton label="Home" onClick={onHome} active>
          <House className="size-[18px]" />
        </IconButton>
        <IconButton label="History" onClick={onHistory}>
          <Clock3 className="size-[18px]" />
        </IconButton>
        <IconButton label="More" onClick={onApps}>
          <MoreHorizontal className="size-[18px]" />
        </IconButton>
      </div>
      <div className="flex flex-col items-center gap-3 pb-2">
        <span className="grid size-8 place-items-center rounded-full bg-[#3b82f6] text-white" aria-hidden="true">
          <svg viewBox="0 0 24 24" className="size-4">
            <path fill="currentColor" d="M12 2 14 10 22 12 14 14 12 22 10 14 2 12 10 10Z" />
          </svg>
        </span>
        <button type="button" aria-label="Account" onClick={onAccount} className="grid size-9 place-items-center rounded-full bg-surface-2 text-muted">
          <svg viewBox="0 0 24 24" className="size-5" aria-hidden="true">
            <circle cx="12" cy="9" r="3.2" fill="currentColor" />
            <path fill="currentColor" d="M5 19.2c1.4-2.6 3.8-3.9 7-3.9s5.6 1.3 7 3.9" />
          </svg>
        </button>
      </div>
    </aside>
  );
}

function IconButton({ children, label, onClick, active }: { children: ReactNode; label: string; onClick: () => void; active?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`grid size-10 place-items-center rounded-xl ${active ? "bg-surface-2 text-fg" : "text-muted hover:bg-surface-2 hover:text-fg"}`}
    >
      {children}
    </button>
  );
}

function BottomButton({ children, label, onClick }: { children: ReactNode; label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[10px] text-muted">
      {children}
      {label}
    </button>
  );
}

function SaleClock() {
  const [mounted, setMounted] = useState(false);
  const t = useCountdown(SALE_END);
  useEffect(() => setMounted(true), []);
  const label = mounted ? `${pad(t.d)}d ${pad(t.h)}h ${pad(t.m)}m ${pad(t.s)}s` : "\u00a0";
  return (
    <div className="w-[148px] overflow-hidden rounded-2xl bg-[linear-gradient(160deg,#ff5a45_0%,#ff2a22_42%,#d90d0d_100%)] text-white shadow-xl sm:w-[176px]">
      <p className="px-3 pt-2 text-center text-[11px] font-medium tabular-nums tracking-wide">{label}</p>
      <p className="px-3 text-center text-[10px] font-semibold tracking-[0.14em]">BLACK FRIDAY SALE</p>
      <p className="px-3 pb-2 text-center text-[34px] font-extrabold leading-none tracking-tight">
        50<span className="text-[18px]">%</span> <span className="text-[18px] font-bold">OFF</span>
      </p>
    </div>
  );
}

function Home({
  theme,
  draft,
  busy,
  onDraft,
  onToggleTheme,
  onSales,
  onDeal,
  onPlus,
  onSend,
  onTool,
  onMic,
}: {
  theme: "dark" | "light";
  draft: string;
  busy: boolean;
  onDraft: (value: string) => void;
  onToggleTheme: () => void;
  onSales: () => void;
  onDeal: () => void;
  onPlus: () => void;
  onSend: () => void;
  onTool: (prompt: string) => void;
  onMic: () => void;
}) {
  return (
    <div className="relative min-h-0 flex-1 overflow-y-auto pb-20 md:pb-8">
      <div className="absolute right-16 top-3 z-10 flex items-start gap-2 sm:right-20 sm:top-4">
        <button
          type="button"
          aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          onClick={onToggleTheme}
          className="grid size-10 place-items-center rounded-full border border-line bg-surface text-fg"
        >
          {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
        </button>
        <button type="button" onClick={onSales} className="hidden h-10 items-center rounded-full border border-line px-4 text-sm sm:inline-flex">
          Contact Sales
        </button>
        <SaleClock />
      </div>

      <div className="mx-auto flex min-h-full w-full max-w-[980px] flex-col items-center justify-center px-4 pb-8 pt-28 sm:pt-16">
        <h1 className="flex items-center gap-2 text-center text-[28px] font-bold tracking-tight sm:text-[40px]">
          Genspark AI Workspace 6.0
          <ChevronDown className="size-5 text-muted" />
        </h1>

        <div className="mt-8 w-full max-w-[760px] rounded-[22px] border border-line bg-composer shadow-[0_20px_60px_rgba(0,0,0,0.28)]">
          <div className="flex items-center justify-between gap-3 border-b border-line/80 px-4 py-2 text-[12px] text-muted">
            <p className="truncate">
              BLACK FRIDAY SALE · Lowest price ever: <span className="font-semibold text-sale">50% OFF</span>
            </p>
            <button type="button" onClick={onDeal} className="shrink-0 text-fg">
              Get the Deal ›
            </button>
          </div>
          <label className="sr-only" htmlFor="ask">
            Ask anything, create anything
          </label>
          <textarea
            id="ask"
            rows={3}
            value={draft}
            onChange={(event) => onDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                onSend();
              }
            }}
            placeholder="Ask anything, create anything"
            className="w-full resize-none bg-transparent px-4 py-4 text-[15px] outline-none placeholder:text-muted"
          />
          <div className="flex items-center px-3 pb-3">
            <button type="button" aria-label="Open agents" onClick={onPlus} className="grid size-9 place-items-center rounded-full border border-line text-muted">
              <Plus className="size-4" />
            </button>
            <div className="flex-1" />
            <button type="button" aria-label="Voice" onClick={onMic} className="grid size-9 place-items-center text-muted">
              <Mic className="size-4" />
            </button>
            <button
              type="button"
              aria-label="Send"
              disabled={busy || !draft.trim()}
              onClick={onSend}
              className="grid size-9 place-items-center rounded-full bg-surface-2 text-fg disabled:opacity-40"
            >
              <ArrowUp className="size-4" />
            </button>
          </div>
        </div>

        <div className="mt-8 flex w-full gap-2 overflow-x-auto pb-2 sm:justify-center">
          <ToolCol label="AI SUPER TEAM" names={["Spark", "GPT", "Claude", "Gemini"]} onClick={() => onTool("Super agent: plan the next extraction")}>
            <span className="flex items-center gap-1 rounded-full bg-surface-2 px-2 py-1.5">
              <Dot color="#f4f4f4" symbol="spark" />
              <Dot color="#d8d8d8" symbol="knot" />
              <Dot color="#e8843c" symbol="sun" />
              <Dot color="#8b7cff" symbol="gem" />
            </span>
          </ToolCol>
          <ToolCol label="AI MEDIA STUDIO" badge="New" names={["Video", "Image", "Audio", "3D"]} onClick={() => onTool("Media studio: outline a short from this research")}>
            <span className="flex items-center gap-1.5 rounded-2xl bg-surface-2 px-2 py-1.5">
              <Dot color="#f5a524" symbol="play" />
              <Dot color="#c084fc" symbol="image" />
              <Dot color="#f472b6" symbol="audio" />
              <Dot color="#22d3ee" symbol="cube" />
            </span>
          </ToolCol>
          <ToolCol label="AI OFFICE SUITE" names={["Slides", "Sheets", "Docs"]} onClick={() => onTool("I need you to extract mail for me can you do that ?")}>
            <span className="flex items-center gap-3 px-1">
              <Dot color="#f5a524" symbol="slides" />
              <Dot color="#34d399" symbol="grid" />
              <Dot color="#60a5fa" symbol="doc" />
            </span>
          </ToolCol>
          <ToolCol label="AI BUILD SUITE" names={["Design", "Code"]} onClick={() => onTool("Code: inspect the extractor and queue a follow-up")}>
            <span className="flex items-center gap-3 px-1">
              <Dot color="#818cf8" symbol="pen" />
              <Dot color="#38bdf8" symbol="code" />
            </span>
          </ToolCol>
          <ToolCol label="MORE" names={["AI Chat", "Meeting Notes", "All Agents"]} onClick={() => onTool("AI chat: what can this workspace extract?")}>
            <span className="flex items-center gap-3 px-1">
              <Dot color="#60a5fa" symbol="chat" />
              <Dot color="#34d399" symbol="notes" />
              <Dot color="#e5e5e5" symbol="spark" />
            </span>
          </ToolCol>
        </div>
      </div>
    </div>
  );
}

function ToolCol({
  label,
  badge,
  names,
  children,
  onClick,
}: {
  label: string;
  badge?: string;
  names: string[];
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <button type="button" onClick={onClick} className="flex min-w-[150px] flex-1 flex-col items-center gap-2 border-line px-2 text-center sm:border-l first:sm:border-l-0">
      <span className="flex items-center gap-1 text-[10px] font-medium tracking-[0.12em] text-muted">
        {label}
        {badge ? <span className="rounded bg-sale px-1 py-0.5 text-[9px] font-bold tracking-normal text-white">{badge}</span> : null}
      </span>
      {children}
      <span className="text-[11px] text-muted">{names.join(" · ")}</span>
    </button>
  );
}

function Dot({ color, symbol }: { color: string; symbol: string }) {
  return (
    <span className="grid size-7 place-items-center rounded-lg" style={{ color }} aria-hidden="true">
      <Mini symbol={symbol} />
    </span>
  );
}

function Mini({ symbol }: { symbol: string }) {
  if (symbol === "spark") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="currentColor" d="M12 2 13.4 10.6 22 12 13.4 13.4 12 22 10.6 13.4 2 12 10.6 10.6Z" />
      </svg>
    );
  }
  if (symbol === "knot") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <circle cx="8" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.7" />
        <circle cx="16" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.7" />
      </svg>
    );
  }
  if (symbol === "sun") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="currentColor" d="M12 7.2 13.1 2h-2.2L12 7.2Zm0 9.6 1.1 5.2h-2.2L12 16.8ZM4.6 6.1l3.6 3.6-1.5 1.5L3 7.6l1.6-1.5Zm11.2 8.2 3.6 3.6-1.6 1.5-3.6-3.6 1.6-1.5ZM2 13.1h5.2v-2.2H2v2.2Zm14.8 0H22v-2.2h-5.2v2.2ZM6.7 15.9 3.1 19.5 4.6 21l3.6-3.6-1.5-1.5Zm8.2-11.2L18.5 1.1 20 2.6l-3.6 3.6-1.5-1.5Z" />
      </svg>
    );
  }
  if (symbol === "gem") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="currentColor" d="M12 2 14.2 9.8 22 12 14.2 14.2 12 22 9.8 14.2 2 12 9.8 9.8Z" />
      </svg>
    );
  }
  if (symbol === "play") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="currentColor" d="M8 5.5v13l11-6.5L8 5.5Z" />
      </svg>
    );
  }
  if (symbol === "image") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <rect x="3" y="5" width="18" height="14" rx="2" fill="none" stroke="currentColor" strokeWidth="1.7" />
        <circle cx="9" cy="10" r="1.4" fill="currentColor" />
      </svg>
    );
  }
  if (symbol === "audio") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="currentColor" d="M4 10h2v4H4zm4-3h2v10H8zm4 2h2v6h-2zm4-4h2v14h-2z" />
      </svg>
    );
  }
  if (symbol === "cube") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="currentColor" d="M12 2 21 7v10l-9 5-9-5V7l9-5Zm0 2.3L6 8.2v7.6l6 3.3 6-3.3V8.2L12 4.3Z" />
      </svg>
    );
  }
  if (symbol === "slides") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <rect x="3" y="6" width="14" height="10" rx="1.5" fill="currentColor" opacity="0.9" />
        <rect x="7" y="8" width="14" height="10" rx="1.5" fill="currentColor" />
      </svg>
    );
  }
  if (symbol === "grid") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="currentColor" d="M4 4h6v6H4zm10 0h6v6h-6zM4 14h6v6H4zm10 0h6v6h-6z" />
      </svg>
    );
  }
  if (symbol === "doc") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="currentColor" d="M7 3h7l5 5v13H7V3Zm7 1.5V9h4.5" />
      </svg>
    );
  }
  if (symbol === "pen") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="currentColor" d="M14 4.5 19.5 10 9 20.5H3.5V15L14 4.5Z" />
      </svg>
    );
  }
  if (symbol === "code") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="none" stroke="currentColor" strokeWidth="1.8" d="M9 8 5 12l4 4M15 8l4 4-4 4" />
      </svg>
    );
  }
  if (symbol === "chat") {
    return (
      <svg viewBox="0 0 24 24" className="size-4">
        <path fill="currentColor" d="M5 5h14v10H8l-3 3V5Z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" className="size-4">
      <path fill="currentColor" d="M6 3h9l5 5v13H6V3Zm2 6h6v1.5H8V9Zm0 3h8v1.5H8V12Zm0 3h5v1.5H8V15Z" />
    </svg>
  );
}

function Chat({
  title,
  editing,
  messages,
  draft,
  busy,
  model,
  standardOpen,
  scroller,
  copied,
  onTitle,
  onEditing,
  onDraft,
  onBack,
  onShare,
  onCopy,
  onModel,
  onPickModel,
  onConnectors,
  onPlus,
  onSend,
  onUpgrade,
  onDeal,
  job,
  onDownload,
  onCancel,
  onUpload,
}: {
  title: string;
  editing: boolean;
  messages: ChatMsg[];
  draft: string;
  busy: boolean;
  model: string;
  standardOpen: boolean;
  scroller: React.RefObject<HTMLDivElement | null>;
  copied: string;
  onTitle: (value: string) => void;
  onEditing: (value: boolean) => void;
  onDraft: (value: string) => void;
  onBack: () => void;
  onShare: () => void;
  onCopy: () => void;
  onModel: () => void;
  onPickModel: (name: string) => void;
  onConnectors: () => void;
  onPlus: () => void;
  onSend: () => void;
  onUpgrade: () => void;
  onDeal: () => void;
  job: Job | null;
  onDownload: () => void;
  onCancel: (id: string) => void;
  onUpload: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col pb-16 md:pb-0">
      <header className="flex items-center gap-1 px-2 py-2 pr-14 sm:px-4 sm:pr-16">
        <button type="button" aria-label="Back" onClick={onBack} className="grid size-10 place-items-center text-muted">
          ‹
        </button>
        <div className="flex min-w-0 flex-1 items-center justify-center gap-1">
          {editing ? (
            <input
              autoFocus
              value={title}
              onChange={(event) => onTitle(event.target.value)}
              onBlur={() => onEditing(false)}
              className="w-full max-w-md rounded-lg bg-surface px-2 py-1 text-center text-sm outline-none"
            />
          ) : (
            <button type="button" onClick={() => onEditing(true)} className="flex max-w-[70%] items-center gap-1 truncate text-sm">
              <span className="truncate">{title}</span>
              <Pencil className="size-3.5 shrink-0 text-muted" />
            </button>
          )}
        </div>
        <button type="button" onClick={onShare} className="hidden h-9 items-center gap-1 rounded-full border border-line px-3 text-xs sm:inline-flex">
          <Share2 className="size-3.5" /> Share
        </button>
        <button type="button" aria-label="Copy answer" onClick={onCopy} className="grid size-9 place-items-center rounded-full border border-line">
          <Copy className="size-3.5" />
        </button>
        <button type="button" aria-label="More" onClick={onConnectors} className="grid size-9 place-items-center rounded-full border border-line">
          <MoreHorizontal className="size-4" />
        </button>
      </header>
      {copied ? <p className="px-4 text-center text-xs text-muted">{copied}</p> : null}

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-8">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
          {messages.length === 0 ?           <p className="text-sm text-muted">Ask for an extraction or a build.</p> : null}
          {messages.map((message, index) => (
            <div key={`${message.role}-${index}`} className={message.role === "user" ? "flex justify-end" : ""}>
              <div
                className={`max-w-[92%] whitespace-pre-wrap text-[15px] leading-relaxed ${
                  message.role === "user" ? "rounded-full bg-bubble px-4 py-2.5 text-bubble-fg" : "text-fg"
                }`}
              >
                {message.text.split("upgrade").length > 1 && message.role === "assistant" ? (
                  <>
                    {message.text.split("upgrade")[0]}
                    <button type="button" className="text-[#6ea8ff] underline" onClick={onUpgrade}>
                      upgrade
                    </button>
                  </>
                ) : (
                  message.text
                )}
              </div>
            </div>
          ))}
          {phaseNeedsFile(messages) ? (
            <button type="button" onClick={onUpload} className="w-fit rounded-full border border-line px-3 py-2 text-sm text-muted">
              Upload a file
            </button>
          ) : null}
          {job && (job.emails.length > 0 || job.status !== "queued") ? <JobCard job={job} onDownload={onDownload} onCancel={onCancel} /> : null}
        </div>
      </div>

      <div className="px-3 pb-3 sm:px-6">
        <div className="mx-auto w-full max-w-3xl">
          <button type="button" aria-label="Jump to latest" onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight })} className="mx-auto mb-2 grid size-8 place-items-center rounded-full bg-white text-black shadow">
            <ChevronDown className="size-4" />
          </button>
          <div className="rounded-[22px] border border-line bg-composer shadow-2xl">
            <div className="flex items-center justify-between gap-3 px-4 py-2 text-[12px] text-muted">
              <p className="truncate">
                BLACK FRIDAY SALE · Lowest price ever: <span className="font-semibold text-sale">50% OFF</span>
              </p>
              <button type="button" onClick={onDeal}>
                Get the Deal ›
              </button>
            </div>
            <textarea
              rows={2}
              value={draft}
              onChange={(event) => onDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  onSend();
                }
              }}
              placeholder="Ask anything, create anything"
              className="w-full resize-none bg-transparent px-4 py-2 text-[15px] outline-none placeholder:text-muted"
            />
            <div className="relative flex items-center gap-2 px-3 pb-3">
              <button type="button" aria-label="Add" onClick={onPlus} className="grid size-9 place-items-center rounded-full border border-line">
                <Plus className="size-4" />
              </button>
              <button type="button" onClick={onModel} className="inline-flex h-9 items-center gap-1 rounded-full border border-line px-3 text-sm">
                <span className="text-muted">⌂</span> {model} <ChevronDown className="size-3.5 text-muted" />
              </button>
              <button type="button" onClick={onConnectors} className="inline-flex h-9 items-center gap-1 rounded-full border border-line px-3 text-sm">
                <LayoutGrid className="size-3.5" /> Connectors
              </button>
              {standardOpen ? (
                <div className="absolute bottom-12 left-12 z-10 w-44 rounded-2xl border border-line bg-menu p-1 shadow-xl">
                  {["Standard", "Extraction", "Agent"].map((name) => (
                    <button key={name} type="button" onClick={() => onPickModel(name)} className="block w-full rounded-xl px-3 py-2 text-left text-sm hover:bg-surface-2">
                      {name}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="flex-1" />
              <Mic className="size-4 text-muted" />
              <button type="button" aria-label="Send message" disabled={busy || !draft.trim()} onClick={onSend} className="grid size-9 place-items-center rounded-full bg-surface-2 disabled:opacity-40">
                <ArrowUp className="size-4" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function phaseNeedsFile(messages: ChatMsg[]) {
  const last = messages[messages.length - 1];
  return last?.role === "assistant" && last.text.includes("uploaded file");
}

function JobCard({ job, onDownload, onCancel }: { job: Job; onDownload: () => void; onCancel: (id: string) => void }) {
  return (
    <section className="rounded-2xl border border-line bg-surface p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium">
          {job.title} · <span className="uppercase tracking-wide text-muted">{statusLabel(job.status)}</span>
        </p>
        <div className="flex gap-2">
          {job.emails.length > 0 ? (
            <button type="button" onClick={onDownload} className="inline-flex h-9 items-center gap-1 rounded-full border border-line px-3">
              <Download className="size-3.5" /> CSV
            </button>
          ) : null}
          {job.status === "queued" ? (
            <button type="button" onClick={() => onCancel(job.id)} className="h-9 rounded-full border border-line px-3">
              Cancel
            </button>
          ) : null}
        </div>
      </div>
      <p className="mt-2 text-muted">{job.stage}</p>
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-surface-2">
        <div className="h-full bg-fg" style={{ width: `${job.progress}%` }} />
      </div>
      {job.emails.length > 0 ? (
        <ul className="mt-3 space-y-1">
          {job.emails.slice(0, 8).map((hit) => (
            <li key={hit.email}>
              {job.extractMode === "full-details" ? (
                <>
                  <span className="font-medium">{hit.name || "Name unavailable"}</span>
                  <span className="text-muted"> · {hit.email}</span>
                </>
              ) : (
                <span className="font-medium">{hit.email}</span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {job.resultText && job.type !== "email-extraction" ? <p className="mt-3 whitespace-pre-wrap leading-relaxed">{sanitizeHarnessText(job.resultText)}</p> : null}
    </section>
  );
}

function Library({
  jobs,
  queue,
  remoteAlive,
  onOpen,
  onDownload,
  onCancel,
}: {
  jobs: Job[];
  queue?: string;
  remoteAlive?: boolean;
  onOpen: () => void;
  onDownload: (job: Job) => void;
  onCancel: (id: string) => void;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 pb-24 sm:px-8">
      <div className="mx-auto w-full max-w-3xl">
        <h1 className="text-2xl font-semibold">My Library</h1>
        <p className="mt-1 text-sm text-muted">
          Your journal / Shopify extractions and harness jobs ·{" "}
          {queue === "mongodb" ? "MongoDB queue" : "Preview queue"} ·{" "}
          {remoteAlive ? "GitHub processor is live" : "Preview processor is listening"}
        </p>
        <p className="mt-2 text-xs text-muted">
          Tip: live bulk progress is also under Extract Email → <span className="font-medium">Extraction history</span>.
        </p>
        <ul className="mt-5 flex flex-col gap-3">
          {jobs.length === 0 ? (
            <li className="rounded-2xl border border-dashed border-line px-4 py-8 text-sm text-muted">
              No jobs for this account yet. Open <span className="font-medium">Extract Email</span> or <span className="font-medium">AI Studio</span>, send a request, then return here.
            </li>
          ) : null}
          {jobs.map((job) => (
            <li key={job.id} className="rounded-2xl border border-line bg-surface p-4">
              <div className="flex items-start justify-between gap-2">
                <button type="button" onClick={onOpen} className="text-left font-medium">
                  {job.title}
                </button>
                <span className="shrink-0 rounded-full bg-menu px-2 py-0.5 text-[10px] uppercase tracking-wide text-muted">
                  {job.type === "email-extraction"
                    ? "journal"
                    : job.type === "shopify-extraction"
                      ? "shopify"
                      : job.type === "ai-agent"
                        ? "ai"
                        : job.type}
                </span>
              </div>
              <p className="mt-1 text-sm text-muted">
                {statusLabel(job.status)} · {job.stage}
              </p>
              <p className="mt-1 text-sm font-medium">
                {(job.emailsTotal ?? (job.emails || []).length)} email{(job.emailsTotal ?? (job.emails || []).length) === 1 ? "" : "s"}
                {job.targetEmails ? ` · target ${job.targetEmails}` : ""}
              </p>
              <div className="mt-3 flex gap-2">
                {(job.emails || []).length > 0 ? (
                  <button type="button" onClick={() => onDownload(job)} className="h-9 rounded-full border border-line px-3 text-sm">
                    Download CSV
                  </button>
                ) : null}
                {job.status === "queued" ? (
                  <button type="button" onClick={() => onCancel(job.id)} className="h-9 rounded-full border border-line px-3 text-sm">
                    Cancel
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

type GeminiKeyPublic = {
  id: string;
  label: string;
  tail: string;
  enabled: boolean;
  totalTokens: number;
  models: { id: string; name: string; dailyTokenLimit: number; usedToday: number; callsToday: number; remaining: number }[];
};

function SettingsGear() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label="Project settings"
        title="Project settings and Gemini API keys"
        onClick={() => setOpen(true)}
        className="fixed right-3 top-3 z-40 grid size-10 place-items-center rounded-full border border-line bg-surface text-fg shadow-lg hover:bg-surface-2"
      >
        <Settings className="size-4" />
      </button>
      {open ? <SettingsModal onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function SettingsModal({ onClose }: { onClose: () => void }) {
  const [rows, setRows] = useState<{ name: string; set: boolean; source: string; tail: string }[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [newName, setNewName] = useState("");
  const [newValue, setNewValue] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState("");
  const [keys, setKeys] = useState<GeminiKeyPublic[]>([]);
  const [keyLabel, setKeyLabel] = useState("");
  const [keyValue, setKeyValue] = useState("");
  const [keyNote, setKeyNote] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);

  async function refreshProject() {
    try {
      setRows(await getProjectSettings());
    } catch (err) {
      setNote(err instanceof Error ? err.message : "Could not load project settings.");
    }
  }

  async function refreshKeys() {
    try {
      setKeys((await getGeminiKeys()) as GeminiKeyPublic[]);
    } catch {
      /* ignore */
    }
  }

  useEffect(() => {
    void refreshProject();
    void refreshKeys();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function saveVar(name: string, value: string) {
    if (!name.trim()) return;
    setBusy(name);
    setNote("");
    try {
      await saveProjectSetting({ data: { name: name.trim(), value: value.trim() } });
      setDrafts((prev) => ({ ...prev, [name]: "" }));
      await refreshProject();
      setNote(value.trim() ? `${name} saved.` : `${name} cleared.`);
    } catch (err) {
      setNote(err instanceof Error ? err.message : "Could not save variable.");
    } finally {
      setBusy("");
    }
  }

  async function addKey() {
    if (keyValue.trim().length < 20) return;
    setKeyBusy(true);
    setKeyNote("");
    try {
      await addWorkspaceGeminiKey({ data: { key: keyValue.trim(), label: keyLabel.trim() || undefined } });
      setKeyValue("");
      setKeyLabel("");
      setKeyNote("Key added. The Gemini CLI will rotate it with the other keys.");
      await refreshKeys();
    } catch (err) {
      setKeyNote(err instanceof Error ? err.message : "Could not add key.");
    } finally {
      setKeyBusy(false);
    }
  }

  const activeKeys = keys.filter((k) => k.enabled).length;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/60 p-3 sm:p-6" onClick={onClose}>
      <div
        className="my-auto w-full max-w-3xl overflow-hidden rounded-3xl border border-line bg-bg text-fg shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div>
            <h2 className="text-lg font-semibold">Project settings</h2>
            <p className="text-[11px] text-muted">Secrets stay on the server. Saved values are used when the server env does not set them.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close settings" className="grid size-9 place-items-center rounded-full border border-line">
            <X className="size-4" />
          </button>
        </div>

        <div className="max-h-[75vh] space-y-6 overflow-y-auto p-4">
          <section>
            <h3 className="text-sm font-semibold">Project secrets · environment variables</h3>
            {note ? <p className="mt-1 text-xs text-muted">{note}</p> : null}
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[520px] border-collapse text-left text-xs">
                <thead className="text-[10px] uppercase tracking-wide text-muted">
                  <tr>
                    <th className="pb-2 pr-2 font-medium">Variable</th>
                    <th className="pb-2 pr-2 font-medium">Value</th>
                    <th className="pb-2 font-medium">Status</th>
                    <th className="pb-2" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.name} className="border-t border-line align-middle">
                      <td className="py-2 pr-2 font-mono text-[11px]">{row.name}</td>
                      <td className="py-2 pr-2">
                        <input
                          type="password"
                          autoComplete="off"
                          value={drafts[row.name] || ""}
                          onChange={(event) => setDrafts((prev) => ({ ...prev, [row.name]: event.target.value }))}
                          placeholder={row.set ? `${row.source === "server" ? "Set on server" : "Saved"} · ${row.tail} — paste to replace` : "Paste value"}
                          className="h-9 w-full min-w-[180px] rounded-lg border border-line bg-menu px-2 text-xs outline-none focus:border-indigo"
                        />
                      </td>
                      <td className="whitespace-nowrap py-2 pr-2 text-muted">
                        {row.set ? (row.source === "server" ? "Set on server" : "Saved") : "Not set"}
                      </td>
                      <td className="whitespace-nowrap py-2">
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            disabled={busy === row.name || !(drafts[row.name] || "").trim()}
                            onClick={() => void saveVar(row.name, drafts[row.name] || "")}
                            className="rounded-full bg-fg px-3 py-1 text-[11px] font-medium text-bg disabled:opacity-40"
                          >
                            {busy === row.name ? "Saving…" : "Save"}
                          </button>
                          {row.source === "saved" ? (
                            <button
                              type="button"
                              disabled={busy === row.name}
                              onClick={() => void saveVar(row.name, "")}
                              className="rounded-full border border-line px-3 py-1 text-[11px] text-red-500"
                            >
                              Remove
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                  <tr className="border-t border-line">
                    <td className="py-2 pr-2">
                      <input
                        value={newName}
                        onChange={(event) => setNewName(event.target.value.toUpperCase())}
                        placeholder="NEW_VARIABLE"
                        className="h-9 w-full rounded-lg border border-line bg-menu px-2 font-mono text-[11px] outline-none focus:border-indigo"
                      />
                    </td>
                    <td className="py-2 pr-2">
                      <input
                        type="password"
                        autoComplete="off"
                        value={newValue}
                        onChange={(event) => setNewValue(event.target.value)}
                        placeholder="Value"
                        className="h-9 w-full rounded-lg border border-line bg-menu px-2 text-xs outline-none focus:border-indigo"
                      />
                    </td>
                    <td className="py-2 pr-2 text-muted">New</td>
                    <td className="py-2">
                      <button
                        type="button"
                        disabled={!newName.trim() || !newValue.trim() || busy === newName.trim()}
                        onClick={() => {
                          const name = newName.trim();
                          const value = newValue.trim();
                          setBusy(name);
                          void (async () => {
                            try {
                              await saveProjectSetting({ data: { name, value } });
                              setNewName("");
                              setNewValue("");
                              await refreshProject();
                              setNote(`${name} saved.`);
                            } catch (err) {
                              setNote(err instanceof Error ? err.message : "Could not save variable.");
                            } finally {
                              setBusy("");
                            }
                          })();
                        }}
                        className="rounded-full border border-line px-3 py-1 text-[11px]"
                      >
                        Add
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <h3 className="text-sm font-semibold">My Gemini API keys</h3>
            <p className="mt-1 text-xs text-muted">
              {activeKeys} active key{activeKeys === 1 ? "" : "s"}. The Gemini CLI and model list use all active keys and mix them — it picks the key with the most remaining daily tokens.
            </p>
            {keyNote ? <p className="mt-1 text-xs text-muted">{keyNote}</p> : null}
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[520px] border-collapse text-left text-xs">
                <thead className="text-[10px] uppercase tracking-wide text-muted">
                  <tr>
                    <th className="pb-2 pr-2 font-medium">Label</th>
                    <th className="pb-2 pr-2 font-medium">Key</th>
                    <th className="pb-2 pr-2 font-medium">Used today</th>
                    <th className="pb-2 pr-2 font-medium">Status</th>
                    <th className="pb-2" />
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => {
                    const usedToday = k.models.reduce((sum, m) => sum + m.usedToday, 0);
                    return (
                      <tr key={k.id} className="border-t border-line align-middle">
                        <td className="py-2 pr-2 font-medium">{k.label}</td>
                        <td className="py-2 pr-2 font-mono text-[11px] text-muted">{k.tail}</td>
                        <td className="whitespace-nowrap py-2 pr-2 text-muted">{usedToday.toLocaleString()} tok · {k.totalTokens.toLocaleString()} total</td>
                        <td className="whitespace-nowrap py-2 pr-2">
                          <span className={k.enabled ? "text-green-500" : "text-muted"}>{k.enabled ? "Active" : "Off"}</span>
                        </td>
                        <td className="whitespace-nowrap py-2">
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                void (async () => {
                                  await toggleWorkspaceGeminiKey({ data: { id: k.id, enabled: !k.enabled } });
                                  await refreshKeys();
                                })();
                              }}
                              className="rounded-full border border-line px-3 py-1 text-[11px]"
                            >
                              {k.enabled ? "Disable" : "Enable"}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                void (async () => {
                                  await removeWorkspaceGeminiKey({ data: { id: k.id } });
                                  await refreshKeys();
                                })();
                              }}
                              className="rounded-full border border-line px-3 py-1 text-[11px] text-red-500"
                            >
                              Remove
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {keys.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-3 text-muted">No keys saved here yet. Add one below.</td>
                    </tr>
                  ) : null}
                  <tr className="border-t border-line">
                    <td className="py-2 pr-2">
                      <input
                        value={keyLabel}
                        onChange={(event) => setKeyLabel(event.target.value)}
                        placeholder="Label (optional)"
                        className="h-9 w-full rounded-lg border border-line bg-menu px-2 text-xs outline-none focus:border-indigo"
                      />
                    </td>
                    <td className="py-2 pr-2">
                      <input
                        type="password"
                        autoComplete="off"
                        value={keyValue}
                        onChange={(event) => setKeyValue(event.target.value)}
                        placeholder="AIza… API key"
                        className="h-9 w-full rounded-lg border border-line bg-menu px-2 text-xs outline-none focus:border-indigo"
                      />
                    </td>
                    <td className="py-2 pr-2 text-muted">New</td>
                    <td className="py-2 pr-2" />
                    <td className="py-2">
                      <button
                        type="button"
                        disabled={keyBusy || keyValue.trim().length < 20}
                        onClick={() => void addKey()}
                        className="rounded-full bg-fg px-3 py-1 text-[11px] font-medium text-bg disabled:opacity-40"
                      >
                        {keyBusy ? "Saving…" : "Add key"}
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function SettingsPanel({ state, theme, onTheme, onBack }: { state: WorkspaceState | null; theme: "dark" | "light"; onTheme: () => void; onBack: () => void }) {
  const relay = state?.relay;
  const [token, setToken] = useState("");
  const [repo, setRepo] = useState(relay?.repo || "afeni-67/genspark");
  const [branch, setBranch] = useState(relay?.branch || "main");
  const [mongoUri, setMongoUri] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [geminiKeys, setGeminiKeys] = useState<
    {
      id: string;
      label: string;
      tail: string;
      enabled: boolean;
      totalTokens: number;
      models: { id: string; name: string; dailyTokenLimit: number; usedToday: number; callsToday: number; remaining: number }[];
    }[]
  >([]);
  const [geminiModels, setGeminiModels] = useState<{ id: string; name: string; dailyTokenLimit: number; contextWindow: number }[]>([]);
  const [newKey, setNewKey] = useState("");
  const [newKeyLabel, setNewKeyLabel] = useState("");
  const [keyNote, setKeyNote] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);

  async function refreshGemini() {
    try {
      const [keys, models] = await Promise.all([getGeminiKeys(), getGeminiModels()]);
      setGeminiKeys(keys as typeof geminiKeys);
      setGeminiModels(models as typeof geminiModels);
    } catch {
      /* ignore until deploy */
    }
  }

  useEffect(() => {
    void refreshGemini();
  }, []);

  useEffect(() => {
    if (relay?.repo) setRepo(relay.repo);
    if (relay?.branch) setBranch(relay.branch);
  }, [relay?.repo, relay?.branch]);

  async function start() {
    setBusy(true);
    setNote("");
    try {
      await armProcessorRelay({ data: { token, repo, branch, mongoUri } });
      setToken("");
      setMongoUri("");
      setNote("Controlled processors armed. At most one Gemini CLI harness and one 15-worker email matrix run at a time.");
    } catch (err) {
      setNote(err instanceof Error ? err.message : "Could not arm the relay.");
    } finally {
      setBusy(false);
    }
  }

  const workers = (state?.workers ?? []).filter((worker) => worker.kind === "github");

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 pb-24 sm:px-8">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-5">
        <div className="flex items-center justify-between">
          <h1 className="text-2xl font-semibold">Settings</h1>

          <section className="mt-6 rounded-3xl border border-line bg-surface p-4">
            <h2 className="text-sm font-semibold">Gemini API keys · multi-key rotation</h2>
            <p className="mt-1 text-xs text-muted">
              Add multiple keys. The agent rotates to the key with the most remaining daily tokens for the selected model.
              Usage is tracked per key × model.
            </p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <input
                type="password"
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                placeholder="AIza… API key"
                className="h-11 flex-1 rounded-xl border border-line bg-bg px-3 text-sm outline-none"
              />
              <input
                value={newKeyLabel}
                onChange={(e) => setNewKeyLabel(e.target.value)}
                placeholder="Label (optional)"
                className="h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm outline-none sm:w-40"
              />
              <button
                type="button"
                disabled={keyBusy || newKey.trim().length < 20}
                onClick={() => {
                  void (async () => {
                    setKeyBusy(true);
                    setKeyNote("");
                    try {
                      await addWorkspaceGeminiKey({ data: { key: newKey.trim(), label: newKeyLabel.trim() || undefined } });
                      setNewKey("");
                      setNewKeyLabel("");
                      setKeyNote("Key added.");
                      await refreshGemini();
                    } catch (err) {
                      setKeyNote(err instanceof Error ? err.message : "Could not add key");
                    } finally {
                      setKeyBusy(false);
                    }
                  })();
                }}
                className="h-11 rounded-full bg-fg px-4 text-sm font-medium text-bg disabled:opacity-40"
              >
                {keyBusy ? "Saving…" : "Add key"}
              </button>
            </div>
            {keyNote ? <p className="mt-2 text-xs text-muted">{keyNote}</p> : null}

            <div className="mt-4 space-y-3">
              {geminiKeys.length === 0 ? (
                <p className="text-sm text-muted">No keys yet. Add at least one Gemini API key.</p>
              ) : (
                geminiKeys.map((k) => (
                  <div key={k.id} className="rounded-2xl border border-line bg-bg p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-medium">{k.label} <span className="text-muted">({k.tail})</span></p>
                        <p className="text-xs text-muted">{k.totalTokens.toLocaleString()} tokens tracked · {k.enabled ? "enabled" : "disabled"}</p>
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          className="rounded-full border border-line px-3 py-1 text-xs"
                          onClick={() => {
                            void (async () => {
                              await toggleWorkspaceGeminiKey({ data: { id: k.id, enabled: !k.enabled } });
                              await refreshGemini();
                            })();
                          }}
                        >
                          {k.enabled ? "Disable" : "Enable"}
                        </button>
                        <button
                          type="button"
                          className="rounded-full border border-line px-3 py-1 text-xs text-red-500"
                          onClick={() => {
                            void (async () => {
                              await removeWorkspaceGeminiKey({ data: { id: k.id } });
                              await refreshGemini();
                            })();
                          }}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                    <ul className="mt-2 grid gap-1 sm:grid-cols-2">
                      {k.models.map((m) => (
                        <li key={m.id} className="rounded-xl bg-surface-2 px-2 py-1.5 text-[11px]">
                          <span className="font-medium">{m.name}</span>
                          <span className="mt-0.5 block text-muted">
                            {m.usedToday.toLocaleString()} / {m.dailyTokenLimit.toLocaleString()} tokens today · {m.callsToday} calls · {m.remaining.toLocaleString()} left
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))
              )}
            </div>

            <div className="mt-4">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Available Gemini models</h3>
              <ul className="mt-2 grid gap-1 sm:grid-cols-2">
                {(geminiModels.length ? geminiModels : [
                  { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", dailyTokenLimit: 2000000, contextWindow: 1048576 },
                  { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", dailyTokenLimit: 1000000, contextWindow: 1048576 },
                ]).map((m) => (
                  <li key={m.id} className="rounded-xl border border-line px-3 py-2 text-xs">
                    <span className="font-medium">{m.name}</span>
                    <span className="mt-0.5 block text-muted">{m.id} · ctx {(m.contextWindow / 1000).toFixed(0)}k · soft cap {m.dailyTokenLimit.toLocaleString()} tok/day</span>
                  </li>
                ))}
              </ul>
            </div>
          </section>
          <button type="button" onClick={onBack} className="text-sm text-muted">
            Back
          </button>
        </div>

        <section className="rounded-3xl border border-line bg-surface p-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="font-medium">Appearance</h2>
              <p className="text-sm text-muted">{theme === "dark" ? "Dark" : "Light"} mode</p>
            </div>
            <button type="button" onClick={onTheme} className="inline-flex h-10 items-center gap-2 rounded-full border border-line px-3 text-sm">
              {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
              {theme === "dark" ? "Light mode" : "Dark mode"}
            </button>
          </div>
        </section>

        <section className="rounded-3xl border border-line bg-surface p-4">
          <h2 className="font-medium">Controlled processors</h2>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            Paste a GitHub token. The controller keeps at most two processor runs alive: one Gemini CLI harness and one 15-worker email matrix. Jobs only enter MongoDB; a job never dispatches Actions by itself.
          </p>
          <label className="mt-4 block text-xs text-muted">
            GitHub token
            <input
              type="password"
              autoComplete="off"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder={relay?.tokenSet ? "Token saved on the server — paste to replace" : "github_pat_…"}
              className="mt-1 h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm text-fg outline-none"
            />
          </label>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="block text-xs text-muted">
              Repository
              <input value={repo} onChange={(event) => setRepo(event.target.value)} className="mt-1 h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm text-fg outline-none" />
            </label>
            <label className="block text-xs text-muted">
              Branch
              <input value={branch} onChange={(event) => setBranch(event.target.value)} className="mt-1 h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm text-fg outline-none" />
            </label>
          </div>
          <label className="mt-3 block text-xs text-muted">
            MongoDB URL (same database the runner uses)
            <input
              type="password"
              autoComplete="off"
              value={mongoUri}
              onChange={(event) => setMongoUri(event.target.value)}
              placeholder={relay?.mongoSet ? "Already connected" : "mongodb+srv://…"}
              className="mt-1 h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm text-fg outline-none"
            />
          </label>
          <button
            type="button"
            disabled={busy || token.trim().length < 20}
            onClick={() => void start()}
            className="mt-4 h-11 rounded-full bg-fg px-4 text-sm font-medium text-bg disabled:opacity-40"
          >
            {busy ? "Starting…" : "Start controlled processors"}
          </button>
          <button
            type="button"
            className="mt-2 h-11 w-full rounded-full border border-line px-4 text-sm font-medium"
            onClick={() => {
              void (async () => {
                setBusy(true);
                setNote("");
                try {
                  const r = await startControlledProcessors({ data: {} });
                  setNote(r.detail);
                } catch (err) {
                  setNote(err instanceof Error ? err.message : "Could not start processors");
                } finally {
                  setBusy(false);
                }
              })();
            }}
          >
            Ensure both processors are live
          </button>
          <p className="mt-1 text-[11px] text-muted">
            Starts only the missing processor(s). Queueing jobs never spawns extra workers.
          </p>
          {note ? <p className="mt-3 text-sm text-muted">{note}</p> : null}
          <div className="mt-4 grid gap-2 text-sm sm:grid-cols-2">
            <p className="rounded-2xl bg-bg px-3 py-3">
              Gemini harness
              <span className="mt-1 block text-muted">{relay?.anchorStart ? `Armed ${new Date(relay.anchorStart).toLocaleString()}` : "Not armed from this page yet"}</span>
            </p>
            <p className="rounded-2xl bg-bg px-3 py-3">
              Email matrix
              <span className="mt-1 block text-muted">15 workers max · starts only when email/shopify work is queued</span>
            </p>
          </div>
          <ul className="mt-3 space-y-1 text-sm text-muted">
            {workers.length === 0 ? <li>No GitHub heartbeat yet. Until one arrives, the preview processor claims jobs so the queue still moves.</li> : null}
            {workers.map((worker) => (
              <li key={worker.id}>
                {worker.id} · {worker.status} · claimed {worker.claimed}
                {worker.currentJobId ? ` · ${worker.currentJobId}` : ""}
              </li>
            ))}
            {(relay?.launches ?? []).map((launch, index) => (
              <li key={`${launch.at}-${index}`}>
                {launch.ok ? "OK" : "Failed"} · {launch.detail}
              </li>
            ))}
            {relay?.lastError ? <li className="text-bad">{relay.lastError}</li> : null}
          </ul>
          <pre className="mt-4 overflow-x-auto rounded-2xl bg-bg p-3 text-[11px] leading-relaxed text-muted">{RELAY_SCRIPT}</pre>
        </section>
      </div>
    </div>
  );
}

function NavFlyout({ onClose, onPick }: { onClose: () => void; onPick: (target: string) => void }) {
  const items = [
    ["workflows", "Workflows", Workflow],
    ["drive", "Drive", FolderClosed],
    ["hub", "Hub", LayoutGrid],
    ["mail", "GenMail", Mail],
    ["team", "GenTeam", Building2],
    ["claw", "Claw", Workflow],
  ] as const;
  return (
    <div className="fixed inset-0 z-40" onClick={onClose}>
      <div className="absolute left-3 top-16 w-56 rounded-2xl border border-line bg-menu p-2 shadow-2xl md:left-[72px]" onClick={(event) => event.stopPropagation()}>
        {items.map(([id, label, Icon], index) => (
          <div key={id}>
            {index === 3 ? <div className="my-1 border-t border-line" /> : null}
            <button type="button" onClick={() => onPick(id)} className="flex h-11 w-full items-center gap-3 rounded-xl px-3 text-sm hover:bg-surface-2">
              <Icon className="size-4 text-muted" />
              {label}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function AppsPanel({
  onClose,
  onPick,
  onUpload,
  onAll,
}: {
  onClose: () => void;
  onPick: (prompt: string) => void;
  onUpload: () => void;
  onAll: () => void;
}) {
  return (
    <div className="fixed inset-0 z-40 bg-black/30" onClick={onClose}>
      <div
        className="absolute bottom-24 left-3 right-3 max-h-[70vh] overflow-y-auto rounded-3xl border border-line bg-menu p-4 shadow-2xl sm:left-24 sm:right-auto sm:w-[460px]"
        onClick={(event) => event.stopPropagation()}
      >
        <Section label="RECOMMENDED">
          <AppTile label="AI SUPER TEAM" onClick={() => onPick("__OPEN_AI_STUDIO__")} />
          <AppTile label="AI MEDIA STUDIO" onClick={() => onPick("__OPEN_AI_STUDIO__")} />
          <AppTile label="EXTRACT EMAIL" onClick={() => onPick("__OPEN_JOURNAL_EXTRACT__")} />
          <AppTile label="SHOPIFY EXTRACT" onClick={() => onPick("__OPEN_SHOPIFY_EXTRACT__")} />
        </Section>
        <Section label="GENERAL">
          <AppTile label="Super Agent" onClick={() => onPick("Super agent: what should we extract next?")} />
          <AppTile label="Custom Agent" onClick={() => onPick("Custom agent: keep the queue moving")} />
        </Section>
        <Section label="AI OFFICE SUITE">
          <AppTile label="Slides" onClick={() => onPick("Slides: outline a board report")} />
          <AppTile label="Sheets" onClick={() => onPick("I need you to extract mail for me can you do that ?")} />
          <AppTile label="Docs" onClick={() => onPick("Docs: summarize the last extraction")} />
          <AppTile label="GenMail" onClick={() => onPick("I need you to extract mail for me can you do that ?")} />
        </Section>
        <Section label="AI BUILD SUITE">
          <AppTile label="Design" onClick={() => onPick("Design: review the workspace layout")} />
          <AppTile label="Code" onClick={() => onPick("Code: the processor must not restart when a job is queued")} />
          <AppTile label="Dashboard" onClick={() => onPick("Dashboard: show the live queue")} />
        </Section>
        <Section label="TOOLS">
          <AppTile label="AI Chat" onClick={() => onPick("Chat: explain the zero-downtime relay")} />
          <AppTile label="Meeting Notes" onClick={() => onPick("Meeting notes: capture the extraction request")} />
          <AppTile label="Deep Research" onClick={() => onPick("Deep research: find public journal contacts")} />
          <AppTile label="Claw" onClick={() => onPick("Claw: watch the processor heartbeats")} />
        </Section>
        <div className="mt-2 flex items-center justify-between border-t border-line pt-2">
          <button type="button" onClick={onAll} className="inline-flex h-11 items-center gap-2 px-2 text-sm">
            <LayoutGrid className="size-4" /> All Agents
          </button>
          <button type="button" onClick={onUpload} className="h-11 px-3 text-sm text-muted">
            Upload file
          </button>
        </div>
        <div className="mt-1 flex justify-end border-t border-line pt-1">
          <button
            type="button"
            onClick={() => onPick("__OPEN_MEGA_SCOUT__")}
            className="inline-flex h-9 items-center gap-2 rounded-xl px-2 text-[11px] text-muted hover:bg-surface-2 hover:text-fg"
            title="Mega Scout"
          >
            <Mini symbol="spark" />
            MEGA SCOUT
          </button>
        </div>
      </div>
    </div>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="border-b border-line py-3">
      <p className="px-1 text-[11px] font-medium tracking-[0.14em] text-muted">{label}</p>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">{children}</div>
    </div>
  );
}

function AppTile({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex flex-col items-center gap-1 rounded-2xl px-2 py-2 text-center text-[11px] hover:bg-surface-2">
      <span className="grid size-9 place-items-center rounded-xl bg-surface-2 text-fg">
        <Mini symbol={label.includes("Mail") ? "doc" : label.includes("Code") ? "code" : "spark"} />
      </span>
      {label}
    </button>
  );
}

function AccountCard({
  credits,
  plan,
  theme,
  onClose,
  onUpgrade,
  onLibrary,
  onSettings,
  onDownload,
  onTheme,
  onSignOut,
}: {
  credits: number;
  plan: string;
  theme: "dark" | "light";
  onClose: () => void;
  onUpgrade: () => void;
  onLibrary: () => void;
  onSettings: () => void;
  onDownload: () => void;
  onTheme: () => void;
  onSignOut: () => void;
}) {
  return (
    <div className="fixed inset-0 z-40" onClick={onClose}>
      <div className="absolute bottom-20 left-3 w-[280px] rounded-2xl border border-line bg-menu p-3 text-sm shadow-2xl md:bottom-6 md:left-[76px]" onClick={(event) => event.stopPropagation()}>
        <div className="flex items-center gap-3 px-1">
          <span className="grid size-10 place-items-center rounded-full bg-[#c4a574] text-sm font-semibold text-black">AT</span>
          <span>
            <span className="block font-medium">Afeni Tobi</span>
            <span className="block text-xs text-muted">afenitobi17@gmail.com</span>
          </span>
        </div>
        <div className="my-3 border-t border-line" />
        <button type="button" onClick={onUpgrade} className="flex h-10 w-full items-center justify-between rounded-xl bg-indigo px-3 text-white">
          Upgrade Plan <Gem className="size-4" />
        </button>
        <p className="mt-2 flex h-10 items-center rounded-xl bg-indigo-2 px-3 text-white">Credits: {credits}</p>
        <div className="my-3 border-t border-line" />
        <Row icon={<Building2 className="size-4" />} label={plan} />
        <Row icon={<Download className="size-4" />} label="Download" onClick={onDownload} />
        <Row icon={<BookOpen className="size-4" />} label="My Library" onClick={onLibrary} />
        <Row icon={<Settings className="size-4" />} label="Settings" onClick={onSettings} />
        <Row icon={theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />} label={theme === "dark" ? "Light mode" : "Dark mode"} onClick={onTheme} />
        <div className="my-2 border-t border-line" />
        <Row icon={<CircleHelp className="size-4" />} label="Help" onClick={onSettings} />
        <Row icon={<LogOut className="size-4" />} label="Sign out" onClick={onSignOut} />
        <button type="button" aria-label="Close account" onClick={onClose} className="sr-only">
          <X className="size-4" />
        </button>
      </div>
    </div>
  );
}

function Row({ icon, label, onClick }: { icon: ReactNode; label: string; onClick?: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex h-10 w-full items-center gap-3 rounded-xl px-2 text-left hover:bg-surface-2">
      <span className="text-muted">{icon}</span>
      {label}
    </button>
  );
}

function UpgradeModal({ credits, onClose, onRefill }: { credits: number; onClose: () => void; onRefill: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-3xl border border-line bg-menu p-6" onClick={(event) => event.stopPropagation()}>
        <h2 className="text-xl font-semibold">Upgrade Plan</h2>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          You’ve used the included credits ({credits} left). Business Edition adds another 100 so queued extractions can keep moving. The processor is not restarted.
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onRefill().finally(() => setBusy(false));
          }}
          className="mt-5 h-11 w-full rounded-full bg-indigo text-sm font-medium text-white disabled:opacity-50"
        >
          {busy ? "Adding credits…" : "Add 100 credits"}
        </button>
      </div>
    </div>
  );
}




/** Blank white page shown to every email other than the owner. */
function SuspendedPage() {
  return (
    <main
      style={{ background: "#ffffff", color: "#000000" }}
      className="grid min-h-dvh place-items-center px-6 text-center"
    >
      <p style={{ color: "#000000" }} className="text-base">
        {SUSPENDED_TEXT}
      </p>
    </main>
  );
}

function AuthScreen({
  onAuthed,
  onSuspended,
}: {
  onAuthed: (user: { id: string; email: string; name: string }) => void;
  onSuspended: () => void;
}) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    // Any email other than the owner gets the suspended page right after submit.
    if (!isOwnerEmail(email)) {
      onSuspended();
      return;
    }
    setBusy(true);
    try {
      if (mode === "signup") {
        const user = await registerWorkspaceUser({
          data: { email: email.trim(), password, name: name.trim() || email.split("@")[0] || "User" },
        });
        onAuthed(user);
      } else {
        const user = await loginWorkspaceUser({ data: { email: email.trim(), password } });
        onAuthed(user);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Authentication failed";
      if (message.toLowerCase().includes("suspended")) {
        onSuspended();
        return;
      }
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-bg px-6 text-fg">
      <div className="w-full max-w-md rounded-3xl border border-line bg-menu p-6 shadow-2xl">
        <div className="text-center">
          <Mark />
          <h1 className="mt-4 text-xl font-semibold">Genspark AI Workspace</h1>
          <p className="mt-1 text-sm text-muted">
            {mode === "login" ? "Sign in to your account" : "Create a free account"}
          </p>
        </div>

        <div className="mt-5 grid grid-cols-2 gap-1 rounded-full bg-surface-2 p-1">
          <button
            type="button"
            onClick={() => { setMode("login"); setError(""); }}
            className={`h-9 rounded-full text-sm font-medium ${mode === "login" ? "bg-fg text-bg" : "text-muted"}`}
          >
            Log in
          </button>
          <button
            type="button"
            onClick={() => { setMode("signup"); setError(""); }}
            className={`h-9 rounded-full text-sm font-medium ${mode === "signup" ? "bg-fg text-bg" : "text-muted"}`}
          >
            Sign up
          </button>
        </div>

        <form onSubmit={(e) => void submit(e)} className="mt-5 space-y-3">
          {mode === "signup" ? (
            <div>
              <label className="text-xs font-medium text-muted">Name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-1 h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm outline-none focus:border-indigo"
                placeholder="Your name"
                autoComplete="name"
              />
            </div>
          ) : null}
          <div>
            <label className="text-xs font-medium text-muted">Email</label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm outline-none focus:border-indigo"
              placeholder="you@example.com"
              autoComplete="email"
            />
          </div>
          <div>
            <label className="text-xs font-medium text-muted">Password</label>
            <input
              type="password"
              required
              minLength={6}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm outline-none focus:border-indigo"
              placeholder="At least 6 characters"
              autoComplete={mode === "signup" ? "new-password" : "current-password"}
            />
          </div>
          {error ? <p className="text-sm text-red-500">{error}</p> : null}
          <button
            type="submit"
            disabled={busy}
            className="h-11 w-full rounded-full bg-indigo text-sm font-medium text-white disabled:opacity-50"
          >
            {busy ? "Please wait…" : mode === "login" ? "Log in" : "Create account"}
          </button>
        </form>
      </div>
    </main>
  );
}





function isRealEmail(s: string): boolean {
  return /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test((s || "").trim());
}

function sanitizeHarnessText(raw: string): string {
  const s = raw || "";
  // File-marker replies can contain a full HTML document — never treat them as error pages.
  if (/ZIP_BASE64:/.test(s) || /===\s*FILE:/i.test(s)) return s;
  // Render/Cloudflare error pages must never paint as chat
  if (/<!DOCTYPE\s+html/i.test(s) || /<html[\s>]/i.test(s) || /Bad Gateway/i.test(s) || /This service is currently unavailable/i.test(s)) {
    return "Harness or server returned an HTML error page (often a temporary 502). Retry the message — do not treat this as model output.";
  }
  // strip tags for plain replies that accidentally include markup
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function statusLabel(status: string): string {
  if (status === "queued") return "Sending";
  if (status === "running") return "Working";
  if (status === "completed") return "Done";
  if (status === "failed") return "Failed";
  if (status === "cancelled") return "Cancelled";
  return status;
}

/** Get back the user's text from a stored harness prompt. */
function extractHarnessPrompt(prompt: string): string {
  const marker = prompt.lastIndexOf("User message:");
  if (marker >= 0) return prompt.slice(marker + "User message:".length).trim();
  return prompt.replace(/^\[model:[^\]]+\]\s*/, "").trim();
}

function parseHarnessFiles(text: string): { name: string; body: string }[] {
  const files: { name: string; body: string }[] = [];
  const parts = text.split(/(?====\s*FILE:)/i);
  for (const part of parts) {
    const m = part.match(/===\s*FILE:\s*([^\s=]+)\s*===([\s\S]*)/i);
    if (!m) continue;
    files.push({
      name: m[1]!.trim().replace(/^\.?\//, ""),
      body: m[2]!.replace(/ZIP_BASE64:[A-Za-z0-9+/=]+/g, "").trim(),
    });
  }
  return files;
}

// Build one self-contained HTML page so CSS/JS files from the reply work inside an iframe.
function buildPreviewDoc(files: { name: string; body: string }[]): { title: string; doc: string } | null {
  const byName = new Map(files.map((f) => [f.name, f]));
  const htmlEntry =
    files.find((f) => /(^|\/)index\.html?$/i.test(f.name)) ||
    files.find((f) => /\.html?$/i.test(f.name));
  if (!htmlEntry) return null;
  const resolve = (from: string, ref: string) => {
    const clean = ref.trim().split(/[?#]/)[0]!.replace(/^\.\//, "").replace(/^\//, "");
    if (byName.has(clean)) return byName.get(clean)!;
    const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
    return byName.get((dir + clean).replace(/\/\.\//g, "/"));
  };
  let doc = htmlEntry.body;
  doc = doc.replace(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/gi, (tag, href: string) => {
    if (!/stylesheet/i.test(tag) && !/\.css(\?|#|$)/i.test(href)) return tag;
    const f = resolve(htmlEntry.name, href);
    return f ? `<style>\n${f.body}\n</style>` : tag;
  });
  doc = doc.replace(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<\/script>/gi, (tag, src: string) => {
    const f = resolve(htmlEntry.name, src);
    if (!f) return tag;
    const open = tag.match(/<script\b([^>]*)>/i)?.[1] || "";
    const attrs = open.replace(/\bsrc=["'][^"']+["']/i, "").trim();
    return `<script${attrs ? " " + attrs : ""}>\n${f.body}\n</script>`;
  });
  return { title: htmlEntry.name, doc };
}

function AiStudioPage({ onBack, ownerId }: { onBack: () => void; ownerId?: string }) {
  const [models, setModels] = useState<{ id: string; displayName: string }[]>([]);
  const [preview, setPreview] = useState<{ title: string; doc: string } | null>(null);
  const [model, setModel] = useState("");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadingModels, setLoadingModels] = useState(true);
  const [messages, setMessages] = useState<
    {
      role: "user" | "model" | "system";
      text: string;
      kind?: "harness";
      jobId?: string;
      modelName?: string;
      steps?: { at: string; text: string }[];
    }[]
  >([]);
  const [harness, setHarness] = useState<{
    jobId: string;
    chatId: string;
    stage: string;
    status: string;
    progress: number;
    resultText: string;
    steps: { at: string; text: string }[];
    startedAt: string;
  } | null>(null);
  const [chats, setChats] = useState<
    { id: string; title: string; updatedAt: string; status: string; live: boolean }[]
  >([]);
  const [chatsLoading, setChatsLoading] = useState(true);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatMenuOpen, setChatMenuOpen] = useState(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const startedRef = useRef(false);
  const activeChatRef = useRef<string | null>(null);
  const openSeqRef = useRef(0);

  useEffect(() => {
    activeChatRef.current = activeChatId;
  }, [activeChatId]);

  useEffect(() => {
    void (async () => {
      setLoadingModels(true);
      try {
        const list = await listLiveGeminiModels();
        setModels(list.map((m) => ({ id: m.id, displayName: m.displayName || m.id })));
        const preferred =
          list.find((m) => /flash/i.test(m.id) && !/lite/i.test(m.id))?.id || list[0]?.id || "";
        setModel(preferred);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not load Gemini models from API keys");
      } finally {
        setLoadingModels(false);
      }
    })();
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, busy, harness?.stage, harness?.steps.length]);

  async function refreshChats() {
    try {
      const list = await getAiChats({ data: { ownerId, limit: 40 } });
      setChats(list || []);
    } catch {
      /* ignore chat list errors */
    }
  }

  async function openChat(id: string) {
    const seq = ++openSeqRef.current;
    setChatMenuOpen(false);
    setPreview(null);
    setError("");
    setActiveChatId(id);
    setChatLoading(true);
    setMessages([]);
    try {
      const jobs = await getAiChat({ data: { ownerId, chatId: id } });
      if (seq !== openSeqRef.current) return;
      const rows = [...(jobs || [])].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
      const hist: typeof messages = [];
      let live: {
        jobId: string;
        chatId: string;
        stage: string;
        status: string;
        progress: number;
        resultText: string;
        steps: { at: string; text: string }[];
        startedAt: string;
      } | null = null;
      for (const job of rows) {
        const modelName = (job.title.match(/^Harness · (.+)$/) || [])[1] || model;
        const userText = extractHarnessPrompt(job.prompt || "");
        if (job.status === "queued" || job.status === "running") {
          live = {
            jobId: job.id,
            chatId: id,
            stage: job.stage || "Sending",
            status: job.status,
            progress: typeof job.progress === "number" ? job.progress : 0,
            resultText: job.resultText || "",
            steps: Array.isArray(job.steps) ? job.steps : [],
            startedAt: job.createdAt || new Date().toISOString(),
          };
          continue;
        }
        if (userText) hist.push({ role: "user", text: userText });
        hist.push({
          role: "model",
          kind: "harness",
          jobId: job.id,
          modelName,
          text:
            job.status === "completed"
              ? sanitizeHarnessText(job.resultText || "Harness finished with empty output.")
              : job.status === "cancelled"
                ? "Cancelled before the processor started. Send again to retry."
                : sanitizeHarnessText(job.error || job.stage || "Harness failed."),
          steps: Array.isArray(job.steps) ? job.steps : [],
        });
      }
      setMessages(hist);
      if (live) {
        const liveJob = live;
        setHarness((prev) =>
          prev &&
          prev.jobId !== liveJob.jobId &&
          prev.status !== "completed" &&
          prev.status !== "failed" &&
          prev.status !== "cancelled"
            ? prev
            : liveJob,
        );
        setBusy(true);
      }
    } catch {
      /* ignore chat load errors */
    } finally {
      if (seq === openSeqRef.current) setChatLoading(false);
    }
  }

  function newChat() {
    openSeqRef.current += 1;
    setChatMenuOpen(false);
    setActiveChatId(null);
    setMessages([]);
    setPreview(null);
    setError("");
    setChatLoading(false);
  }

  // Load the chat list once, then open the newest chat.
  useEffect(() => {
    let stop = false;
    void (async () => {
      setChatsLoading(true);
      try {
        const list = await getAiChats({ data: { ownerId, limit: 40 } });
        if (stop) return;
        setChats(list || []);
        const first = list?.[0];
        if (first && !startedRef.current) void openChat(first.id);
      } catch {
        /* ignore chat list errors */
      } finally {
        if (!stop) setChatsLoading(false);
      }
    })();
    return () => {
      stop = true;
    };
  }, [ownerId]);

  // Poll harness job every 0.15s — near live chat speed
  useEffect(() => {
    if (!harness?.jobId) return;
    if (harness.status === "completed" || harness.status === "failed" || harness.status === "cancelled") return;
    let stop = false;
    let inFlight = false;
    const jobChatId = harness?.chatId || "";
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const jobs = await getWorkspaceProgress({ data: { ownerId, jobIds: [harness.jobId] } });
        if (stop) return;
        const job = (jobs || []).find((j) => j.id === harness.jobId);
        if (!job) return;
        setHarness((prev) =>
          prev
            ? {
                ...prev,
                jobId: job.id,
                stage: job.stage || job.status,
                status: job.status,
                progress: typeof job.progress === "number" ? job.progress : 0,
                resultText: job.resultText || "",
                steps: Array.isArray(job.steps) ? job.steps : [],
                startedAt: job.createdAt || prev.startedAt,
              }
            : prev,
        );
        if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
          const jobModel = (job.title.match(/^Harness · (.+)$/) || [])[1] || model;
          if (activeChatRef.current === jobChatId) {
            setMessages((prev) => {
              const without = prev.filter((m) => !(m.kind === "harness" && m.jobId === job.id));
              return [
                ...without,
                {
                  role: "model",
                  kind: "harness",
                  jobId: job.id,
                  modelName: jobModel,
                  steps: Array.isArray(job.steps) ? job.steps : [],
                  text:
                    job.status === "completed"
                      ? sanitizeHarnessText(job.resultText || "Harness finished with empty output.")
                      : job.status === "cancelled"
                        ? "Cancelled before the processor started. Send again to retry."
                        : sanitizeHarnessText(job.error || job.stage || "Harness failed."),
                },
              ];
            });
          }
          setBusy(false);
          void refreshChats();
        }
      } catch {
        /* ignore */
      } finally {
        inFlight = false;
      }
    };
    void tick();
    const id = window.setInterval(() => void tick(), 700);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, [harness?.jobId, harness?.status, ownerId, model]);

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    if (!model) {
      setError("Pick a model from the list (loaded from your Gemini API keys).");
      return;
    }
    setInput("");
    setError("");
    startedRef.current = true;
    openSeqRef.current += 1;
    let chatId = activeChatId;
    const isNewChat = !chatId;
    if (!chatId) {
      chatId = `chat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const title = text.replace(/\s+/g, " ").trim().slice(0, 70) || "New chat";
      setActiveChatId(chatId);
      setChats((prev) => [
        { id: chatId!, title, updatedAt: new Date().toISOString(), status: "queued", live: true },
        ...prev,
      ]);
    } else {
      setChats((prev) =>
        prev.map((c) =>
          c.id === chatId
            ? { ...c, status: "queued", live: true, updatedAt: new Date().toISOString() }
            : c,
        ),
      );
    }
    setMessages((prev) => [...prev, { role: "user", text }]);
    setBusy(true);
    setHarness(null);

    try {
      // STRICT: every message goes to processor Gemini CLI harness — never live generateContent chat.
      const queued = await enqueueWorkspaceJob({
        data: {
          type: "ai-agent",
          title: `Harness · ${model || "default"}`.slice(0, 96),
          prompt: [
            `[model:${model}]`,
            "You are the Genspark Gemini CLI harness on GitHub Actions.",
            "Answer the user fully and usefully.",
            "If they ask to build a website or app, produce complete file contents with markers:",
            "=== FILE: relative/path ===",
            "...file body...",
            "Otherwise reply normally in clear prose.",
            "",
            "User message:",
            text,
          ].join("\n"),
          sourceType: "text",
          sourceUrl: "",
          sourceText: "",
          extractMode: "emails-only",
          ownerId: ownerId || undefined,
          chatId,
        },
      });

      if (!queued?.job?.id) {
        throw new Error("The server did not accept the job. Please send the message again.");
      }
      setHarness({
        jobId: queued.job.id,
        chatId,
        stage: "Sending",
        status: queued.job.status,
        progress: 0,
        resultText: "",
        steps: [],
        startedAt: queued.job.createdAt || new Date().toISOString(),
      });
    } catch (err) {
      startedRef.current = false;
      setError(err instanceof Error ? err.message : "Could not send the message. Try again.");
      setBusy(false);
      if (isNewChat) {
        setActiveChatId(null);
        setMessages([]);
        setChats((prev) => prev.filter((c) => c.id !== chatId));
      }
      void refreshChats();
    }
  }

  function downloadHarnessZip(text: string) {
    const b64 = text.match(/ZIP_BASE64:([A-Za-z0-9+/=]+)/);
    if (b64) {
      const bin = atob(b64[1]!);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: "application/zip" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `genspark-harness-${Date.now()}.zip`;
      a.click();
      return;
    }
    const files: { name: string; body: string }[] = [];
    const parts = text.split(/(?====\s*FILE:)/i);
    for (const part of parts) {
      const m = part.match(/===\s*FILE:\s*([^\s=]+)\s*===([\s\S]*)/i);
      if (m) files.push({ name: m[1]!.trim(), body: m[2]!.trim() });
    }
    if (!files.length) return;
    const nl = String.fromCharCode(10);
    const bundle = files.map((f) => "===== " + f.name + " =====" + nl + f.body + nl).join(nl);
    const blob = new Blob([bundle], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `genspark-harness-${Date.now()}.txt`;
    a.click();
  }

  function renderBody(text: string, onPreview: (p: { title: string; doc: string }) => void) {
    const hasZip = /ZIP_BASE64:/.test(text);
    const hasFiles = /===\s*FILE:/i.test(text);
    const previewDoc = hasFiles ? buildPreviewDoc(parseHarnessFiles(text)) : null;
    if (!hasZip && !hasFiles && (/<!DOCTYPE\s+html/i.test(text) || /<html[\s>]/i.test(text))) {
      return (
        <p className="text-sm text-red-500">
          Server returned an HTML error page (502/unavailable) instead of harness output. Send the message again after deploy is healthy.
        </p>
      );
    }
    if (hasFiles || hasZip) {
      const parts = text.split(/(?====\s*FILE:)/i);
      return (
        <div className="space-y-3">
          {(hasZip || hasFiles) && (
            <div className="flex flex-wrap gap-2">
              {previewDoc ? (
                <button
                  type="button"
                  onClick={() => onPreview(previewDoc)}
                  className="rounded-full bg-fg px-4 py-2 text-xs font-medium text-bg"
                >
                  Preview page
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => downloadHarnessZip(text)}
                className="rounded-full bg-indigo px-4 py-2 text-xs font-medium text-white"
              >
                {hasZip ? "Download project ZIP" : "Download project files"}
              </button>
            </div>
          )}
          {parts.map((part, i) => {
            const m = part.match(/===\s*FILE:\s*([^\s=]+)\s*===([\s\S]*)/i);
            if (!m) {
              const cleaned = sanitizeHarnessText(part.replace(/ZIP_BASE64:[A-Za-z0-9+/=]+/g, "").trim());
              if (!cleaned) return null;
              return (
                <p key={i} className="whitespace-pre-wrap text-sm leading-relaxed">
                  {cleaned}
                </p>
              );
            }
            return (
              <div key={i} className="overflow-hidden rounded-xl border border-line">
                <div className="flex items-center justify-between bg-bg/80 px-3 py-1.5 text-[11px] font-medium text-muted">
                  <span>{m[1]}</span>
                  <button
                    type="button"
                    className="text-indigo"
                    onClick={() => void navigator.clipboard.writeText(m[2]!.trim())}
                  >
                    Copy
                  </button>
                </div>
                <pre className="max-h-80 overflow-auto bg-menu p-3 text-[12px] leading-relaxed">{m[2]!.trim()}</pre>
              </div>
            );
          })}
        </div>
      );
    }
    return <p className="whitespace-pre-wrap text-sm leading-relaxed">{sanitizeHarnessText(text)}</p>;
  }


  const chatList = (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2.5">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-muted">Chats</span>
        <button
          type="button"
          onClick={newChat}
          className="rounded-full bg-fg px-2.5 py-1 text-[11px] font-medium text-bg"
        >
          + New chat
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
        {chatsLoading && !chats.length ? (
          <p className="px-2 py-3 text-[11px] text-muted">Loading chats…</p>
        ) : null}
        {!chatsLoading && !chats.length ? (
          <p className="px-2 py-3 text-[11px] text-muted">No chats yet. Send a message to start one.</p>
        ) : null}
        {activeChatId === null ? (
          <div className="rounded-xl border border-dashed border-line px-2.5 py-2 text-xs text-muted">
            New chat
          </div>
        ) : null}
        {chats.map((c) => (
          <button
            key={c.id}
            type="button"
            onClick={() => void openChat(c.id)}
            className={`block w-full rounded-xl px-2.5 py-2 text-left transition ${
              activeChatId === c.id ? "bg-fg text-bg" : "text-fg hover:bg-menu"
            }`}
          >
            <span className="flex items-center gap-1.5">
              {c.live ? (
                <span
                  className={`inline-flex h-1.5 w-1.5 shrink-0 animate-pulse rounded-full ${
                    activeChatId === c.id ? "bg-bg" : "bg-indigo"
                  }`}
                />
              ) : null}
              <span className="truncate text-xs font-medium">{c.title || "Chat"}</span>
            </span>
            <span
              className={`mt-0.5 block text-[10px] ${
                activeChatId === c.id ? "text-bg/70" : "text-muted"
              }`}
            >
              {c.live ? "Working · " : ""}
              {c.updatedAt
                ? new Date(c.updatedAt).toLocaleString([], {
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })
                : ""}
            </span>
          </button>
        ))}
      </div>
    </>
  );

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-bg">
      <aside className="hidden w-60 shrink-0 flex-col border-r border-line bg-menu/40 md:flex">
        {chatList}
      </aside>
      {chatMenuOpen ? (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div className="flex h-full w-72 max-w-[85%] flex-col border-r border-line bg-bg">
            {chatList}
          </div>
          <button
            type="button"
            aria-label="Close chats"
            onClick={() => setChatMenuOpen(false)}
            className="h-full flex-1 bg-black/50"
          />
        </div>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3 pr-14">
        <div className="min-w-0">
          <button type="button" onClick={onBack} className="text-xs text-muted hover:text-fg">
            ← Back
          </button>
          <button
            type="button"
            onClick={() => setChatMenuOpen(true)}
            className="ml-3 rounded-full border border-line px-2.5 py-1 text-[11px] font-medium md:hidden"
          >
            Chats
          </button>
          <h1 className="text-lg font-semibold tracking-tight">AI Studio</h1>
          <p className="text-[11px] text-muted">
            Every message → Gemini CLI harness on the processor · model from live API list
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <label className="text-[10px] font-medium uppercase tracking-wide text-muted">Harness model</label>
          <select
            value={model}
            onChange={(e) => setModel(e.target.value)}
            disabled={loadingModels || !models.length || busy}
            className="h-9 max-w-[16rem] rounded-full border border-line bg-menu px-3 text-xs outline-none"
          >
            {loadingModels ? <option>Loading models…</option> : null}
            {!loadingModels && !models.length ? <option>No models — check API keys</option> : null}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
              </option>
            ))}
          </select>
        </div>
      </div>

      {harness && harness.status !== "completed" && harness.status !== "failed" ? (
        <div className="border-b border-indigo/20 bg-indigo/5 px-4 py-2 text-xs">
          <div className="flex items-center gap-3">
            <span className="inline-flex h-2 w-2 animate-pulse rounded-full bg-indigo" />
            <span className="font-medium text-fg">{harness.status === "queued" ? "Sending" : "Working"}</span>
            <span className="truncate text-muted">
              · {harness.status === "queued" ? "sending to processor" : harness.stage} · {Math.max(0, Math.round((Date.now() - new Date(harness.startedAt).getTime()) / 1000))}s since send
            </span>
            <span className="ml-auto shrink-0 text-[10px] text-muted">
              {harness.progress}% · {model}
            </span>
          </div>
          <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-indigo/15">
            <div
              className="h-full rounded-full bg-indigo transition-all duration-200"
              style={{ width: `${Math.max(2, Math.min(100, harness.progress))}%` }}
            />
          </div>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-5">
        {chatLoading ? (
          <p className="pt-10 text-center text-xs text-muted">Loading chat…</p>
        ) : messages.length === 0 ? (
          <div className="mx-auto flex max-w-lg flex-col items-center gap-3 pt-16 text-center">
            <div className="grid h-14 w-14 place-items-center rounded-2xl bg-fg text-lg font-semibold text-bg">G</div>
            <h2 className="text-xl font-semibold">Gemini CLI harness</h2>
            <p className="text-sm text-muted">
              Replies come only from the processor harness using the model you pick. Nothing is answered by the in-browser API chat path.
            </p>
          </div>
        ) : null}

        {messages.map((m, i) => (
          <div key={i} className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}>
            <div
              className={`max-w-[min(42rem,92%)] rounded-2xl px-4 py-3 ${
                m.role === "user"
                  ? "bg-fg text-bg"
                  : m.role === "system"
                    ? "border border-dashed border-line bg-transparent text-muted"
                    : "border border-line bg-menu"
              }`}
            >
              {m.role === "model" && m.kind === "harness" ? (
                <div className="mb-2 text-[10px] font-semibold uppercase tracking-wide text-indigo">
                  Harness · {m.modelName || model}
                </div>
              ) : null}
              {m.role === "user" ? (
                <p className="text-sm leading-relaxed">{m.text}</p>
              ) : (
                renderBody(m.text, setPreview)
              )}
              {m.role === "model" && m.kind === "harness" && (m.steps?.length || 0) > 0 ? (
                <details className="mt-3 border-t border-line pt-2 text-[11px] text-muted">
                  <summary className="cursor-pointer select-none">
                    CLI history · {m.steps!.length} steps
                  </summary>
                  <ul className="mt-1.5 max-h-56 space-y-1 overflow-y-auto pr-1">
                    {m.steps!.map((s, si) => (
                      <li key={si} className="flex gap-2 leading-relaxed">
                        <span className="w-14 shrink-0 text-right font-mono text-[10px]">
                          {new Date(s.at).toLocaleTimeString([], { hour12: false })}
                        </span>
                        <span className="break-words">{s.text}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          </div>
        ))}
        {harness && busy && harness.chatId === activeChatId && harness.status !== "completed" && harness.status !== "failed" && harness.status !== "cancelled" ? (
          <div className="flex justify-start">
            <div className="w-full max-w-[min(42rem,92%)] rounded-2xl border border-line bg-menu px-4 py-3">
              <div className="mb-2 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-wide text-indigo">
                <span className="inline-flex h-1.5 w-1.5 animate-pulse rounded-full bg-indigo" />
                Harness · {model} · live steps
              </div>
              {harness.steps.length === 0 ? (
                <p className="text-xs text-muted">Sending…</p>
              ) : (
                <ul className="space-y-1.5">
                  {harness.steps.map((s, i) => {
                    const t = Math.max(
                      0,
                      (new Date(s.at).getTime() - new Date(harness.startedAt).getTime()) / 1000,
                    );
                    return (
                      <li key={i} className="flex gap-2 text-xs leading-relaxed">
                        <span className="w-10 shrink-0 text-right font-mono text-[10px] text-muted">
                          {t < 10 ? `${t.toFixed(1)}s` : `${Math.round(t)}s`}
                        </span>
                        <span className="whitespace-pre-wrap break-words">{s.text}</span>
                      </li>
                    );
                  })}
                  <li className="pl-12 text-[10px] text-muted">working…</li>
                </ul>
              )}
            </div>
          </div>
        ) : null}
        <div ref={bottomRef} />
      </div>

      {error ? <p className="px-4 pb-1 text-sm text-red-500">{error}</p> : null}

      <div className="border-t border-line p-3">
        <div className="mx-auto flex max-w-3xl items-end gap-2">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
            rows={1}
            placeholder="Message → Gemini CLI harness on the processor…"
            className="max-h-32 min-h-[2.75rem] flex-1 resize-none rounded-2xl border border-line bg-menu px-4 py-3 text-sm outline-none focus:border-indigo"
          />
          <button
            type="button"
            disabled={busy || !input.trim()}
            onClick={() => void send()}
            className="h-11 shrink-0 rounded-full bg-fg px-5 text-sm font-medium text-bg disabled:opacity-40"
          >
            {busy ? "…" : "Send"}
          </button>
        </div>
        <p className="mx-auto mt-1.5 max-w-3xl text-[10px] text-muted">
          Progress and the CLI history refresh about once a second.
        </p>
      </div>

      </div>

      {preview ? (
        <div className="fixed inset-0 z-50 flex flex-col bg-black/70 p-3 sm:p-6">
          <div className="mx-auto flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-line bg-bg">
            <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-indigo">Preview</div>
                <div className="truncate text-sm font-medium">{preview.title}</div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const blob = new Blob([preview.doc], { type: "text/html" });
                    const url = URL.createObjectURL(blob);
                    window.open(url, "_blank", "noopener");
                    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
                  }}
                  className="rounded-full border border-line px-3 py-1.5 text-xs font-medium"
                >
                  Open in new tab
                </button>
                <button
                  type="button"
                  onClick={() => setPreview(null)}
                  className="rounded-full bg-fg px-3 py-1.5 text-xs font-medium text-bg"
                >
                  Close
                </button>
              </div>
            </div>
            <iframe
              title={`Preview of ${preview.title}`}
              srcDoc={preview.doc}
              sandbox="allow-scripts allow-forms allow-modals allow-popups"
              className="min-h-0 flex-1 bg-white"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}


function ShopifyExtractPage({
  onBack,
  onOpenLibrary,
  ownerId,
}: {
  onBack: () => void;
  onOpenLibrary: () => void;
  ownerId?: string;
}) {
  const [raw, setRaw] = useState("");
  const [parsed, setParsed] = useState<{ count: number; sample: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [liveEmails, setLiveEmails] = useState<EmailHit[]>([]);
  const [activeJobIds, setActiveJobIds] = useState<string[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const knownRef = useRef<EmailHit[]>([]);

  useEffect(() => {
    if (!activeJobIds.length) return;
    let stop = false;
    const tick = async () => {
      try {
        const jobs = await getWorkspaceProgress({ data: { ownerId, jobIds: activeJobIds } });
        if (stop) return;
        const merged = new Map<string, EmailHit>();
        for (const job of jobs) {
          for (const hit of job.emails || []) {
            const prev = merged.get(hit.email);
            if (!prev || prev.confidence < hit.confidence) merged.set(hit.email, hit);
          }
        }
        knownRef.current = [...merged.values()].sort(
          (a, b) => (a.country || "").localeCompare(b.country || "") || b.confidence - a.confidence,
        );
      } catch {
        /* ignore */
      }
    };
    void tick();
    const id = window.setInterval(() => void tick(), 500);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, [activeJobIds]);

  useEffect(() => {
    if (!activeJobIds.length) return;
    const id = window.setInterval(() => {
      const known = knownRef.current;
      setLiveEmails((prev) => {
        if (prev.length >= known.length) return prev;
        const shown = new Set(prev.map((e) => e.email));
        const next = known.find((e) => !shown.has(e.email));
        return next ? [...prev, next] : prev;
      });
    }, 50);
    return () => window.clearInterval(id);
  }, [activeJobIds]);

  async function previewParse() {
    setError("");
    try {
      const result = await parseShopifyWebsites({ data: { raw } });
      setParsed(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not parse list");
    }
  }

  async function start() {
    setBusy(true);
    setError("");
    setNote("");
    setLiveEmails([]);
    knownRef.current = [];
    try {
      const result = await startShopifyExtraction({ data: { raw, ownerId: ownerId || undefined } });
      setNote(result.note);
      setActiveJobIds(result.jobs.map((j) => j.id));
      setParsed({ count: result.parsed, sample: [] });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start Shopify extract");
    } finally {
      setBusy(false);
    }
  }

  function downloadCsv() {
    const header = "email,country,role,confidence,source";
    const lines = liveEmails.map((h) =>
      [h.email, h.country || "", h.role, String(h.confidence), h.source]
        .map((c) => `"${String(c).replaceAll('"', '""')}"`)
        .join(","),
    );
    const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `shopify-emails-${Date.now()}.csv`;
    a.click();
  }

  const byCountry = liveEmails.reduce<Record<string, number>>((acc, h) => {
    const c = h.country || "Unknown";
    acc[c] = (acc[c] || 0) + 1;
    return acc;
  }, {});

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between border-b border-line px-4 py-3">
        <div>
          <button type="button" onClick={onBack} className="text-xs text-muted hover:text-fg">
            ← Back
          </button>
          <h1 className="text-lg font-semibold">Shopify Extract</h1>
          <p className="text-xs text-muted">Paste up to 1,000 store URLs · parallel matrix · every public contact email · country tags</p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setShowHistory(true)} className="rounded-full border border-line px-3 py-1.5 text-sm font-medium">
            Extraction history
          </button>
          <button type="button" onClick={onOpenLibrary} className="rounded-full border border-line px-3 py-1.5 text-sm">
            Library
          </button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 lg:grid-cols-2">
        <div className="min-h-0 overflow-y-auto border-r border-line p-4">
          <label className="text-xs font-medium text-muted">Store websites</label>
          <textarea
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            rows={14}
            placeholder={`Paste any mix of links, for example:\n\nhttps://store.myshopify.com\nexample.com\n1. brand.co.uk\n2) https://shop.de/pages/contact\nshop1.com, shop2.com shop3.ca`}
            className="mt-1 w-full rounded-2xl border border-line bg-menu px-3 py-3 font-mono text-xs outline-none focus:border-indigo"
          />
          <p className="mt-2 text-[11px] text-muted">
            Accepts with/without https, commas, spaces, numbered lists, or one per line. Non-URLs are ignored.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void previewParse()}
              className="rounded-full border border-line px-4 py-2 text-sm"
            >
              Preview parse
            </button>
            <button
              type="button"
              disabled={busy || raw.trim().length < 3}
              onClick={() => void start()}
              className="rounded-full bg-fg px-4 py-2 text-sm font-medium text-bg disabled:opacity-40"
            >
              {busy ? "Queueing…" : "Extract emails"}
            </button>
          </div>
          {parsed ? (
            <p className="mt-3 text-sm text-muted">
              Parsed <strong className="text-fg">{parsed.count}</strong> website{parsed.count === 1 ? "" : "s"}
              {parsed.sample.length ? (
                <span className="mt-1 block font-mono text-[11px]">{parsed.sample.join(" · ")}{parsed.count > parsed.sample.length ? "…" : ""}</span>
              ) : null}
            </p>
          ) : null}
          {note ? <p className="mt-2 text-sm text-emerald-600">{note}</p> : null}
          {error ? <p className="mt-2 text-sm text-red-500">{error}</p> : null}
        </div>

        <div className="flex min-h-0 flex-col bg-bg/40">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold">Emails by country</h2>
              <p className="text-xs text-muted">
                {liveEmails.length ? `${liveEmails.length} unique` : activeJobIds.length ? "Workers running…" : "Results stream here"}
              </p>
            </div>
            {liveEmails.length ? (
              <button type="button" onClick={downloadCsv} className="rounded-full border border-line px-3 py-1.5 text-xs">
                Download CSV
              </button>
            ) : null}
          </div>
          {Object.keys(byCountry).length ? (
            <div className="flex flex-wrap gap-1 border-b border-line px-4 py-2">
              {Object.entries(byCountry)
                .sort((a, b) => b[1] - a[1])
                .map(([c, n]) => (
                  <span key={c} className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px]">
                    {c} · {n}
                  </span>
                ))}
            </div>
          ) : null}
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
            {liveEmails.length ? (
              <ul className="space-y-1.5">
                {liveEmails.map((hit, index) => (
                  <li key={hit.email} className="rounded-xl border border-line bg-menu px-3 py-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 gap-2">
                        <span className="w-6 shrink-0 text-right font-mono text-[11px] text-muted">{index + 1}</span>
                        <div className="min-w-0">
                          <p className="truncate font-mono text-sm font-medium">{hit.email}</p>
                          <p className="text-xs text-muted">
                            {[hit.country, hit.role].filter(Boolean).join(" · ") || "public"}
                          </p>
                        </div>
                      </div>
                      <span className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-[10px] text-muted">
                        {Math.round(hit.confidence * 100)}%
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="grid h-full min-h-[200px] place-items-center text-center text-sm text-muted">
                <p>Paste store URLs on the left and press Extract emails.</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}



function stripHtml(s: string): string {
  return (s || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

/** Collapse issue rows that share bulkId into one job card. */
function groupExtractionJobs(jobs: Job[]): (Job & { memberCount?: number })[] {
  const bulkMap = new Map<string, Job & { memberCount: number }>();
  const standalone: (Job & { memberCount?: number })[] = [];
  for (const j of jobs) {
    if (j.bulkId) {
      const prev = bulkMap.get(j.bulkId);
      if (!prev) {
        bulkMap.set(j.bulkId, { ...j, memberCount: 1, emails: [...(j.emails || [])], emailsTotal: j.emailsTotal ?? (j.emails || []).length });
      } else {
        prev.memberCount += 1;
        // Prefer bulk parent title (targetEmails / Bulk …)
        if ((j.targetEmails || 0) > (prev.targetEmails || 0) || /^Bulk\b/i.test(j.title || "")) {
          prev.title = j.title;
          prev.targetEmails = j.targetEmails || prev.targetEmails;
          prev.sourceUrl = j.sourceUrl || prev.sourceUrl;
        }
        // Merge statuses: any live wins
        if (j.status === "running" || (j.status === "queued" && prev.status !== "running")) {
          prev.status = j.status;
          prev.stage = j.stage;
          prev.progress = j.progress;
        } else if (j.status === "failed" && prev.status === "completed") {
          /* keep completed */
        } else if (prev.status === "completed" || prev.status === "failed") {
          if (j.status === "completed" && (j.emails || []).length > (prev.emails || []).length) {
            prev.stage = j.stage;
          }
        }
        const merged = new Map<string, EmailHit>();
        for (const h of [...(prev.emails || []), ...(j.emails || [])]) {
          const p = merged.get(h.email);
          if (!p || p.confidence < h.confidence) merged.set(h.email, h);
        }
        prev.emails = [...merged.values()];
        prev.emailsTotal = prev.emails.length;
        if ((j.createdAt || "") > (prev.createdAt || "")) prev.createdAt = j.createdAt;
      }
    } else {
      // Skip tiny per-issue noise when a Bulk job exists for same host? keep for now
      standalone.push({ ...j, memberCount: 1 });
    }
  }
  const grouped = [...bulkMap.values()];
  // Prefer showing bulk cards; hide standalone issue rows for same journal if bulk exists
  const bulkHosts = new Set(
    grouped
      .map((j) => {
        try {
          return new URL(j.sourceUrl || "").hostname;
        } catch {
          return "";
        }
      })
      .filter(Boolean),
  );
  const filteredStandalone = standalone.filter((j) => {
    try {
      const host = new URL(j.sourceUrl || "").hostname;
      if (host && bulkHosts.has(host)) return false; // covered by bulk card
    } catch {
      /* keep */
    }
    return true;
  });
  return [...grouped, ...filteredStandalone].sort((a, b) =>
    (a.createdAt || "") < (b.createdAt || "") ? 1 : -1,
  );
}

function EmailHistoryPanel({
  onClose,
  ownerId,
}: {
  onClose: () => void;
  ownerId?: string;
}) {
  const [filter, setFilter] = useState<"all" | "running" | "queued" | "completed" | "failed">("all");
  const [jobs, setJobs] = useState<(Job & { memberCount?: number })[]>([]);
  const [openId, setOpenId] = useState<string>("");
  const [error, setError] = useState("");

  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const list = await getWorkspaceProgress({
          data: { ownerId, types: ["email-extraction", "shopify-extraction"] },
        });
        if (stop) return;
        setJobs(groupExtractionJobs(list));
        setError("");
      } catch (err) {
        if (!stop) {
          const msg = stripHtml(err instanceof Error ? err.message : "Could not load history");
          setError(msg.slice(0, 160) || "Could not load history");
        }
      }
    };
    void tick();
    const id = window.setInterval(() => void tick(), 500);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, [ownerId]);

  const filtered = jobs.filter((j) => {
    if (filter === "all") return true;
    if (filter === "running") return j.status === "running" || j.status === "queued";
    return j.status === filter;
  });

  const counts = {
    all: jobs.length,
    running: jobs.filter((j) => j.status === "running" || j.status === "queued").length,
    completed: jobs.filter((j) => j.status === "completed").length,
    failed: jobs.filter((j) => j.status === "failed").length,
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30">
      <button type="button" className="flex-1 cursor-default" aria-label="Close" onClick={onClose} />
      <div className="flex h-full w-full max-w-lg flex-col border-l border-line bg-bg shadow-xl">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div>
            <h2 className="text-base font-semibold">Email extraction history</h2>
            <p className="text-[11px] text-muted">Grouped by job · live 0.5s · bulk over issues</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-full border border-line px-3 py-1 text-sm">
            Close
          </button>
        </div>

        <div className="flex flex-wrap gap-1.5 border-b border-line px-4 py-2">
          {(
            [
              ["all", "All"],
              ["running", "Live"],
              ["completed", "Done"],
              ["failed", "Failed"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              className={`rounded-full px-3 py-1 text-xs font-medium ${
                filter === id ? "bg-fg text-bg" : "border border-line text-muted"
              }`}
            >
              {label}{" "}
              {id === "all"
                ? counts.all
                : id === "running"
                  ? counts.running
                  : id === "completed"
                    ? counts.completed
                    : counts.failed}
            </button>
          ))}
        </div>

        {error ? <p className="px-4 py-2 text-sm text-red-500">{error}</p> : null}

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
          {filtered.length === 0 ? (
            <p className="py-12 text-center text-sm text-muted">No extraction jobs in this filter.</p>
          ) : null}
          {filtered.map((job) => {
            const n = job.emailsTotal ?? (job.emails || []).length;
            const key = job.bulkId || job.id;
            const open = openId === key;
            const live = job.status === "running" || job.status === "queued";
            const title = stripHtml(job.title || "Untitled job");
            const stage = stripHtml(job.stage || "");
            return (
              <div key={key} className="rounded-2xl border border-line bg-menu">
                <button
                  type="button"
                  className="flex w-full items-start gap-3 px-3 py-3 text-left"
                  onClick={() => setOpenId(open ? "" : key)}
                >
                  <span
                    className={`mt-1 inline-flex h-2 w-2 shrink-0 rounded-full ${
                      live
                        ? "animate-pulse bg-indigo"
                        : job.status === "completed"
                          ? "bg-emerald-500"
                          : job.status === "failed"
                            ? "bg-red-500"
                            : "bg-muted"
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{title}</span>
                      <span className="shrink-0 text-[10px] uppercase tracking-wide text-muted">
                        {job.type === "shopify-extraction" ? "shopify" : job.targetEmails || job.bulkId ? "bulk" : "job"}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-muted">
                      {job.status}
                      {stage ? ` · ${stage}` : ""}
                      {job.targetEmails ? ` · target ${job.targetEmails}` : ""}
                      {job.memberCount && job.memberCount > 1 ? ` · ${job.memberCount} parts` : ""}
                    </p>
                    <p className="mt-0.5 text-[11px] font-medium text-fg">
                      {n} email{n === 1 ? "" : "s"}
                      {job.progress ? ` · ${job.progress}%` : ""}
                    </p>
                  </div>
                  <span className="text-xs text-muted">{open ? "▾" : "▸"}</span>
                </button>
                {open ? (
                  <div className="border-t border-line px-3 py-2">
                    <button
                      type="button"
                      className="mb-2 rounded-full border border-line px-3 py-1 text-[11px] font-medium text-indigo"
                      onClick={() => {
                        const path = `/extract/${encodeURIComponent(job.id)}`;
                        window.location.assign(path);
                      }}
                    >
                      Open session · /extract/{job.id.slice(0, 12)}…
                    </button>
                    {n === 0 ? (
                      <p className="py-2 text-xs text-muted">
                        {live ? "Collecting…" : "No emails stored on this job yet."}
                      </p>
                    ) : (
                      <ul className="max-h-56 space-y-1 overflow-y-auto py-1">
                        {(job.emails || []).slice(0, 300).map((hit) => (
                          <li
                            key={hit.email}
                            className="flex items-center justify-between gap-2 rounded-lg bg-bg px-2 py-1 text-xs"
                          >
                            <span className="truncate font-medium">{hit.email}</span>
                            <span className="shrink-0 text-muted">{hit.role || ""}</span>
                          </li>
                        ))}
                        {n > 300 ? (
                          <li className="text-[11px] text-muted">…and {n - 300} more</li>
                        ) : null}
                      </ul>
                    )}
                    {n > 0 ? (
                      <button
                        type="button"
                        className="mt-2 text-xs font-medium text-indigo"
                        onClick={async () => {
                          let emails = job.emails || [];
                          try {
                            const fetched = await getJobEmails({ data: { id: job.id } });
                            if (Array.isArray(fetched) && fetched.length > emails.length) emails = fetched;
                          } catch {
                            /* fall back */
                          }
                          const csv = ["email,role,confidence,source"]
                            .concat(
                              emails.map(
                                (h) =>
                                  `"${h.email}","${h.role || ""}","${h.confidence}","${(h.source || "").replace(/"/g, "")}"`,
                              ),
                            )
                            .join("\n");
                          const blob = new Blob([csv], { type: "text/csv" });
                          const a = document.createElement("a");
                          a.href = URL.createObjectURL(blob);
                          a.download = `${title.slice(0, 40).replace(/\W+/g, "_") || "emails"}.csv`;
                          a.click();
                        }}
                      >
                        Download CSV
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}


type ExtractSession = {
  jobIds: string[];
  url: string;
  probe: JournalProbe | null;
  targetEmails: number;
  mode: ExtractMode;
  savedAt: string;
};

function saveExtractSession(jobId: string, session: ExtractSession) {
  try {
    try {
      localStorage.setItem(`genspark-extract:${jobId}`, JSON.stringify(session));
    } catch {
      // Probe trees can exceed the quota; keep the job link and re-probe on refresh.
      localStorage.setItem(`genspark-extract:${jobId}`, JSON.stringify({ ...session, probe: null }));
    }
    const idxRaw = localStorage.getItem("genspark-extract-index");
    const idx: string[] = idxRaw ? JSON.parse(idxRaw) : [];
    const next = [jobId, ...idx.filter((id) => id !== jobId)].slice(0, 40);
    localStorage.setItem("genspark-extract-index", JSON.stringify(next));
  } catch {
    /* ignore quota */
  }
}

function loadExtractSession(jobId: string): ExtractSession | null {
  try {
    const raw = localStorage.getItem(`genspark-extract:${jobId}`);
    if (!raw) return null;
    return JSON.parse(raw) as ExtractSession;
  } catch {
    return null;
  }
}

const SCOUT_SLOTS = 15;
const SCOUT_COLORS = [
  "#22c55e", "#3b82f6", "#a855f7", "#f59e0b", "#06b6d4",
  "#ec4899", "#14b8a6", "#6366f1", "#ef4444", "#84cc16",
  "#f97316", "#0ea5e9", "#d946ef", "#10b981", "#eab308",
];

type ScoutData = Awaited<ReturnType<typeof getScoutStatus>>;
type ScoutListsData = Awaited<ReturnType<typeof getScoutOutreachLists>>;
type ScoutDateData = Awaited<ReturnType<typeof getScoutDateLists>>;

function parseScoutEmails(raw: string): string[] {
  const found = raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of found) {
    const k = e.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

function dateInputValue(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function ScoutDateListsPage({ onBack, ownerId }: { onBack: () => void; ownerId?: string }) {
  const [to, setTo] = useState(() => dateInputValue(new Date()));
  const [from, setFrom] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 6);
    return dateInputValue(d);
  });
  const [data, setData] = useState<ScoutDateData | null>(null);
  const [loading, setLoading] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState("");
  const [copiedKey, setCopiedKey] = useState("");

  async function load(force = false) {
    if (!from || !to) return;
    setError("");
    if (force) setUpdating(true);
    else setLoading(true);
    try {
      const res = await getScoutDateLists({ data: { ownerId, from, to, force } });
      setData(res);
      if (res.error) setError(res.error);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read messages for these dates.");
    } finally {
      setLoading(false);
      setUpdating(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId, from, to]);

  useEffect(() => {
    const id = window.setInterval(() => void load(false), 60_000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId, from, to]);

  function setPreset(days: number) {
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - (days - 1));
    setFrom(dateInputValue(start));
    setTo(dateInputValue(end));
  }

  async function copyText(key: string, text: string) {
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const el = document.createElement("textarea");
        el.value = text;
        el.style.position = "fixed";
        el.style.opacity = "0";
        document.body.appendChild(el);
        el.select();
        document.execCommand("copy");
        document.body.removeChild(el);
      }
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((k) => (k === key ? "" : k)), 1600);
    } catch {
      setError("Could not copy. Select the text and copy it manually.");
    }
  }

  const busy = loading || updating;
  const listCards: { key: "all" | "received" | "sent"; title: string; note: string; tone: string; head: string }[] = [
    {
      key: "all",
      title: "All emails",
      note: "Replies and sent recipients together, newest first",
      tone: "border-slate-200",
      head: "bg-slate-50 text-slate-800",
    },
    {
      key: "received",
      title: "Replies / received",
      note: "People who sent a message in this time frame",
      tone: "border-green-200",
      head: "bg-green-50 text-green-900",
    },
    {
      key: "sent",
      title: "Sent recipients",
      note: "People you sent a message to in this time frame",
      tone: "border-blue-200",
      head: "bg-blue-50 text-blue-900",
    },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-[#f5f7fb] text-slate-900">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1440px] px-4 pb-6 pt-4 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={onBack}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                ← Mega Scout
              </button>
              <span className="grid size-12 place-items-center rounded-2xl bg-white text-[#2563eb] shadow-sm ring-1 ring-slate-200">
                <Clock3 className="size-7" />
              </span>
              <div>
                <h1 className="text-2xl font-extrabold leading-tight tracking-tight">Mail by Date</h1>
                <p className="text-sm font-medium text-[#2563eb]">Global copy-ready email lists from your connected Gmail accounts.</p>
              </div>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void load(true)}
              className="inline-flex h-12 items-center gap-2 rounded-xl bg-[#1d63f2] px-5 text-sm font-bold text-white shadow-md hover:bg-[#1552d4] disabled:opacity-60"
            >
              <RefreshCw className={`size-4 ${busy ? "animate-spin" : ""}`} /> Quick update
            </button>
          </div>

          {error ? (
            <div className="mt-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">{error}</div>
          ) : null}

          <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-end gap-3">
              <label className="text-xs font-bold text-slate-700">
                From
                <input
                  type="date"
                  value={from}
                  max={to}
                  onChange={(e) => setFrom(e.target.value)}
                  className="mt-1 block h-11 rounded-xl border border-slate-300 px-3 text-sm font-medium outline-none focus:border-[#2563eb]"
                />
              </label>
              <label className="text-xs font-bold text-slate-700">
                To
                <input
                  type="date"
                  value={to}
                  min={from}
                  onChange={(e) => setTo(e.target.value)}
                  className="mt-1 block h-11 rounded-xl border border-slate-300 px-3 text-sm font-medium outline-none focus:border-[#2563eb]"
                />
              </label>
              <div className="flex flex-wrap items-center gap-2">
                {[
                  { label: "Today", days: 1 },
                  { label: "Last 7 days", days: 7 },
                  { label: "Last 30 days", days: 30 },
                ].map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => setPreset(p.days)}
                    className="h-11 rounded-xl border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <div className="ml-auto text-right text-[11px] text-slate-500">
                <p className="font-semibold text-slate-700">
                  {data ? `${data.accountCount} connected Gmail ${data.accountCount === 1 ? "account" : "accounts"}` : "Connecting…"}
                </p>
                {data?.updatedAt ? <p>Updated {new Date(data.updatedAt).toLocaleString()}</p> : null}
              </div>
            </div>
            <p className="mt-2 text-[11px] text-slate-500">
              This reads sent and received mail in the time frame from every Gmail account connected in Mega Scout. It is not tied to a campaign. Lists update every minute, or press Quick update.
            </p>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
            {listCards.map((card) => {
              const emails = data?.[card.key] ?? [];
              return (
                <div key={card.key} className={`rounded-xl border bg-white ${card.tone}`}>
                  <div className={`flex flex-wrap items-center justify-between gap-2 rounded-t-xl px-3 py-2 ${card.head}`}>
                    <div>
                      <p className="text-sm font-bold">{card.title}</p>
                      <p className="text-[11px] opacity-80">{emails.length} emails · {card.note}</p>
                    </div>
                    <button
                      type="button"
                      disabled={!emails.length}
                      onClick={() => void copyText(card.key, emails.join("\n"))}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <Copy className="size-3.5" /> {copiedKey === card.key ? "Copied" : "Copy list"}
                    </button>
                  </div>
                  <textarea
                    readOnly
                    value={emails.join("\n")}
                    rows={8}
                    placeholder={loading ? "Reading Gmail…" : "No emails in this time frame."}
                    className="h-56 w-full resize-y rounded-b-xl bg-white px-3 py-2 font-mono text-xs text-slate-700 outline-none"
                  />
                </div>
              );
            })}
          </div>

          <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Mail className="size-5 text-[#2563eb]" />
                <h2 className="text-sm font-bold">Messages, newest first</h2>
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                  {data?.messages.length ?? 0} messages from all accounts
                </span>
              </div>
              <span className="text-[11px] text-slate-500">
                {data ? `${data.received.length} replies · ${data.sent.length} sent recipients` : ""}
              </span>
            </div>
            {data?.messages?.length ? (
              <ul className="mt-3 max-h-[520px] divide-y divide-slate-100 overflow-y-auto">
                {data.messages.slice(0, 300).map((msg) => (
                  <li key={msg.id} className="flex flex-wrap items-start justify-between gap-2 px-1 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold ${
                            msg.direction === "sent" ? "bg-blue-50 text-blue-700" : "bg-green-50 text-green-700"
                          }`}
                        >
                          {msg.direction === "sent" ? <Send className="size-3" /> : <BadgeCheck className="size-3" />}
                          {msg.direction === "sent" ? "Sent to" : "Received from"}
                        </span>
                        <span className="font-mono text-xs font-semibold text-slate-800">{msg.email}</span>
                        {msg.name ? <span className="text-xs text-slate-500">{msg.name}</span> : null}
                      </div>
                      <p className="mt-1 truncate text-xs font-medium text-slate-700">{msg.subject || "(no subject)"}</p>
                      <p className="mt-0.5 text-[11px] text-slate-400">
                        {new Date(msg.at).toLocaleString()} · {msg.accountEmail || `Slot ${msg.slot}`}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void copyText(msg.id, msg.email)}
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      <Copy className="size-3.5" /> {copiedKey === msg.id ? "Copied" : "Copy"}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-xs text-slate-500">
                {loading ? "Reading Gmail accounts…" : "No messages found in this time frame."}
              </p>
            )}
            {data && data.messages.length > 300 ? (
              <p className="mt-2 text-[11px] text-slate-500">Showing the newest 300 messages. Every email is still in the lists above.</p>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function MegaScoutPage({
  onBack,
  onOpenDateLists,
  ownerId,
}: {
  onBack: () => void;
  onOpenDateLists: () => void;
  ownerId?: string;
}) {
  const [status, setStatus] = useState<ScoutData | null>(null);
  const [rawText, setRawText] = useState("");
  const [speed, setSpeed] = useState(1);
  const [slotState, setSlotState] = useState<Record<number, string>>({});
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [logOpen, setLogOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [responsesOpen, setResponsesOpen] = useState(false);
  const [syncingReplies, setSyncingReplies] = useState(false);
  const [listsOpen, setListsOpen] = useState(false);
  const [lists, setLists] = useState<ScoutListsData | null>(null);
  const [listsLoading, setListsLoading] = useState(false);
  const [listsSyncing, setListsSyncing] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [hydrated, setHydrated] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const restoredRef = useRef(false);

  const campaign = status?.campaign;
  const active = campaign?.status === "running";

  useEffect(() => {
    try {
      setSubject((prev) => prev || localStorage.getItem("scout-subject") || "");
      setBody((prev) => prev || localStorage.getItem("scout-body") || "");
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    if (!status || restoredRef.current) return;
    restoredRef.current = true;
    const c = status.campaign;
    if (c) {
      if (c.rawText) setRawText(c.rawText);
      if (c.subject) setSubject(c.subject);
      if (c.body) setBody(c.body);
      if (c.speedSeconds) setSpeed(c.speedSeconds);
    }
    setHydrated(true);
  }, [status]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem("scout-subject", subject);
      localStorage.setItem("scout-body", body);
    } catch {
      /* ignore */
    }
    const id = window.setTimeout(() => {
      void saveScoutCampaign({
        data: { ownerId, rawText, subject, body, speedSeconds: speed },
      }).catch(() => {});
    }, 700);
    return () => window.clearTimeout(id);
  }, [hydrated, ownerId, rawText, subject, body, speed]);

  async function refreshStatus() {
    try {
      const next = await getScoutStatus({ data: { ownerId } });
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read Mega Scout status.");
    }
  }

  async function toggleResponses() {
    const opening = !responsesOpen;
    setResponsesOpen(opening);
    if (opening) {
      try {
        await markScoutRepliesSeen({ data: { ownerId } });
      } catch {
        /* ignore */
      }
      await refreshStatus();
    }
  }

  async function syncRepliesNow() {
    setSyncingReplies(true);
    setError("");
    try {
      const res = await syncScoutReplies({ data: { ownerId } });
      if (!res.ok && res.error) setError(res.error);
      else setNote(res.added ? `${res.added} new replies found.` : "No new replies yet.");
      await refreshStatus();
      await refreshLists(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sync replies.");
    } finally {
      setSyncingReplies(false);
    }
  }

  async function refreshLists(force = false) {
    try {
      setListsLoading(true);
      const data = await getScoutOutreachLists({ data: { ownerId, force } });
      setLists(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read the email lists.");
    } finally {
      setListsLoading(false);
    }
  }

  async function toggleLists() {
    const opening = !listsOpen;
    setListsOpen(opening);
    if (opening) await refreshLists();
  }

  async function syncListsNow() {
    setListsSyncing(true);
    setError("");
    try {
      const res = await syncScoutReplies({ data: { ownerId } });
      if (!res.ok && res.error) setError(res.error);
      else setNote(res.added ? `${res.added} new replies found. Lists updated.` : "No new replies. Lists updated.");
      await refreshLists(true);
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sync the lists.");
    } finally {
      setListsSyncing(false);
    }
  }

  async function copyList(key: string, emails: string[]) {
    const text = emails.join("\n");
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const el = document.createElement("textarea");
        el.value = text;
        el.style.position = "fixed";
        el.style.opacity = "0";
        document.body.appendChild(el);
        el.select();
        document.execCommand("copy");
        document.body.removeChild(el);
      }
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((k) => (k === key ? "" : k)), 1600);
    } catch {
      setError("Could not copy. Select the text and copy it manually.");
    }
  }

  useEffect(() => {
    void refreshStatus();
    const id = window.setInterval(() => void refreshStatus(), 5000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId]);

  useEffect(() => {
    void refreshLists();
    const id = window.setInterval(() => void refreshLists(true), 5 * 60 * 1000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId]);

  const recipients = useMemo(() => parseScoutEmails(rawText), [rawText]);
  const slots = status?.slots ?? [];
  const connectedCount = slots.filter((s) => s.connected).length;
  const replyGroups = useMemo(() => {
    const map = new Map<string, { key: string; label: string; slot: number; items: ScoutData["replies"] }>();
    for (const r of status?.replies ?? []) {
      const key = r.accountEmail || `slot-${r.slot}`;
      let group = map.get(key);
      if (!group) {
        const slotEmail = slots.find((s) => s.slot === r.slot)?.email || "";
        group = {
          key,
          label: r.accountEmail || slotEmail || `Gmail slot ${r.slot}`,
          slot: r.slot,
          items: [],
        };
        map.set(key, group);
      }
      group.items.push(r);
    }
    return [...map.values()].sort((a, b) => a.slot - b.slot);
  }, [status?.replies, slots]);

  async function connectSlot(slot: number) {
    setError("");
    setNote("");
    setSlotState((p) => ({ ...p, [slot]: "Opening Gmail…" }));
    try {
      const res = await connectScoutGmail({ data: { ownerId, slot } });
      if (res.connected) {
        setNote(`Slot ${slot} is already connected.`);
        await refreshStatus();
      } else if (res.url) {
        window.open(res.url, "_blank", "noopener,noreferrer");
        setNote(`Slot ${slot}: approve Gmail access in the new tab, then come back.`);
      } else {
        setError(res.error || "Could not start the Gmail connection.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the Gmail connection.");
    } finally {
      setSlotState((p) => {
        const next = { ...p };
        if (!String(next[slot] || "").startsWith("Sending")) delete next[slot];
        return next;
      });
    }
  }

  async function disconnectSlot(slot: number) {
    setError("");
    setNote("");
    setSlotState((p) => ({ ...p, [slot]: "Disconnecting…" }));
    try {
      const res = await disconnectScoutGmail({ data: { ownerId, slot } });
      if (res.disconnected) {
        setNote(`Slot ${slot} disconnected.`);
        await refreshStatus();
      } else {
        setError(res.error || "Could not disconnect that Gmail account.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not disconnect that Gmail account.");
    } finally {
      setSlotState((p) => {
        const next = { ...p };
        delete next[slot];
        return next;
      });
    }
  }

  async function onUploadFile(file: File) {
    try {
      const text = await file.text();
      setRawText((prev) => (prev ? prev + "\n" : "") + text);
    } catch {
      setError("Could not read that file.");
    }
  }

  function openCompose() {
    setError("");
    setNote("");
    if (!recipients.length) {
      setError("Upload or paste recipient emails first.");
      return;
    }
    if (!connectedCount) {
      setError("Connect at least one Gmail slot first.");
      return;
    }
    setComposeOpen(true);
  }

  async function stopSending() {
    setNote("Stopping Mega Scout…");
    setError("");
    try {
      await stopScoutCampaign({ data: { ownerId } });
      await refreshStatus();
      setNote("Mega Scout stopped. Press Resume to continue from where it stopped.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not stop Mega Scout.");
    }
  }

  async function startSending() {
    const list = recipients;
    const connected = slots.filter((s) => s.connected).map((s) => s.slot);
    if (!list.length) {
      setError("Upload or paste recipient emails first.");
      return;
    }
    if (!connected.length) {
      setError("Connect at least one Gmail slot first.");
      return;
    }
    setComposeOpen(false);
    setError("");
    setNote("");
    try {
      localStorage.setItem("scout-subject", subject);
      localStorage.setItem("scout-body", body);
    } catch {
      /* ignore */
    }
    try {
      const res = await startScoutCampaign({
        data: { ownerId, rawText, subject, body, speedSeconds: speed },
      });
      if (!res.ok) {
        setError(res.error || "Could not start Mega Scout.");
        return;
      }
      setNote("Mega Scout is running on the server. You can close this page and it will keep sending.");
      await refreshStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start Mega Scout.");
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-[#f5f7fb] text-slate-900">
      <input
        ref={fileRef}
        type="file"
        accept=".txt,.csv,text/plain,text/csv"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void onUploadFile(f);
          e.target.value = "";
        }}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1440px] px-4 pb-6 pt-4 sm:px-6">
          {/* Header */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={onBack}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                ← Back
              </button>
              <span className="grid size-12 place-items-center rounded-2xl bg-white text-[#2563eb] shadow-sm ring-1 ring-slate-200">
                <Send className="size-7 -rotate-12" />
              </span>
              <div>
                <h1 className="text-2xl font-extrabold leading-tight tracking-tight">Mega Scout</h1>
                <p className="text-sm font-medium text-[#2563eb]">Send. Track. Grow.</p>
              </div>
            </div>
            {active ? (
              <button
                type="button"
                onClick={stopSending}
                className="inline-flex h-12 items-center gap-2 rounded-xl bg-red-600 px-5 text-sm font-bold text-white shadow-md hover:bg-red-700"
              >
                <Square className="size-4 fill-white" /> Stop Mega Scout
              </button>
            ) : (
              <button
                type="button"
                onClick={openCompose}
                className="inline-flex h-12 items-center gap-2 rounded-xl bg-[#1d63f2] px-5 text-sm font-bold text-white shadow-md hover:bg-[#1552d4]"
              >
                <Play className="size-4 fill-white" />{" "}
                {campaign && campaign.status === "stopped" && campaign.pending > 0
                  ? "Resume Mega Scout"
                  : "Activate Mega Scout"}
              </button>
            )}
          </div>

          {status && !status.configured ? (
            <div className="mt-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              <strong>Composio is not configured yet.</strong> Add <code className="rounded bg-amber-100 px-1">COMPOSIO_API_KEY</code> to
              the site environment (Render → Environment). Then each slot can connect its own Gmail account.
            </div>
          ) : null}
          {error ? (
            <div className="mt-4 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</div>
          ) : null}
          {note ? (
            <div className="mt-4 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">{note}</div>
          ) : null}
          {campaign ? (
            <div className="mt-4 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-bold text-slate-800">
                  Server campaign: <span className="capitalize">{campaign.status}</span>
                </p>
                <p className="text-xs font-semibold text-slate-600">
                  {campaign.sent + campaign.failed} / {campaign.total} attempted · {campaign.sent} sent · {campaign.failed} failed · {campaign.pending} remaining
                </p>
              </div>
              <p className="mt-1 text-xs text-slate-500">
                Saved list and progress. Sending continues on the server when this page or your laptop is off.
              </p>
              {campaign.waitingUntil ? (
                <p className="mt-1 text-xs font-semibold text-amber-700">
Daily sending limit reached on all connected slots. It resumes automatically at {new Date(campaign.waitingUntil).toLocaleString()}.
                </p>
              ) : null}
              {campaign.completedAt ? (
                <p className="mt-1 text-xs font-semibold text-green-700">
                  Finished at {new Date(campaign.completedAt).toLocaleString()}.
                </p>
              ) : null}
              {campaign.lastError ? (
                <p className="mt-1 text-xs text-red-700">Last issue: {campaign.lastError}</p>
              ) : null}
            </div>
          ) : null}

          {/* Toolbar */}
          <div className="mt-5 grid grid-cols-1 gap-3 lg:grid-cols-[auto_auto_minmax(260px,1fr)_auto_auto]">
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => setLogOpen((v) => !v)}
                className="inline-flex h-14 items-center gap-2 rounded-xl border border-slate-200 bg-white px-5 text-sm font-semibold shadow-sm hover:bg-slate-50"
              >
                <List className="size-5 text-[#2563eb]" /> Log
              </button>
              <button
                type="button"
                onClick={() => void toggleResponses()}
                className={`relative inline-flex h-14 items-center gap-2 rounded-xl border px-5 text-sm font-semibold shadow-sm ${
                  responsesOpen
                    ? "border-amber-400 bg-amber-50 text-amber-900"
                    : "border-slate-200 bg-white hover:bg-slate-50"
                }`}
              >
                <BadgeCheck className={`size-5 ${(status?.newReplies ?? 0) > 0 ? "text-amber-500" : "text-[#2563eb]"}`} />
                Responses
                {(status?.newReplies ?? 0) > 0 ? (
                  <span className="absolute -right-2 -top-2 grid h-6 min-w-6 place-items-center rounded-full bg-gradient-to-br from-amber-300 to-amber-500 px-1.5 text-[11px] font-black text-amber-950 shadow ring-2 ring-white">
                    {status?.newReplies}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                onClick={() => void toggleLists()}
                className={`inline-flex h-14 items-center gap-2 rounded-xl border px-5 text-sm font-semibold shadow-sm ${
                  listsOpen
                    ? "border-blue-400 bg-blue-50 text-blue-900"
                    : "border-slate-200 bg-white hover:bg-slate-50"
                }`}
              >
                <Copy className="size-5 text-[#2563eb]" />
                Lists
              </button>
              <button
                type="button"
                onClick={onOpenDateLists}
                title="Copy-ready email lists by date from your connected Gmail accounts"
                className="inline-flex h-14 items-center gap-2 rounded-xl border border-slate-200 bg-white px-5 text-sm font-semibold shadow-sm hover:bg-slate-50"
              >
                <Clock3 className="size-5 text-[#2563eb]" />
                Date lists
              </button>
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="inline-flex h-14 items-center gap-2 rounded-xl bg-[#1d63f2] px-6 text-sm font-bold text-white shadow-md hover:bg-[#1552d4]"
              >
                <Upload className="size-5" /> Upload
              </button>
            </div>
            <div />
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const f = e.dataTransfer.files?.[0];
                if (f) void onUploadFile(f);
              }}
              className="rounded-xl border-2 border-dashed border-[#9db8f5] bg-white/70 p-2"
            >
              <p className="text-xs font-bold text-slate-800">Upload Emails (Optional)</p>
              <div className="mt-1 flex items-center gap-2">
                <CloudUpload className="size-8 shrink-0 text-[#2563eb]" />
                <textarea
                  value={rawText}
                  onChange={(e) => setRawText(e.target.value)}
                  rows={2}
                  placeholder="Paste emails or drop files here (TXT, CSV, or any text file)"
                  className="min-h-[44px] w-full resize-y bg-transparent text-xs text-slate-700 outline-none placeholder:text-slate-500"
                />
              </div>
              {recipients.length ? (
                <p className="text-[11px] font-semibold text-[#1d63f2]">{recipients.length} unique emails ready</p>
              ) : null}
            </div>
            <div className="rounded-xl border border-slate-200 bg-white px-4 py-2 shadow-sm">
              <p className="text-xs font-bold">Send Speed (Per Slot)</p>
              <div className="mt-1 flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 px-2">
                <Zap className="size-4 text-[#2563eb]" />
                <span className="text-sm font-medium">1 email / 1 sec per slot</span>
              </div>
            </div>
            <div className="flex items-center gap-5 rounded-xl border border-slate-200 bg-white px-4 py-2 shadow-sm">
              <div>
                <p className="text-[11px] font-medium text-slate-500">Total Emails Today</p>
                <p className="text-2xl font-extrabold leading-tight">{status?.todayTotal ?? 0}</p>
              </div>
              <div className="h-10 w-px bg-slate-200" />
              <div>
                <p className="text-[11px] font-medium text-slate-500">Overall Total</p>
                <p className="text-2xl font-extrabold leading-tight">{status?.overallTotal ?? 0}</p>
              </div>
            </div>
          </div>

          {logOpen ? (
            <div className="mt-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold">Send log</h2>
                <button type="button" onClick={() => setLogOpen(false)} className="text-xs text-slate-500">
                  Close
                </button>
              </div>
              {status?.log?.length ? (
                <ul className="mt-2 max-h-60 space-y-1 overflow-y-auto text-xs">
                  {status.log.map((row, i) => (
                    <li key={`${row.at}-${row.to}-${i}`} className="flex flex-wrap gap-2 rounded-lg bg-slate-50 px-2 py-1.5">
                      <span className="text-slate-500">{new Date(row.at).toLocaleTimeString()}</span>
                      <span className="font-semibold">Slot {row.slot}</span>
                      <span className="font-mono">{row.to}</span>
                      <span className={row.status === "sent" ? "font-semibold text-green-600" : "font-semibold text-red-600"}>
                        {row.status}
                        {row.error ? ` — ${row.error}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-xs text-slate-500">No emails sent yet.</p>
              )}
            </div>
          ) : null}

          {responsesOpen ? (
            <div className="mt-4 rounded-2xl border border-amber-200 bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <BadgeCheck className="size-5 text-amber-500" />
                  <h2 className="text-sm font-bold">Responses</h2>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                    {status?.replies?.length ?? 0} total · grouped by Gmail account
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={syncingReplies}
                    onClick={() => void syncRepliesNow()}
                    className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-xs font-semibold hover:bg-slate-50 disabled:opacity-60"
                  >
                    <RefreshCw className={`size-3.5 ${syncingReplies ? "animate-spin" : ""}`} /> Sync now
                  </button>
                  <button type="button" onClick={() => setResponsesOpen(false)} className="text-xs text-slate-500">
                    Close
                  </button>
                </div>
              </div>
              {status?.alerts?.toEmail ? (
                <p className="mt-2 text-[11px] text-slate-500">
                  New replies are also emailed to {status.alerts.toEmail}.
                  {status.alerts.lastAlertAt
                    ? ` Last alert: ${new Date(status.alerts.lastAlertAt).toLocaleString()}.`
                    : ""}
                </p>
              ) : null}
              {status?.alerts?.lastAlertError ? (
                <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  Last alert error: {status.alerts.lastAlertError}
                </p>
              ) : null}
              {status?.replyError ? (
                <p className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{status.replyError}</p>
              ) : null}
              {replyGroups.length ? (
                <div className="mt-3 space-y-4">
                  {replyGroups.map((group) => (
                    <div key={group.key} className="rounded-xl border border-slate-200">
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-xl bg-amber-50/70 px-3 py-2">
                        <div className="flex items-center gap-2">
                          <span className="grid size-6 place-items-center rounded-full bg-white text-xs font-black text-[#4285F4] shadow-sm ring-1 ring-slate-200">G</span>
                          <span className="text-sm font-bold text-slate-800">{group.label}</span>
                          <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-500 ring-1 ring-slate-200">
                            Slot {group.slot}
                          </span>
                        </div>
                        <span className="text-[11px] font-semibold text-amber-700">
                          {group.items.length} {group.items.length === 1 ? "reply" : "replies"}
                        </span>
                      </div>
                      <ul className="divide-y divide-slate-100">
                        {group.items.map((reply) => (
                          <li key={reply.id} className="px-3 py-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="text-sm font-semibold text-slate-800">
                                {reply.fromName || reply.fromEmail}{" "}
                                {reply.fromName ? (
                                  <span className="font-normal text-slate-500">&lt;{reply.fromEmail}&gt;</span>
                                ) : null}
                              </p>
                              <time className="text-[11px] text-slate-500">
                                {new Date(reply.receivedAt).toLocaleString()}
                              </time>
                            </div>
                            <p className="mt-0.5 text-xs font-medium text-slate-700">{reply.subject || "(no subject)"}</p>
                            {reply.snippet ? (
                              <p className="mt-1 text-xs leading-relaxed text-slate-500">{reply.snippet}</p>
                            ) : null}
                            <p className="mt-1 text-[11px] text-slate-400">
                              Reply to {reply.recipient} · sent from {group.label}
                            </p>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-3 text-xs text-slate-500">
                  No replies yet. Mega Scout checks each connected Gmail inbox every minute and shows replies here, grouped by the Gmail account that sent the email.
                </p>
              )}
            </div>
          ) : null}

          {listsOpen ? (
            <div className="mt-4 rounded-2xl border border-blue-200 bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Copy className="size-5 text-[#2563eb]" />
                  <h2 className="text-sm font-bold">Copy-ready email lists</h2>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                    {lists ? `${lists.replied.length} replied · ${lists.sentNoReply.length} sent, no reply` : "Loading…"}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={listsSyncing || listsLoading}
                    onClick={() => void syncListsNow()}
                    className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 px-3 text-xs font-semibold hover:bg-slate-50 disabled:opacity-60"
                  >
                    <RefreshCw className={`size-3.5 ${listsSyncing || listsLoading ? "animate-spin" : ""}`} /> Sync now
                  </button>
                  <button type="button" onClick={() => setListsOpen(false)} className="text-xs text-slate-500">
                    Close
                  </button>
                </div>
              </div>
              <p className="mt-2 text-[11px] text-slate-500">
                List 1 has everyone who replied. List 2 has everyone marked as sent who did not reply. Lists update every 5 minutes, or press Sync now.
                {lists?.updatedAt ? ` Last updated: ${new Date(lists.updatedAt).toLocaleString()}.` : ""}
              </p>
              <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
                <div className="rounded-xl border border-green-200">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-xl bg-green-50 px-3 py-2">
                    <div>
                      <p className="text-sm font-bold text-green-900">Replied</p>
                      <p className="text-[11px] text-green-700">{lists?.replied.length ?? 0} emails</p>
                    </div>
                    <button
                      type="button"
                      disabled={!lists?.replied.length}
                      onClick={() => void copyList("replied", lists?.replied ?? [])}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-green-200 bg-white px-3 text-xs font-bold text-green-800 hover:bg-green-50 disabled:opacity-50"
                    >
                      <Copy className="size-3.5" /> {copiedKey === "replied" ? "Copied" : "Copy list"}
                    </button>
                  </div>
                  <textarea
                    readOnly
                    value={(lists?.replied ?? []).join("\n")}
                    rows={8}
                    placeholder="No replies yet."
                    className="h-56 w-full resize-y rounded-b-xl bg-white px-3 py-2 font-mono text-xs text-slate-700 outline-none"
                  />
                </div>
                <div className="rounded-xl border border-slate-200">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-xl bg-slate-50 px-3 py-2">
                    <div>
                      <p className="text-sm font-bold text-slate-800">Sent, no reply</p>
                      <p className="text-[11px] text-slate-600">{lists?.sentNoReply.length ?? 0} emails</p>
                    </div>
                    <button
                      type="button"
                      disabled={!lists?.sentNoReply.length}
                      onClick={() => void copyList("sentNoReply", lists?.sentNoReply ?? [])}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <Copy className="size-3.5" /> {copiedKey === "sentNoReply" ? "Copied" : "Copy list"}
                    </button>
                  </div>
                  <textarea
                    readOnly
                    value={(lists?.sentNoReply ?? []).join("\n")}
                    rows={8}
                    placeholder="No sent emails yet."
                    className="h-56 w-full resize-y rounded-b-xl bg-white px-3 py-2 font-mono text-xs text-slate-700 outline-none"
                  />
                </div>
              </div>
            </div>
          ) : null}

          {/* Slot grid */}
          <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {(slots.length ? slots : Array.from({ length: SCOUT_SLOTS }, (_, i) => null)).map((slot, index) => {
              const n = slot?.slot ?? index + 1;
              const color = SCOUT_COLORS[index % SCOUT_COLORS.length]!;
              const connected = Boolean(slot?.connected);
              const stateText = slot?.duplicateOf
                ? `Same Gmail as slot ${slot.duplicateOf} — disconnect one`
                : slotState[n] || (connected ? (active ? "Server sending" : "Idle") : "Idle");
              const isSending = stateText.startsWith("Sending") || stateText === "Opening Gmail…" || stateText === "Server sending";
              return (
                <div key={n} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="size-2.5 rounded-full" style={{ background: color }} />
                      <span className="text-sm font-bold">Slot {n}</span>
                    </div>
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                        slot?.duplicateOf
                          ? "bg-amber-100 text-amber-700"
                          : connected
                            ? "bg-green-100 text-green-700"
                            : "bg-emerald-50 text-emerald-600"
                      }`}
                    >
                      {slot?.duplicateOf ? "Duplicate" : connected ? "Connected" : "Ready"}
                    </span>
                  </div>
                  <div className="mt-3 flex justify-center">
                    {connected ? (
                      <div className="flex items-center gap-2">
                        <span className="inline-flex h-11 max-w-full items-center gap-2 rounded-xl border border-green-200 bg-green-50 px-4 text-xs font-bold text-green-800">
                          <span className="grid size-5 shrink-0 place-items-center rounded-full bg-white text-sm font-black text-[#4285F4] shadow-sm">G</span>
                          <span className="truncate">{slot?.email || `Gmail · ${slot?.alias}`}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => void disconnectSlot(n)}
                          className="inline-flex h-11 items-center rounded-xl border border-red-200 bg-red-50 px-3 text-xs font-bold text-red-700 hover:bg-red-100"
                        >
                          Disconnect
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={isSending}
                        onClick={() => void connectSlot(n)}
                        className="inline-flex h-11 items-center gap-2 rounded-xl bg-[#1d63f2] px-5 text-sm font-bold text-white shadow-md hover:bg-[#1552d4] disabled:opacity-60"
                      >
                        <span className="grid size-5 place-items-center rounded-full bg-white text-sm font-black text-[#4285F4]">G</span>
                        Connect Gmail
                      </button>
                    )}
                  </div>
                  <div className="mt-3 flex items-center justify-center gap-3 text-xs text-slate-600">
                    <span className="inline-flex items-center gap-1">
                      <Mail className="size-3.5 text-[#2563eb]" /> Today:{" "}
                      <strong className="text-slate-900">
                        {status?.todayBySlot?.[String(n)] ?? 0}/{status?.todayLimitBySlot?.[String(n)] ?? 250}
                      </strong>
                    </span>
                    <span className="h-3 w-px bg-slate-200" />
                    <span className="inline-flex items-center gap-1">
                      <Send className="size-3.5 text-[#2563eb]" /> Total:{" "}
                      <strong className="text-slate-900">{status?.totalBySlot?.[String(n)] ?? 0}</strong>
                    </span>
                  </div>
                  <div className="mt-3 flex h-9 items-center justify-center gap-1.5 rounded-lg bg-slate-100 px-3 text-xs font-medium text-slate-600">
                    <span
                      className={`size-2 rounded-full ${isSending ? "animate-pulse bg-[#1d63f2]" : connected ? "bg-green-500" : "bg-slate-400"}`}
                    />
                    <span className="truncate">
                      {stateText === "Idle" ? (connected ? "Status: Connected" : "Status: Idle") : `Status: ${stateText}`}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Footer */}
          <div className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-4 text-xs text-slate-500">
            <span>Mega Scout v1.0.0 | Smart. Reliable. Fast.</span>
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-700">
              <span className="size-2 rounded-full bg-emerald-500" /> System Online
            </span>
          </div>
        </div>
      </div>

      {composeOpen ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4" onClick={() => setComposeOpen(false)}>
          <div
            className="w-full max-w-lg rounded-2xl bg-white p-5 text-slate-900 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-lg font-bold">Activate Mega Scout</h2>
            <p className="mt-1 text-xs text-slate-500">
              {recipients.length} recipients · {connectedCount} connected Gmail slots · 1 email every {speed}s per slot · equal split across slots
            </p>
            <label className="mt-4 block text-xs font-bold text-slate-700">Subject</label>
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Hello from our team"
              className="mt-1 h-11 w-full rounded-xl border border-slate-300 px-3 text-sm outline-none focus:border-[#2563eb]"
            />
            <label className="mt-3 block text-xs font-bold text-slate-700">Message</label>
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              rows={6}
              placeholder="Hello,\n\nI found your paper and would like to share something useful.\n\nBest regards"
              className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm outline-none focus:border-[#2563eb]"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              Use <code className="rounded bg-slate-100 px-1">{"{{email}}"}</code> to insert the recipient address and <code className="rounded bg-slate-100 px-1">{"{name}"}</code> to insert the recipient name.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setComposeOpen(false)}
                className="h-11 rounded-xl border border-slate-300 px-4 text-sm font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void startSending()}
                className="inline-flex h-11 items-center gap-2 rounded-xl bg-[#1d63f2] px-5 text-sm font-bold text-white hover:bg-[#1552d4]"
              >
                <Play className="size-4 fill-white" /> Start sending
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function JournalExtractPage({
  onBack,
  onOpenLibrary,
  ownerId,
  initialJobId,
}: {
  onBack: () => void;
  onOpenLibrary: () => void;
  ownerId?: string;
  initialJobId?: string;
}) {
  const [url, setUrl] = useState("");
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<JournalProbe | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [mode, setMode] = useState<ExtractMode>("emails-only");
  const [targetEmails, setTargetEmails] = useState<number>(50000);
  const [starting, setStarting] = useState(false);
  const [note, setNote] = useState("");
  const [liveEmails, setLiveEmails] = useState<EmailHit[]>([]);
  const [activeJobIds, setActiveJobIds] = useState<string[]>(initialJobId ? [initialJobId] : []);
  const [showHistory, setShowHistory] = useState(false);
  const [sessionJobId, setSessionJobId] = useState<string | undefined>(initialJobId);

  // Full set known from the queue (may jump); we reveal one-by-one on the right.
  const knownEmailsRef = useRef<EmailHit[]>([]);
  const revealTimerRef = useRef<number | null>(null);
  // Throttle full-email fetches used when a job has more rows than the poll cap.
  const fullFetchAtRef = useRef<Record<string, number>>({});

  // Restore session from URL job id (refresh-safe, also shows live emails after refresh)
  useEffect(() => {
    setSessionJobId(initialJobId);
    if (!initialJobId) return;
    // Always keep this job active so polling and streaming resume after refresh.
    setActiveJobIds((prev) => (prev.includes(initialJobId) ? prev : [initialJobId]));
    let cancelled = false;
    void (async () => {
      try {
        const session = loadExtractSession(initialJobId);
        if (session) {
          if (session.url) setUrl(session.url);
          if (session.targetEmails) setTargetEmails(session.targetEmails);
          if (session.mode) setMode(session.mode);
          if (session.probe) setProbe(session.probe);
          if (session.jobIds?.length) {
            setActiveJobIds((prev) => Array.from(new Set([...session.jobIds!, ...prev])));
          }
        }
        const jobs = await getWorkspaceProgress({ data: { ownerId, jobIds: [initialJobId] } });
        if (cancelled) return;
        const job = jobs[0];
        if (!job) return;
        let jobEmails = job.emails || [];
        try {
          const fetched = await getJobEmails({ data: { id: job.id } });
          if (Array.isArray(fetched) && fetched.length > jobEmails.length) jobEmails = fetched;
        } catch {
          /* fall back */
        }
        const emails = jobEmails.filter((h) => isRealEmail(h.email));
        if (emails.length) {
          knownEmailsRef.current = emails;
          setLiveEmails((prev) => {
            if (prev.length) return prev;
            return emails;
          });
        }
        setNote(job.stage || "Loaded from job history");
        const jobUrl = job.sourceUrl || "";
        if (jobUrl) {
          setUrl((cur) => cur || jobUrl);
          if (!session?.probe) {
            // localStorage probe may be too big; rebuild the left panel from the job URL.
            try {
              const restored = await probeJournal({ data: { url: jobUrl } });
              if (!cancelled && restored) {
                setProbe(restored);
                if (!session?.targetEmails && job.targetEmails) setTargetEmails(job.targetEmails);
                setNote("Restored session from URL — polling job progress…");
              }
            } catch {
              /* keep the live email panel working even if probe fails */
            }
          }
        }
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialJobId, ownerId]);

  // Poll only the active jobs every 0.5s so new emails enter the known pool fast.
  useEffect(() => {
    if (!activeJobIds.length) return;
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const jobs = await getWorkspaceProgress({ data: { ownerId, jobIds: activeJobIds } });
        if (cancelled) return;
        const merged = new Map<string, EmailHit>();
        for (const hit of knownEmailsRef.current) merged.set(hit.email, hit);
        for (const job of jobs) {
          let jobEmails = job.emails || [];
          const total = job.emailsTotal ?? jobEmails.length;
          const lastFetch = fullFetchAtRef.current[job.id] || 0;
          // Polling caps each job at 200 emails. Fetch the full list until the
          // live panel has every address the job has stored.
          if (total > jobEmails.length && Date.now() - lastFetch > 4000) {
            fullFetchAtRef.current[job.id] = Date.now();
            try {
              const fetched = await getJobEmails({ data: { id: job.id } });
              if (Array.isArray(fetched) && fetched.length > jobEmails.length) jobEmails = fetched;
            } catch {
              /* keep the polled page */
            }
          }
          for (const hit of jobEmails) {
            const prev = merged.get(hit.email);
            if (!prev || prev.confidence < hit.confidence) merged.set(hit.email, hit);
          }
        }
        const sorted = [...merged.values()].sort(
          (a, b) => b.confidence - a.confidence || a.email.localeCompare(b.email),
        );
        knownEmailsRef.current = sorted;
      } catch {
        /* ignore */
      } finally {
        inFlight = false;
      }
    };
    void tick();
    const id = window.setInterval(() => void tick(), 500);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [activeJobIds, ownerId]);

  // Reveal emails one-by-one (fast ChatGPT-style stream), not in big chunks
  useEffect(() => {
    if (!activeJobIds.length && knownEmailsRef.current.length === 0) return;

    const pump = () => {
      const known = knownEmailsRef.current;
      setLiveEmails((prev) => {
        if (prev.length >= known.length) return prev;
        // Append the next single address
        const next = known[prev.length];
        if (!next) return prev;
        // Avoid dup if sort order shifted
        if (prev.some((e) => e.email === next.email)) {
          // skip ahead to first not-yet-shown
          const shown = new Set(prev.map((e) => e.email));
          const missing = known.find((e) => !shown.has(e.email));
          if (!missing) return prev;
          return [...prev, missing];
        }
        return [...prev, next];
      });
    };

    // ~12–18 items/sec feel snappy like a stream
    revealTimerRef.current = window.setInterval(pump, 55);
    return () => {
      if (revealTimerRef.current) window.clearInterval(revealTimerRef.current);
    };
  }, [activeJobIds]);

  async function runProbe() {
    const trimmed = url.trim();
    if (!trimmed) {
      setError("Paste a journal homepage, archive, or issue URL.");
      return;
    }
    setProbing(true);
    setError("");
    setProbe(null);
    setSelected({});
    setNote("");
    setLiveEmails([]);
    setActiveJobIds([]);
    knownEmailsRef.current = [];
    try {
      const result = await probeJournal({ data: { url: trimmed } });
      setProbe(result);
      if (!result.crawlable) {
        setError(result.reason || "This journal does not look crawlable.");
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : "Probe failed";
      const clean =
        /<!DOCTYPE|<html|Bad Gateway|502/i.test(raw)
          ? "Server is restarting or timed out. Wait a few seconds and try Identify again."
          : raw.length > 280
            ? raw.slice(0, 280) + "…"
            : raw;
      setError(clean);
    } finally {
      setProbing(false);
    }
  }

  function toggle(id: string) {
    setSelected((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  function selectAllIssues() {
    if (!probe) return;
    const next: Record<string, boolean> = {};
    // Every issue across every archive + flat list
    for (const iss of probe.issues) next[iss.id] = true;
    for (const arch of probe.archives) {
      for (const iss of arch.issues) next[iss.id] = true;
    }
    setSelected(next);
  }

  function clearSelection() {
    setSelected({});
  }

  async function startExtract(bulkTarget = 0) {
    if (!probe) return;
    const pool = [
      ...probe.issues,
      ...probe.archives.flatMap((a) => a.issues),
    ];
    const seen = new Set<string>();
    let issues = pool.filter((iss) => {
      if (seen.has(iss.id)) return false;
      // Bulk mode: all issues newest→oldest. Manual: only checked ones.
      if (bulkTarget > 0) {
        seen.add(iss.id);
        return true;
      }
      if (!selected[iss.id]) return false;
      seen.add(iss.id);
      return true;
    });
    if (!issues.length) {
      setError(bulkTarget > 0 ? "No issues found to walk for bulk extract." : "Pick at least one issue / volume.");
      return;
    }
    setStarting(true);
    setError("");
    setNote("");
    try {
      const result = await startJournalExtraction({
        data: {
          journalTitle: probe.title || "Journal",
          journalUrl: probe.url,
          issues: issues.map((iss) => ({ title: iss.title, url: iss.url, year: iss.year })),
          extractMode: mode,
          ownerId: ownerId || undefined,
          targetEmails: bulkTarget > 0 ? bulkTarget : undefined,
        },
      });
      setNote(result.note);
      setLiveEmails([]);
      knownEmailsRef.current = [];
      const ids = result.jobs.map((j) => j.id);
      setActiveJobIds(ids);
      const primary = ids[0];
      if (primary) {
        setSessionJobId(primary);
        saveExtractSession(primary, {
          jobIds: ids,
          url: probe.url || url,
          probe,
          targetEmails: bulkTarget > 0 ? bulkTarget : targetEmails,
          mode,
          savedAt: new Date().toISOString(),
        });
        const path = `/extract/${encodeURIComponent(primary)}`;
        if (window.location.pathname !== path) {
          window.history.pushState({ view: "journal", jobId: primary }, "", path);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not queue extraction");
    } finally {
      setStarting(false);
    }
  }

  function downloadLiveCsv() {
    const full = mode === "full-details";
    const header = full ? "author_name,email" : "email";
    const all = (knownEmailsRef.current.length ? knownEmailsRef.current : liveEmails).filter((hit) =>
      isRealEmail(hit.email),
    );
    const lines = all.map((hit) =>
      (full ? [hit.name, hit.email] : [hit.email])
        .map((cell) => `"${String(cell).replaceAll('"', '""')}"`)
        .join(","),
    );
    const blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `journal-emails-${Date.now()}.csv`;
    a.click();
  }

  const pickedCount = Object.values(selected).filter(Boolean).length;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {showHistory ? <EmailHistoryPanel onClose={() => setShowHistory(false)} ownerId={ownerId} /> : null}
      <header className="flex items-center gap-3 border-b border-line px-4 py-3">
        <button type="button" onClick={onBack} className="rounded-full border border-line px-3 py-1.5 text-sm">
          Back
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-base font-semibold">Extract Email — Journal</h1>
          <p className="truncate text-xs text-muted">
            {sessionJobId
              ? `Session ${sessionJobId} · refresh-safe link`
              : "Paper PDFs only · archive × issue · matrix workers · no duplicates"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowHistory(true)}
            className="rounded-full border border-line px-3 py-1.5 text-sm font-medium"
          >
            Extraction history
          </button>
          <button type="button" onClick={onOpenLibrary} className="rounded-full border border-line px-3 py-1.5 text-sm">
            Library
          </button>
        </div>
      </header>

      {/* Two columns: left = controls, right = emails */}
      <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-line lg:grid-cols-2 lg:divide-x lg:divide-y-0">
        {/* LEFT — journal link, probe, archives/issues */}
        <div className="min-h-0 overflow-y-auto px-4 py-4">
          <div className="space-y-4">
            <div className="rounded-2xl border border-line bg-menu p-4">
              <label className="text-xs font-medium uppercase tracking-wide text-muted">Journal link</label>
              <div className="mt-2 flex flex-col gap-2">
                <input
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void runProbe();
                  }}
                  placeholder="https://ijetrm.com/ or issue URL"
                  className="h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm outline-none focus:border-indigo"
                />
                <button
                  type="button"
                  disabled={probing}
                  onClick={() => void runProbe()}
                  className="h-11 w-full rounded-xl bg-indigo text-sm font-medium text-white disabled:opacity-50"
                >
                  {probing ? "Identifying…" : "Identify journal"}
                </button>
              </div>
              {error ? <p className="mt-2 text-sm text-red-500">{error}</p> : null}
            </div>

            {probe ? (
              <>
                <div className="rounded-2xl border border-line bg-menu p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs uppercase tracking-wide text-muted">Identified</p>
                      <h2 className="mt-1 text-base font-semibold leading-snug">{probe.title || "Journal"}</h2>
                      <p className="mt-1 break-all text-[11px] text-muted">{probe.url}</p>
                    </div>
                    <div className="flex flex-col items-end gap-1">
                      <span
                        className={`rounded-full px-3 py-1 text-xs font-medium ${
                          probe.crawlable ? "bg-emerald-500/15 text-emerald-600" : "bg-amber-500/15 text-amber-700"
                        }`}
                      >
                        {probe.crawlable ? "Crawlable" : "Limited"}
                      </span>
                      <span className="rounded-full bg-surface-2 px-3 py-1 text-xs capitalize text-muted">{probe.platform}</span>
                    </div>
                  </div>
                  <p className="mt-3 text-sm leading-relaxed text-muted">{probe.reason}</p>
                </div>

                <div className="rounded-2xl border border-line bg-menu p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold">Archive × Issue</h3>
                    <div className="flex gap-2">
                      <button type="button" onClick={selectAllIssues} className="rounded-lg border border-line px-2.5 py-1 text-xs font-medium">
                        Select all issues
                      </button>
                      <button type="button" onClick={clearSelection} className="rounded-lg border border-line px-2.5 py-1 text-xs">
                        Clear
                      </button>
                    </div>
                  </div>

                  <div className="mt-3 space-y-3">
                    {(probe.archives.length ? probe.archives : [{ id: "all", title: "Issues", url: "", issues: probe.issues }]).map(
                      (arch) => (
                        <div key={arch.id} className="rounded-xl border border-line/70 p-3">
                          <p className="text-xs font-semibold uppercase tracking-wide text-muted">{arch.title}</p>
                          <div className="mt-2 max-h-56 space-y-1 overflow-y-auto">
                            {arch.issues.map((iss) => (
                              <label
                                key={iss.id}
                                className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-surface-2"
                              >
                                <input
                                  type="checkbox"
                                  checked={Boolean(selected[iss.id])}
                                  onChange={() => toggle(iss.id)}
                                  className="mt-1"
                                />
                                <span className="min-w-0">
                                  <span className="block text-sm font-medium">{iss.title}</span>
                                  <span className="block truncate text-[11px] text-muted">{iss.url}</span>
                                </span>
                              </label>
                            ))}
                            {!arch.issues.length ? <p className="text-xs text-muted">No issues in this archive.</p> : null}
                          </div>
                        </div>
                      ),
                    )}
                  </div>
                </div>

                <div className="rounded-2xl border border-line bg-menu p-4">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted">Mode</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setMode("emails-only")}
                      className={`rounded-full px-3 py-1.5 text-sm ${mode === "emails-only" ? "bg-indigo text-white" : "border border-line"}`}
                    >
                      Emails only
                    </button>
                    <button
                      type="button"
                      onClick={() => setMode("full-details")}
                      className={`rounded-full px-3 py-1.5 text-sm ${mode === "full-details" ? "bg-indigo text-white" : "border border-line"}`}
                    >
                      Full details
                    </button>
                  </div>
                  <p className="mt-3 text-xs leading-relaxed text-muted">
                    {mode === "full-details"
                      ? "Full details gives author name and email address only — no role or extra fields."
                      : "Emails only gives email addresses only."}{" "}
                    One bulk job walks archives newest → oldest until the target. Matrix workers open paper PDFs and pull author emails — not editorial-board addresses.
                  </p>

                  <div className="mt-4">
                    <p className="text-xs font-medium text-muted">BULK TARGET (newest → oldest until count)</p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {[1000, 5000, 10000, 25000, 50000].map((n) => (
                        <button
                          key={n}
                          type="button"
                          disabled={starting}
                          onClick={() => setTargetEmails(n)}
                          className={`rounded-full border px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${
                            targetEmails === n ? "border-indigo bg-indigo text-white" : "border-line bg-menu hover:bg-surface-2"
                          }`}
                        >
                          {n.toLocaleString()}
                        </button>
                      ))}
                      {targetEmails > 0 ? (
                        <button
                          type="button"
                          disabled={starting}
                          onClick={() => setTargetEmails(0)}
                          className="rounded-full border border-line px-3 py-1.5 text-xs text-muted"
                        >
                          Clear target
                        </button>
                      ) : null}
                    </div>
                    <p className="mt-1.5 text-[11px] text-muted">
                      Select a target, then press Start bulk extraction. Does not start until you confirm.
                    </p>
                    <button
                      type="button"
                      disabled={
                        starting ||
                        targetEmails <= 0 ||
                        !probe.crawlable ||
                        !(probe.issues.length || probe.archives.some((a) => a.issues.length))
                      }
                      onClick={() => void startExtract(targetEmails)}
                      className="mt-3 h-11 w-full rounded-xl bg-indigo text-sm font-medium text-white disabled:opacity-40"
                    >
                      {starting
                        ? "Queueing…"
                        : targetEmails > 0
                          ? `Start bulk extraction · ${targetEmails.toLocaleString()} emails`
                          : "Select a bulk target first"}
                    </button>
                  </div>

                  {note ? <p className="mt-3 text-sm text-emerald-600">{note}</p> : null}
                </div>
              </>
            ) : (
              <div className="rounded-2xl border border-dashed border-line p-6 text-center text-sm text-muted">
                Paste a journal URL (e.g. <span className="font-mono text-xs">https://ijetrm.com/</span>) and press{" "}
                <strong>Identify journal</strong>. Archives and monthly issues will list here.
              </div>
            )}
          </div>
        </div>

        {/* RIGHT — extracted emails live panel */}
        <div className="flex min-h-0 flex-col bg-bg/40">
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold">Emails</h2>
              <p className="text-xs text-muted">
                {liveEmails.length
                  ? `${liveEmails.length} unique from paper PDFs`
                  : activeJobIds.length
                    ? "Workers running — streaming addresses…"
                    : "Results show here after extraction starts"}
              </p>
            </div>
            {liveEmails.length ? (
              <button type="button" onClick={downloadLiveCsv} className="rounded-full border border-line px-3 py-1.5 text-xs">
                Download CSV
              </button>
            ) : null}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
            {liveEmails.length ? (
              <ul className="space-y-1.5">
                {liveEmails.map((hit, index) => (
                  <li
                    key={hit.email}
                    className="animate-in fade-in slide-in-from-bottom-1 rounded-xl border border-line bg-menu px-3 py-2 duration-200"
                  >
                    <div className="flex min-w-0 items-start gap-2">
                      <span className="mt-0.5 w-6 shrink-0 text-right font-mono text-[11px] text-muted">
                        {index + 1}
                      </span>
                      <div className="min-w-0">
                        {mode === "full-details" ? (
                          <p className="truncate text-sm font-medium">{hit.name || "Name unavailable"}</p>
                        ) : null}
                        <p className={`truncate font-mono ${mode === "full-details" ? "text-xs text-muted" : "text-sm font-medium"}`}>
                          {hit.email}
                        </p>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="grid h-full min-h-[200px] place-items-center text-center text-sm text-muted">
                <div>
                  <p className="text-base font-medium text-fg/70">No emails yet</p>
                  <p className="mt-1 max-w-xs text-xs">
                    Select Archive × Issue on the left, start extraction, and author emails from paper PDFs will stream in here.
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
