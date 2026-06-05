// Regression tests for the proxy decision function.
// Bug: Render intermittently showed "Temporarily Offline" even when:
//   - Next.js was healthy
//   - cloudflared was connected
//   - watchdog was running
// Root cause: proxy gated on cache.status === "online". When the watchdog's
// HEAD check returned a transient failure (e.g. cloudflared dropping one
// probe, Next.js dev server not responding to HEAD), the watchdog wrote
// status="degraded" and the proxy refused to serve traffic.
//
// This test pins the new behavior: gate on URL + heartbeat freshness, not
// on the watchdog's per-probe status verdict.

const { shouldProxy } = require("./proxy-decide");

let passed = 0;
let failed = 0;

function assert(cond, label) {
  if (cond) {
    console.log(`  PASS  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL  ${label}`);
    failed++;
  }
}

function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

const NOW = new Date("2026-06-05T10:00:00Z").getTime();
const freshTs = new Date(NOW - 5_000).toISOString();        // 5s ago
const oldTs   = new Date(NOW - 10 * 60 * 1000).toISOString(); // 10 min ago
const URL = "https://doom-mas-trunk-merit.trycloudflare.com";

// --- The bug scenario from the user's report ---------------------------
console.log("[1] Bug scenario: Next.js + tunnel healthy, but watchdog HEAD probes are flaky");

const bugScenario = {
  activeUrl: URL,
  status: "degraded",  // watchdog wrote "degraded" because one HEAD failed
  lastSeen: freshTs,
};
const d1 = shouldProxy(bugScenario, NOW);
assert(d1.shouldProxy === true, "must proxy when status=degraded with fresh heartbeat (was the bug)");
assert(d1.reason === undefined, "no reason when shouldProxy=true");

// --- Normal "online" path still works ----------------------------------
console.log("[2] Normal 'online' path");
const online = { activeUrl: URL, status: "online", lastSeen: freshTs };
assert(shouldProxy(online, NOW).shouldProxy === true, "proxies when status=online");

// --- No URL — must show offline ---------------------------------------
console.log("[3] No URL");
const noUrl = { activeUrl: "", status: "online", lastSeen: freshTs };
const d3 = shouldProxy(noUrl, NOW);
assert(d3.shouldProxy === false, "does not proxy without URL");
assert(d3.reason === "no-url", `reason is "no-url" (got ${d3.reason})`);

// --- Stale heartbeat — must show offline (watchdog is dead) ----------
console.log("[4] Stale heartbeat (>5 min) means watchdog is dead");
const stale = { activeUrl: URL, status: "online", lastSeen: oldTs };
const d4 = shouldProxy(stale, NOW);
assert(d4.shouldProxy === false, "does not proxy with stale heartbeat");
assert(d4.reason === "stale-heartbeat", `reason is "stale-heartbeat" (got ${d4.reason})`);

// --- Boundary: exactly at the threshold -------------------------------
console.log("[5] Boundary: exactly 5 min stale");
const thresholdTs = new Date(NOW - 5 * 60 * 1000).toISOString();
const boundary = { activeUrl: URL, status: "online", lastSeen: thresholdTs };
const d5 = shouldProxy(boundary, NOW);
assert(d5.shouldProxy === true, "still proxies at exactly 5 min");

// --- No lastSeen (no heartbeat ever) — proxy if URL exists ------------
console.log("[6] No heartbeat at all but URL exists — proxy optimistically");
const noHeartbeat = { activeUrl: URL, status: "online", lastSeen: null };
const d6 = shouldProxy(noHeartbeat, NOW);
assert(d6.shouldProxy === true, "proxies with no heartbeat but valid URL");

// --- "offline" status with fresh heartbeat — STILL proxy ---------------
// This is the key behaviour: status reflects the watchdog's last probe
// verdict, not whether we should serve traffic. A fresh heartbeat with
// status=offline would be very strange, but if it happens (e.g. DB lag)
// we should still try to proxy rather than show offline.
console.log("[7] status=offline but fresh heartbeat — proxy anyway");
const offlineFresh = { activeUrl: URL, status: "offline", lastSeen: freshTs };
const d7 = shouldProxy(offlineFresh, NOW);
assert(d7.shouldProxy === true, "proxies even when status=offline if heartbeat is fresh");

// --- "degraded" status with stale heartbeat — show offline ------------
console.log("[8] status=degraded + stale heartbeat — show offline");
const degradedStale = { activeUrl: URL, status: "degraded", lastSeen: oldTs };
const d8 = shouldProxy(degradedStale, NOW);
assert(d8.shouldProxy === false, "does not proxy when degraded AND stale");
assert(d8.reason === "stale-heartbeat", `reason is "stale-heartbeat" (got ${d8.reason})`);

// --- Configurable threshold -------------------------------------------
console.log("[9] Configurable threshold");
const customThreshold = shouldProxy(stale, NOW, { staleThresholdMs: 60_000 });
assert(customThreshold.shouldProxy === false, "honors custom threshold");

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
