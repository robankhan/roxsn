// Pure decision function for the proxy. Extracted from index.js so it can
// be unit-tested without spinning up Express, the database, or http-proxy.

// Returns:
//   { shouldProxy: true }  when we have a URL and a fresh (or no) heartbeat
//   { shouldProxy: false, reason: "..." } when we should show OFFLINE_PAGE
//
// History: the previous implementation required cache.status === "online",
// which caused Render to show "Temporarily Offline" every time the watchdog's
// per-probe status flipped to "degraded" on a transient failure (cloudflared
// dropping one HEAD probe, Next.js taking >5s to respond to a dev-server
// HEAD, etc.). The fix is to gate on URL + heartbeat freshness, not on the
// watchdog's per-probe verdict.
function shouldProxy(cache, now = Date.now(), options = {}) {
  const staleThresholdMs = options.staleThresholdMs ?? 5 * 60 * 1000;
  if (!cache.activeUrl) {
    return { shouldProxy: false, reason: "no-url" };
  }
  if (cache.lastSeen) {
    const ageMs = now - new Date(cache.lastSeen).getTime();
    if (ageMs > staleThresholdMs) {
      return { shouldProxy: false, reason: "stale-heartbeat" };
    }
  }
  return { shouldProxy: true };
}

module.exports = { shouldProxy };
