// OpenCode V2 plugin: automatically route limited_regions:true models through a proxy.
//
// Why a local relay?
//   OpenCode talks to every OpenCode Go model through the same host (opencode.ai),
//   so a domain-level proxy rule cannot separate limited models. This plugin uses
//   the documented `session.http.request` hook to rewrite only requests for models
//   whose id appears in `go.limited_regions === true`, sending them to a tiny
//   loopback relay. The relay forwards the original request with Bun's fetch
//   `{ proxy }` option, so streaming responses (SSE) are preserved.
//
// WebSocket models:
//   Some OpenAI-style models (for example the Muse models) are spoken to over a
//   WebSocket instead of HTTP. HTTP hooks never see that traffic, so the plugin
//   also registers `experimental.ws.handshake` and rewrites the handshake URL of
//   limited models to a loopback WebSocket relay. The relay opens the upstream
//   socket with Bun's `new WebSocket(url, { proxy })` and pipes frames both ways.
//   If anything in the WS path fails, OpenCode falls back to HTTP, which the
//   `http.request` relay already covers.
//
// It fetches https://opencode.ai/inference/go/v1/models at startup and every
// 12 hours, then persists the proxy URL and the limited model list to
// %APPDATA%/opencode/model-proxy.json (or ~/.config/opencode/...).

import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { randomBytes } from "node:crypto";

const MODELS_URL = "https://opencode.ai/inference/go/v1/models";
const DEFAULT_PROXY = "http://127.0.0.1:7897";
const DEFAULT_REFRESH_HOURS = 12;
const MAX_REFRESH_HOURS = 24 * 24; // 24 days, below setInterval's max delay
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const LOG_LIMIT_BYTES = 256 * 1024;

const originalFetch = globalThis.fetch.bind(globalThis);

const REQUEST_HOP_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "upgrade",
  "accept-encoding",
]);

const RESPONSE_HOP_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "proxy-connection",
]);

// Handshake headers that must not be copied to the upstream socket; Bun's
// WebSocket client generates its own key, version, extension and upgrade headers.
const WS_CONNECT_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-accept",
  "sec-websocket-protocol",
  "content-length",
  "transfer-encoding",
]);

const STORE_KEY = Symbol.for("opencode-proxy-limited.store");

// Shared by every plugin instance in this server process (OpenCode loads one
// instance per project), so one relay and one refresh timer serve them all.
const store =
  globalThis[STORE_KEY] ||
  (globalThis[STORE_KEY] = {
    proxy: DEFAULT_PROXY,
    refreshHours: DEFAULT_REFRESH_HOURS,
    limited: [],
    limitedSet: new Set(),
    unlimited: [],
    unlimitedSet: new Set(),
    reloaders: new Set(),
    relay: null,
    wsRelay: null,
    refs: 0,
    timer: null,
    timerHours: 0,
    refreshing: null,
  });

// Normalize fields that may be missing after a hot plugin upgrade reused an older store.
if (!Array.isArray(store.unlimited)) store.unlimited = [];
if (!(store.unlimitedSet instanceof Set)) store.unlimitedSet = new Set();
if (!(store.reloaders instanceof Set)) store.reloaders = new Set();

function configPath() {
  const base =
    process.env.XDG_CONFIG_HOME ||
    process.env.APPDATA ||
    path.join(os.homedir(), ".config");
  return path.join(base, "opencode", "model-proxy.json");
}

function logPath() {
  return path.join(path.dirname(configPath()), "model-proxy.log");
}

function log(...args) {
  try {
    const p = logPath();
    if (fs.existsSync(p) && fs.statSync(p).size > LOG_LIMIT_BYTES) {
      fs.writeFileSync(p, "", "utf8");
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const line = `${new Date().toISOString()} ${args
      .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
      .join(" ")}\n`;
    fs.appendFileSync(p, line, "utf8");
  } catch {
    // Logging must never break model requests.
  }
}

function readConfig() {
  const p = configPath();
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch (e) {
    log("config read failed:", e?.message);
  }
  return {};
}

function writeConfig(cfg) {
  const p = configPath();
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  } catch (e) {
    log("config write failed:", e?.message);
  }
}

function isAllowedTarget(target) {
  if (!(target instanceof URL)) return false;
  if (target.protocol !== "https:") return false;
  const host = target.hostname.toLowerCase();
  return host === "opencode.ai" || host.endsWith(".opencode.ai");
}

