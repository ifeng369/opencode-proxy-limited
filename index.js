// OpenCode V2 plugin: automatically route limited_regions:true models through a proxy.
// - Fetches https://opencode.ai/inference/go/v1/models at startup (and periodically).
// - Extracts models where go.limited_regions === true.
// - Persists a config file with the proxy URL (default http://127.0.0.1:7897) and the list.
// - Overrides fetch so requests to opencode.ai whose body references a limited model
//   are sent through the configured proxy (Bun fetch `proxy` option).

import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const MODELS_URL = "https://opencode.ai/inference/go/v1/models";
const DEFAULT_PROXY = "http://127.0.0.1:7897";
const REFRESH_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

const originalFetch = globalThis.fetch;

function configPath() {
  const base =
    process.env.XDG_CONFIG_HOME ||
    process.env.APPDATA ||
    path.join(os.homedir(), ".config");
  return path.join(base, "opencode", "model-proxy.json");
}

function readConfig() {
  const p = configPath();
  try {
    if (fs.existsSync(p)) {
      const raw = fs.readFileSync(p, "utf8");
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    }
  } catch (e) {
    console.warn("[model-proxy] failed to read config:", e?.message);
  }
  return {};
}

function writeConfig(cfg) {
  const p = configPath();
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  } catch (e) {
    console.warn("[model-proxy] failed to write config:", e?.message);
  }
}

async function fetchLimitedModels() {
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 15000);
    const res = await originalFetch(MODELS_URL, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: controller.signal,
    });
    clearTimeout(t);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const ids = (data?.data || [])
      .filter((m) => m?.go?.limited_regions === true)
      .map((m) => m.id)
      .filter(Boolean);
    return ids;
  } catch (e) {
    console.warn("[model-proxy] fetch limited models failed:", e?.message);
    return null;
  }
}

// Mutable shared state read by the fetch wrapper at call time.
const state = {
  proxy: DEFAULT_PROXY,
  limited: [],
};

function isLimitedBody(text) {
  if (!text) return false;
  return state.limited.some((id) => text.includes(id));
}

function toUrl(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === "string") return input.url;
  return null;
}

// Override global fetch to route limited-model requests through the proxy.
globalThis.fetch = async (input, init) => {
  try {
    const url = toUrl(input);
    if (url && url.includes("opencode.ai")) {
      let bodyText = null;
      let newInit = init;

      if (input instanceof Request) {
        try {
          const clone = input.clone();
          bodyText = await clone.text();
        } catch (_) {
          bodyText = null;
        }
      }

      if (init && init.body != null) {
        if (typeof init.body === "string") {
          bodyText = init.body;
        } else {
          try {
            bodyText = await new Response(init.body).text();
            // normalize stream body to text so it can be reused after inspection
            init.body = bodyText;
            newInit = init;
          } catch (_) {
            bodyText = null;
          }
        }
      }

      if (isLimitedBody(bodyText)) {
        const proxiedInit = { ...(newInit || {}), proxy: state.proxy };
        // Reconstruct input as URL string if it was a Request with consumed body
        if (input instanceof Request) {
          return originalFetch(input.url, {
            method: input.method,
            headers: input.headers,
            body: bodyText != null ? bodyText : undefined,
            ...proxiedInit,
          });
        }
        return originalFetch(input, proxiedInit);
      }
    }
  } catch (e) {
    console.warn("[model-proxy] fetch wrapper error:", e?.message);
  }
  return originalFetch(input, init);
};

async function setup(ctx) {
  // Options from opencode.json: { "proxy": "..." } etc.
  const optProxy = ctx?.options?.proxy || ctx?.options?.proxyUrl;
  const cfg = readConfig();
  if (optProxy) cfg.proxy = optProxy;
  if (!cfg.proxy) cfg.proxy = DEFAULT_PROXY;
  state.proxy = cfg.proxy;

  // Fetch + refresh limited list
  const refresh = async () => {
    const ids = await fetchLimitedModels();
    if (Array.isArray(ids)) {
      state.limited = ids;
      const current = readConfig();
      current.proxy = current.proxy || state.proxy;
      current.limitedModels = ids;
      current.updatedAt = new Date().toISOString();
      writeConfig(current);
      state.proxy = current.proxy || state.proxy;
      console.log("[model-proxy] limited models:", ids.join(", ") || "(none)");
    } else {
      // fall back to cached
      const current = readConfig();
      if (Array.isArray(current.limitedModels)) {
        state.limited = current.limitedModels;
        if (current.proxy) state.proxy = current.proxy;
        console.log("[model-proxy] using cached limited models:", state.limited.join(", ") || "(none)");
      }
    }
  };

  await refresh();

  // periodic refresh
  const timer = setInterval(() => {
    refresh().catch((e) => console.warn("[model-proxy] refresh error:", e?.message));
  }, REFRESH_INTERVAL_MS);

  // Optional: http.request hook for observability
  try {
    if (ctx?.session?.hook) {
      await ctx.session.hook("http.request", (event) => {
        try {
          // best-effort detection; no transport change here (fetch wrapper handles proxy)
          const r = event?.request;
          if (r && r.url && r.url.includes("opencode.ai")) {
            // clone body lazily not possible sync; skip
          }
        } catch (_) {}
      });
    }
  } catch (_) {}

  console.log(`[model-proxy] active: proxy=${state.proxy} limited=${state.limited.length}`);

  return () => clearInterval(timer);
}

export default { id: "model-proxy-limited", setup };
