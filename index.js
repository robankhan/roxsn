// ROXSN Render Proxy — Reverse Proxy Gateway
const express = require("express");
const { createProxyMiddleware } = require("http-proxy-middleware");
const { Client } = require("pg");
const { shouldProxy } = require("./proxy-decide");

const CONFIG = {
  port: parseInt(process.env.PORT || "8080", 10),
  databaseUrl: process.env.ROXSN_DATABASE_URL || "",
  pollIntervalMs: 15_000,
  staleHeartbeatMinutes: 2,
};

const cache = { activeUrl: "", status: "offline", lastSeen: null };

function log(level, msg, data) {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level.toUpperCase()}] [PROXY] ${msg}`;
  if (data) console[level](line, data);
  else console[level](line);
}

let db = null;
async function connectDatabase() {
  if (!CONFIG.databaseUrl) { log("warn", "ROXSN_DATABASE_URL not set"); return; }
  try {
    db = new Client({ connectionString: CONFIG.databaseUrl });
    await db.connect();
    log("info", "Connected to Neon");
  } catch (err) { log("error", "Neon connect failed", err.message); }
}

async function pollTunnelStatus() {
  if (!db) return;
  try {
    const r = await db.query(
      "SELECT active_url, status, last_seen FROM tunnel_status WHERE id = 1"
    );
    if (r.rows.length > 0) {
      const row = r.rows[0];
      let effectiveStatus = row.status;
      if (row.last_seen) {
        const ageMs = Date.now() - new Date(row.last_seen).getTime();
        if (ageMs > CONFIG.staleHeartbeatMinutes * 60 * 1000) {
          effectiveStatus = "offline";
          log("warn", "Heartbeat stale, marking offline");
        }
      }
      if (row.active_url !== cache.activeUrl) {
        log("info", "Tunnel URL: " + (cache.activeUrl || "none") + " -> " + (row.active_url || "none"));
      }
      cache.activeUrl = row.active_url || "";
      cache.status = effectiveStatus;
      cache.lastSeen = row.last_seen;
    }
  } catch (err) { log("error", "Poll failed", err.message); }
}

const app = express();

app.get("/health", (req, res) => {
  res.json({ ok: true, tunnelUrl: cache.activeUrl, status: cache.status, uptime: process.uptime() });
});

const OFFLINE_PAGE = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>ROXSN — Offline</title><style>body{background:#000;color:#fff;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:2rem}.logo{font-size:3rem;font-weight:900;background:linear-gradient(135deg,#FFD700,#FF6B00,#7C3AED);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;margin-bottom:1.5rem}h1{font-size:1.5rem;margin-bottom:0.75rem}p{color:rgba(255,255,255,0.6)}.dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#ef4444;animation:pulse 2s infinite}@keyframes pulse{0%,100%{opacity:1}50%{opacity:0.3}}</style></head><body><div class="logo">ROXSN</div><h1>Server Temporarily Offline</h1><p>The system will recover automatically.</p><p style="margin-top:2rem"><span class="dot"></span> Offline — auto-recovery active</p></body></html>';

let currentProxy = null;

// Decides whether the proxy should serve traffic given the current cache.
// Pure function — no side effects, easy to unit-test. Returns:
//   { shouldProxy: true }  when we have a URL and a fresh (or no) heartbeat
//   { shouldProxy: false, reason: "..." } when we should show OFFLINE_PAGE
//
// History: this previously required status === "online", which caused
// Render to show "Temporarily Offline" every time the watchdog's HEAD
// check returned a transient failure (e.g. cloudflared dropping one probe).
// The fix is to gate on URL + heartbeat freshness, not on the watchdog's
// per-probe status verdict.
const { shouldProxy } = require("./proxy-decide");

function createProxy() {
  const decision = shouldProxy(cache);
  if (!decision.shouldProxy) {
    log("warn", `Proxy inactive (${decision.reason})`);
    return null;
  }
  return createProxyMiddleware({
    target: cache.activeUrl,
    changeOrigin: true,
    proxyTimeout: 10000,
    timeout: 10000,
    on: {
      proxyReq: (proxyReq, req) => {
        proxyReq.setHeader("X-Forwarded-For", req.ip || req.connection.remoteAddress);
        proxyReq.setHeader("X-Forwarded-Proto", req.protocol || "https");
        proxyReq.setHeader("X-Forwarded-Host", req.headers.host || "app.roxsn.com");
      },
      error: (err, req, res) => {
        log("error", "Proxy error", err.message);
        if (!res.headersSent) res.status(502).send(OFFLINE_PAGE);
      },
    },
    ws: true,
  });
}

function updateProxy() {
  const np = createProxy();
  if (np) { currentProxy = np; log("info", "Proxy active -> " + cache.activeUrl); }
  else { currentProxy = null; log("warn", "Proxy inactive"); }
}

app.use((req, res, next) => {
  if (req.path === "/health") return next();
  if (currentProxy) return currentProxy(req, res, next);
  if (cache.activeUrl) { updateProxy(); if (currentProxy) return currentProxy(req, res, next); }
  const accept = req.headers.accept || "";
  if (accept.includes("text/html")) res.status(503).send(OFFLINE_PAGE);
  else res.status(503).json({ error: "Offline", status: "offline" });
});

const server = app.listen(CONFIG.port, () => {
  log("info", "ROXSN Proxy on port " + CONFIG.port);
});

server.on("upgrade", (req, socket, head) => {
  if (currentProxy && currentProxy.upgrade) currentProxy.upgrade(req, socket, head);
  else socket.destroy();
});

async function startPolling() {
  await connectDatabase();
  await pollTunnelStatus();
  updateProxy();
  setInterval(async () => { await pollTunnelStatus(); updateProxy(); }, CONFIG.pollIntervalMs);
}
startPolling().catch((err) => { log("error", "Fatal", err.message); process.exit(1); });

process.on("SIGINT", () => { log("info", "Shutdown"); server.close(); process.exit(0); });
process.on("SIGTERM", () => { log("info", "Shutdown"); server.close(); process.exit(0); });