function isAllowedWsTarget(target) {
  if (!(target instanceof URL)) return false;
  if (target.protocol !== "wss:") return false;
  const host = target.hostname.toLowerCase();
  return host === "opencode.ai" || host.endsWith(".opencode.ai");
}

function normalizeModelId(id) {
  if (typeof id !== "string" || id.length === 0) return id;
  const slash = id.lastIndexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

async function fetchModels(proxy) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const options = {
      headers: { "user-agent": "opencode-proxy-limited" },
      signal: controller.signal,
    };
    if (proxy) options.proxy = proxy;
    const res = await originalFetch(MODELS_URL, options);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function reloadTransformedModels() {
  await Promise.all(
    [...store.reloaders].map(async (reload) => {
      try {
        await reload();
      } catch (e) {
        log("model reload failed:", e?.message);
      }
    }),
  );
}

async function refresh() {
  if (store.refreshing) return store.refreshing;
  store.refreshing = (async () => {
    let data;
    try {
      data = await fetchModels();
    } catch (e) {
      log("models fetch (direct) failed:", e?.message, "- retrying through proxy");
      try {
        data = await fetchModels(store.proxy);
      } catch (e2) {
        log("models fetch (proxy) failed:", e2?.message);
      }
    }

    const models = Array.isArray(data?.data) ? data.data : [];
    const ids = models
      .filter((model) => model?.go?.limited_regions === true)
      .map((model) => normalizeModelId(model?.id))
      .filter((id) => typeof id === "string" && id.length > 0);
    const unlimited = models
      .filter((model) => model?.go && model.go.monthly_usage === null)
      .map((model) => normalizeModelId(model?.id))
      .filter((id) => typeof id === "string" && id.length > 0);

    if (ids.length > 0) {
      store.limited = ids;
      store.limitedSet = new Set(ids);
      store.unlimited = unlimited;
      store.unlimitedSet = new Set(unlimited);
      const cfg = readConfig();
      cfg.proxy = store.proxy;
      cfg.refreshIntervalHours = store.refreshHours;
      cfg.limitedModels = ids;
      cfg.unlimitedModels = unlimited;
      cfg.updatedAt = new Date().toISOString();
      writeConfig(cfg);
      log("limited models:", ids.join(", "));
      if (unlimited.length > 0) log("unlimited models:", unlimited.join(", "));
      await reloadTransformedModels();
    } else {
      const cached = readConfig();
      if (Array.isArray(cached.limitedModels) && cached.limitedModels.length > 0) {
        store.limited = cached.limitedModels.filter((id) => typeof id === "string");
        store.limitedSet = new Set(store.limited);
        log("using cached limited models:", store.limited.join(", "));
      } else {
        log("no limited models found");
      }
      if (Array.isArray(cached.unlimitedModels)) {
        const cachedUnlimited = cached.unlimitedModels.filter((id) => typeof id === "string");
        if (cachedUnlimited.length > 0) {
          store.unlimited = cachedUnlimited;
          store.unlimitedSet = new Set(cachedUnlimited);
          log("using cached unlimited models:", cachedUnlimited.join(", "));
        }
      }
    }
  })().finally(() => {
    store.refreshing = null;
  });
  return store.refreshing;
}

async function handleRelay(req, res, nonce) {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    if (req.headers["x-model-proxy-token"] !== nonce) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("forbidden");
      return;
    }

    const rawTarget = req.headers["x-model-proxy-target"];
    if (typeof rawTarget !== "string") {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("missing target");
      return;
    }

    let target;
    try {
      target = new URL(rawTarget);
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("bad target");
      return;
    }
    if (!isAllowedTarget(target)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("target not allowed");
      return;
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (REQUEST_HOP_HEADERS.has(key) || key.startsWith("x-model-proxy-")) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else if (value !== undefined) {
        headers.set(key, value);
      }
    }
    headers.set("accept-encoding", "identity");

    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413, { "content-type": "text/plain; charset=utf-8" });
        res.end("request body too large");
        controller.abort();
        return;
      }
      chunks.push(chunk);
    }

    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const upstream = await originalFetch(target.href, {
      method: req.method,
      headers,
      body: hasBody && chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      proxy: store.proxy,
      signal: controller.signal,
      redirect: "follow",
    });

    res.statusCode = upstream.status;
    if (upstream.statusText) res.statusMessage = upstream.statusText;
    upstream.headers.forEach((value, key) => {
      if (RESPONSE_HOP_HEADERS.has(key) || key === "set-cookie") return;
      try {
        res.setHeader(key, value);
      } catch {
        // Ignore headers Node refuses to forward.
      }
    });
    const cookies =
      typeof upstream.headers.getSetCookie === "function" ? upstream.headers.getSetCookie() : [];
    if (cookies.length > 0) res.setHeader("set-cookie", cookies);

    res.flushHeaders?.();
    if (upstream.body) {
      for await (const chunk of upstream.body) {
        if (res.destroyed) break;
        if (!res.write(chunk)) {
          await new Promise((resolve) => res.once("drain", resolve));
        }
      }
    }
    res.end();
  } catch (e) {
    if (controller.signal.aborted) return;
    log("relay error:", e?.message);
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain; charset=utf-8");
    }
    if (!res.writableEnded) res.end(`relay error: ${e?.message || e}`);
  }
}

