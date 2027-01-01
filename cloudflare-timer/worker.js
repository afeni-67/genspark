// Genspark timer Worker.
// Cloudflare Pages has no timers, so this Worker's Cron Trigger runs once a
// minute and calls the site's tick endpoint every second for ~58 seconds.
// Each call drives Mega Scout sending (bounded per call) and the 20s processor
// controller / 3-hour email-matrix rotation inside the site.

const SITE = "https://genspark-ai.pages.dev";
const RUN_MS = 58_000;
const GAP_MS = 1_000;

async function tickFor(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      await fetch(`${SITE}/api/scout-tick`, {
        signal: AbortSignal.timeout(25_000),
        headers: { "user-agent": "genspark-timer-worker" },
      });
    } catch {
      /* next tick retries */
    }
    if (Date.now() + GAP_MS >= end) break;
    await new Promise((r) => setTimeout(r, GAP_MS));
  }
}

export default {
  async scheduled(controller, env, ctx) {
    await tickFor(RUN_MS);
  },
  async fetch(request) {
    // Manual test hook: /?ms=5000 runs the tick loop for that long.
    const url = new URL(request.url);
    const ms = Math.min(Number(url.searchParams.get("ms")) || 5_000, 58_000);
    await tickFor(ms);
    return new Response(JSON.stringify({ ok: true, worker: "genspark-timer", ms }), {
      headers: { "content-type": "application/json" },
    });
  },
};
