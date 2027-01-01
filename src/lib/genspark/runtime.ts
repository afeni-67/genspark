/** Runtime checks shared by the Workspace store and Mega Scout. */

/** True inside Cloudflare Workers / Pages Functions (no long-lived process). */
export function isCloudflareRuntime(): boolean {
  try {
    const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent || "";
    if (/Cloudflare-Workers/i.test(ua)) return true;
    if (process.env.CF_PAGES === "1") return true;
  } catch {
    /* ignore */
  }
  return false;
}