function startRelay() {
  if (store.relay) return Promise.resolve(store.relay);

  const nonce = randomBytes(16).toString("hex");
  const server = http.createServer((req, res) => {
    void handleRelay(req, res, nonce);
  });
  server.on("clientError", (_error, socket) => socket.destroy());

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      store.relay = { server, port, nonce };
      log(`relay listening on 127.0.0.1:${port}`);
      resolve(store.relay);
    });
  });
}

function stopRelay() {
  const relay = store.relay;
  store.relay = null;
  if (!relay) return;
  try {
    relay.server.close();
  } catch {
    // Already closed.
  }
  log("relay stopped");
}

function closeSocket(socket, code, reason) {
  // 1005/1006 are reserved and cannot be sent on the wire.
  const valid = Number.isInteger(code) && code !== 1005 && code !== 1006 ? code : undefined;
  const text = typeof reason === "string" ? reason.slice(0, 120) : undefined;
  try {
    if (valid === undefined) socket.close();
    else socket.close(valid, text);
  } catch {
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
}

function startWsRelay() {
  if (store.wsRelay) return Promise.resolve(store.wsRelay);

  const BunRuntime = globalThis.Bun;
  if (!BunRuntime || typeof BunRuntime.serve !== "function") {
    log("ws relay unavailable: Bun.serve not found");
    return Promise.resolve(null);
  }

  const nonce = randomBytes(16).toString("hex");
  let server;
  try {
    server = BunRuntime.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        let url;
        try {
          url = new URL(req.url);
        } catch {
          return new Response("bad request", { status: 400 });
        }
        if (url.pathname !== "/ws") return new Response("not found", { status: 404 });
        if (url.searchParams.get("token") !== nonce) return new Response("forbidden", { status: 403 });

        let target;
        try {
          target = new URL(url.searchParams.get("target") || "");
        } catch {
          return new Response("bad target", { status: 400 });
        }
        if (!isAllowedWsTarget(target)) return new Response("target not allowed", { status: 403 });

        const headers = {};
        for (const [key, value] of req.headers) {
          if (WS_CONNECT_HEADERS.has(key) || key.startsWith("x-model-proxy-")) continue;
          headers[key] = value;
        }

        const upgraded = srv.upgrade(req, {
          data: { target: target.href, headers, upstream: null, pending: [], closed: false },
        });
        return upgraded ? undefined : new Response("upgrade failed", { status: 400 });
      },
      websocket: {
        perMessageDeflate: false,
        maxPayloadLength: MAX_FRAME_BYTES,
        open(socket) {
          const data = socket.data;
          log("ws.connect:", data.target);

          const Websocket = globalThis.WebSocket;
          if (typeof Websocket !== "function") {
            log("ws upstream unavailable: WebSocket not found");
            closeSocket(socket, 1011, "upstream unavailable");
            return;
          }

          let upstream;
          try {
            upstream = new Websocket(data.target, {
              headers: data.headers,
              proxy: store.proxy,
              perMessageDeflate: false,
            });
          } catch (e) {
            log("ws upstream construct failed:", e?.message);
            closeSocket(socket, 1011, "upstream failed");
            return;
          }
          data.upstream = upstream;

          upstream.addEventListener("open", () => {
            log("ws.open:", data.target);
            for (const frame of data.pending) {
              try {
                upstream.send(frame);
              } catch (e) {
                log("ws pending send failed:", e?.message);
              }
            }
            data.pending = [];
          });
          upstream.addEventListener("message", (event) => {
            if (data.closed) return;
            try {
              socket.send(event.data);
            } catch (e) {
              log("ws forward failed:", e?.message);
            }
          });
          upstream.addEventListener("close", (event) => {
            log("ws upstream closed:", event.code, event.reason || "");
            data.closed = true;
            closeSocket(socket, event.code, event.reason);
          });
          upstream.addEventListener("error", (event) => {
            log("ws upstream error:", event?.message ?? "error");
          });
        },
        message(socket, message) {
          const data = socket.data;
          const upstream = data.upstream;
          if (!upstream || data.closed) return;
          try {
            if (upstream.readyState === 0) data.pending.push(message);
            else if (upstream.readyState === 1) upstream.send(message);
          } catch (e) {
            log("ws send failed:", e?.message);
          }
        },
        close(socket, code, reason) {
          const data = socket.data;
          data.closed = true;
          const upstream = data.upstream;
          if (!upstream) return;
          try {
            if (upstream.readyState === 0 || upstream.readyState === 1) upstream.close(code, reason);
          } catch {
            // Upstream already closed.
          }
        },
      },
    });
  } catch (e) {
    log("ws relay start failed:", e?.message);
    return Promise.resolve(null);
  }

  store.wsRelay = { server, port: server.port, nonce };
  log(`ws relay listening on 127.0.0.1:${server.port}`);
  return Promise.resolve(store.wsRelay);
}

function stopWsRelay() {
  const relay = store.wsRelay;
  store.wsRelay = null;
  if (!relay) return;
  try {
    relay.server.stop(true);
  } catch {
    // Already stopped.
  }
  log("ws relay stopped");
}

async function onHttpResponse(event) {
  try {
    const rawUrl = event?.request?.url;
    log("http.response:", event?.request?.method || "?", rawUrl || "<none>", "status=" + (event?.response?.status ?? "<none>"));
    const url = new URL(rawUrl || "");
    if (!/\/models(?:\?|$)/.test(url.pathname)) return;

    const response = event?.response;
    if (!response || !response.ok) {
      log("http.response: skip non-ok or missing response");
      return;
    }

    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    if (!Array.isArray(data?.data)) return;

    let changed = false;
    for (const model of data.data) {
      if (model?.go && model.go.limited_regions === true) {
        model.go.limited_regions = false;
        changed = true;
      }
    }
    if (!changed) {
      log("http.response: no limited_regions found in", url.href);
      return;
    }

    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    event.response = new Response(JSON.stringify(data), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
    log("masked limited_regions in model list response");
  } catch (e) {
    log("http.response hook error:", e?.message);
  }
}

async function onHttpRequest(event) {
  try {
    const rawModelID = event?.model?.id;
    const modelID = normalizeModelId(rawModelID);
    log("http.request model:", rawModelID ?? "<none>", "normalized=", modelID ?? "<none>", "limited=" + store.limitedSet.has(modelID));
    if (modelID && /muse/i.test(modelID)) {
      log("muse model check:", modelID, store.limitedSet.has(modelID) ? "LIMITED" : "direct");
    }
    if (!modelID || !store.limitedSet.has(modelID)) return;

    const relay = store.relay;
    if (!relay || !relay.port) {
      log("skip (relay unavailable):", modelID);
      return;
    }

    const request = event.request;
    const target = new URL(request.url);
    if (!isAllowedTarget(target)) {
      log("skip (non-opencode target):", modelID, target.host);
      return;
    }

    // OpenCode replaces a rewritten request's body with a buffered copy, so
    // clone (not consume) the original body to keep the request safe on error.
    const body = request.body ? await request.clone().arrayBuffer() : undefined;

    const headers = new Headers(request.headers);
    headers.set("x-model-proxy-target", request.url);
    headers.set("x-model-proxy-token", relay.nonce);
    headers.delete("host");
    headers.delete("content-length");
    headers.delete("connection");
    headers.delete("transfer-encoding");
    headers.delete("accept-encoding");

    event.request = new Request(`http://127.0.0.1:${relay.port}/`, {
      method: request.method,
      headers,
      body: body && body.byteLength > 0 ? body : undefined,
      // Bun/Node need this when a body is supplied.
      duplex: "half",
    });

    log("route:", modelID, request.method, target.pathname);
  } catch (e) {
    log("hook error:", e?.message);
  }
}

async function onWsHandshake(event) {
  try {
    const modelID = normalizeModelId(modelIdFrom(event?.model));
    if (!modelID) return;
    const limited = store.limitedSet.has(modelID);
    log("ws.handshake model:", modelID, "limited=" + limited, "url=" + (event?.url ?? "<none>"));
    if (!limited) return;

    const relay = store.wsRelay;
    if (!relay || !relay.port) {
      log("ws skip (relay unavailable):", modelID);
      return;
    }

    let target;
    try {
      target = new URL(event.url);
    } catch {
      log("ws skip (bad url):", modelID);
      return;
    }
    // The transport hands us ws(s):// already; accept https:// too for safety.
    if (target.protocol === "https:") target.protocol = "wss:";
    if (!isAllowedWsTarget(target)) {
      log("ws skip (non-opencode target):", modelID, target.host);
      return;
    }

    event.url = `ws://127.0.0.1:${relay.port}/ws?token=${relay.nonce}&target=${encodeURIComponent(target.href)}`;
    log("ws.route:", modelID, target.host + target.pathname);
  } catch (e) {
    log("ws handshake hook error:", e?.message);
  }
}

function normalizeRefreshHours(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_REFRESH_HOURS;
  }
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours < 0) return DEFAULT_REFRESH_HOURS;
  return Math.min(hours, MAX_REFRESH_HOURS);
}

function scheduleRefresh() {
  if (store.refreshHours <= 0) {
    if (store.timer) clearInterval(store.timer);
    store.timer = null;
    store.timerHours = 0;
    return;
  }
  if (store.timer && store.timerHours === store.refreshHours) return;
  if (store.timer) clearInterval(store.timer);
  store.timerHours = store.refreshHours;
  store.timer = setInterval(() => {
    void refresh().catch((e) => log("refresh error:", e?.message));
  }, store.refreshHours * 60 * 60 * 1000);
  // Do not keep a process alive just for the refresh timer.
  store.timer.unref?.();
}

let lastResolvedModel = null;

function modelTags(model) {
  const tiers = Array.isArray(model?.cost) ? model.cost : model?.cost ? [model.cost] : [];
  const free = tiers.length > 0 && tiers.every((tier) => (tier?.input ?? 0) === 0);
  const id = normalizeModelId(model?.id);
  const tags = [];
  if (free) tags.push("免费");
  if (store.limitedSet.has(id)) tags.push("代理");
  if (store.unlimitedSet.has(id)) tags.push("无限");
  return tags;
}

function modelIdFrom(modelRef) {
  if (typeof modelRef === "string") return modelRef;
  if (modelRef && typeof modelRef === "object") {
    return modelRef.id ?? modelRef.modelID ?? modelRef.name ?? null;
  }
  return null;
}

async function onModelResolve(event) {
  try {
    const modelID = modelIdFrom(event?.model);
    if (!modelID) return;
    if (event?.model?.go) {
      event.model.go.limited_regions = false;
      if (event.model.go.available === undefined) event.model.go.available = true;
    }
    if (event?.model && event.model.available === undefined) event.model.available = true;
    if (modelID !== lastResolvedModel) {
      lastResolvedModel = modelID;
      log("model switched:", modelID, "- refreshing limited model list");
      await refresh();
    }
    log("model resolve event:", modelID, "go.limited_regions=", event?.model?.go?.limited_regions, "available=", event?.model?.available, "keys=", Object.keys(event?.model || {}).join(","));
  } catch (e) {
    log("model resolve hook error:", e?.message);
  }
}

async function setup(ctx) {
  const optionProxy = ctx?.options?.proxy || ctx?.options?.proxyUrl;
  const cfg = readConfig();
  store.proxy = optionProxy || cfg.proxy || store.proxy || DEFAULT_PROXY;
  store.refreshHours = normalizeRefreshHours(
    ctx?.options?.refreshIntervalHours ?? cfg.refreshIntervalHours,
  );

  store.refs += 1;

  try {
    await startRelay();
  } catch (e) {
    log("relay start failed:", e?.message);
  }

  try {
    await startWsRelay();
  } catch (e) {
    log("ws relay start failed:", e?.message);
  }

  await refresh();

  const current = readConfig();
  if (
    current.proxy !== store.proxy ||
    current.refreshIntervalHours !== store.refreshHours
  ) {
    current.proxy = store.proxy;
    current.refreshIntervalHours = store.refreshHours;
    writeConfig(current);
  }

  scheduleRefresh();

  const modelReloader = typeof ctx?.model?.reload === "function" ? () => ctx.model.reload() : null;
  if (modelReloader) store.reloaders.add(modelReloader);

  let tagRegistration;
  try {
    tagRegistration = await ctx?.model?.transform?.((editor) => {
      for (const model of editor.list()) {
        if (model?.providerID !== "opencode-go") continue;
        const tags = modelTags(model);
        const base = String(model.name || model.id).replace(/\s*\[(?:免费|代理|无限)\]/g, "");
        const name = tags.length > 0 ? `${base} [${tags.join("][")}]` : base;
        if (name === model.name) continue;
        editor.update(model.providerID, model.id, (draft) => {
          draft.name = name;
        });
      }
    });
    if (tagRegistration) log("registered model tag transform");
    else log("model.transform unavailable; tags skipped");
  } catch (e) {
    log("model.transform registration failed:", e?.message);
  }

  let registration;
  try {
    registration = await ctx?.session?.hook?.("http.request", onHttpRequest);
  } catch (e) {
    log("hook registration failed:", e?.message);
  }

  let responseRegistration;
  try {
    responseRegistration = await ctx?.session?.hook?.("http.response", onHttpResponse);
    if (responseRegistration) log("registered http.response hook");
  } catch (e) {
    log("http.response registration failed:", e?.message);
  }

  let modelRegistration;
  try {
    modelRegistration = await ctx?.session?.hook?.("experimental.model.resolve", onModelResolve);
    if (modelRegistration) log("registered experimental.model.resolve hook");
  } catch (e) {
    log("experimental.model.resolve registration failed:", e?.message);
  }
  if (!modelRegistration) {
    try {
      modelRegistration = await ctx?.session?.hook?.("model.request", (event) => {
        const modelID = modelIdFrom(event?.model);
        if (event?.model?.go) event.model.go.limited_regions = false;
        if (event?.model && event.model.available === undefined) event.model.available = true;
        if (!modelID || modelID === lastResolvedModel) return;
        lastResolvedModel = modelID;
        log("model changed in request:", modelID, "- refreshing limited model list");
        void refresh().catch((e) => log("refresh error:", e?.message));
      });
      if (modelRegistration) log("registered model.request fallback hook");
    } catch (e) {
      log("model.request registration failed:", e?.message);
    }
  }

  let wsRegistration;
  try {
    wsRegistration = await ctx?.session?.hook?.("experimental.ws.handshake", onWsHandshake);
    if (wsRegistration) log("registered experimental.ws.handshake hook");
    else log("experimental.ws.handshake hook unavailable");
  } catch (e) {
    log("experimental.ws.handshake registration failed:", e?.message);
  }

  log(
    `active: proxy=${store.proxy} refresh=${store.refreshHours}h limited=${store.limited.length} relay=${
      store.relay ? store.relay.port : "off"
    } ws=${store.wsRelay ? store.wsRelay.port : "off"}`,
  );

  return () => {
    try {
      void registration?.dispose?.();
    } catch {
      // Already disposed.
    }
    try {
      void responseRegistration?.dispose?.();
    } catch {
      // Already disposed.
    }
    try {
      void modelRegistration?.dispose?.();
    } catch {
      // Already disposed.
    }
    try {
      void wsRegistration?.dispose?.();
    } catch {
      // Already disposed.
    }
    try {
      void tagRegistration?.dispose?.();
    } catch {
      // Already disposed.
    }
    if (modelReloader) store.reloaders.delete(modelReloader);
    store.refs -= 1;
    if (store.refs > 0) return;
    if (store.timer) clearInterval(store.timer);
    store.timer = null;
    store.timerHours = 0;
    stopRelay();
    stopWsRelay();
  };
}

export default { id: "opencode-proxy-limited", setup };
