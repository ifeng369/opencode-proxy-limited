# opencode-proxy-limited

OpenCode V2 plugin that automatically routes models with `limited_regions: true`
(from https://opencode.ai/inference/go/v1/models) through a configurable proxy.

All OpenCode Go models share the same host (`opencode.ai`), so a normal
domain-level proxy rule cannot separate them. This plugin rewrites only the
requests for limited models, at the transport layer, and forwards them through
the proxy you configure. Other models stay direct. HTTP requests keep streaming
(SSE), and WebSocket models (such as the Muse models) are proxied frame by
frame.

## Install (remote GitHub)

```jsonc
{
  "plugins": ["github:ifeng369/opencode-proxy-limited"]
}
```

Or with options:

```jsonc
{
  "plugins": [
    {
      "package": "github:ifeng369/opencode-proxy-limited",
      "options": { "proxy": "http://127.0.0.1:7897" }
    }
  ]
}
```

After changing the plugin on GitHub, refresh the local copy:

```bash
opencode plugin update
```

Restart OpenCode after updating.

## Install (local, for development)

```jsonc
{
  "plugins": ["E:/开发测试/model-proxy"]
}
```

## Config file

Generated at `~/.config/opencode/model-proxy.json`
(`%APPDATA%/opencode/model-proxy.json` on Windows):

```json
{
  "proxy": "http://127.0.0.1:7897",
  "refreshIntervalHours": 12,
  "limitedModels": [
    "muse-spark-1.2-contributor",
    "muse-spark-1.3-contributor",
    "jev-1.14",
    "beam-contributor"
  ],
  "unlimitedModels": ["beam-contributor"],
  "updatedAt": "..."
}
```

Edit `proxy` to change the proxy address (default `http://127.0.0.1:7897`), and
`refreshIntervalHours` to change how often the model list is refreshed (default
`12`, unit: hours; set `0` to disable periodic refresh). Restart OpenCode after
editing. The same keys can be passed as plugin `options` in `opencode.json`, and
those take priority.

## How it works

1. On startup the plugin fetches the model list and extracts models whose
   `go.limited_regions === true`, plus models whose `go.monthly_usage` is `null`
   (no monthly cap). It refreshes every `refreshIntervalHours` (default 12
   hours) and falls back to the cached lists if the network request fails.
2. It registers a `model.transform` that appends plain-text tags to OpenCode Go
   model names in the picker: `[免费]` when every cost tier has zero input price,
   `[代理]` for `limited_regions` models, and `[无限]` for models without a
   monthly usage cap.
3. It registers a `session.http.request` hook. When the model id is in the
   limited list, the request is rewritten to a loopback relay on `127.0.0.1`.
4. The relay forwards the original URL, method, headers and body through Bun's
   `fetch(..., { proxy })` and streams the response back unchanged.
5. It also registers `experimental.ws.handshake`. Some OpenAI-style models
   (the Muse models, `muse-spark-*`, `muse-ember-*`, ...) are called over a
   WebSocket instead of HTTP, where HTTP hooks never fire. For limited models
   the handshake URL is rewritten to a second loopback relay, which connects
   upstream with `new WebSocket(url, { proxy })` and pipes frames both ways.
   Models using native HTTP and models using WebSocket are both proxied, and
   nothing changes for models that are not in the limited list.

Both relays only accept `https://opencode.ai` / `wss://opencode.ai` targets and
are bound to loopback, so they cannot be used as a general-purpose open proxy.

If the WebSocket relay cannot reach the upstream socket, OpenCode falls back to
HTTP for that request, which the `http.request` relay still covers.

## Notes

- Requires OpenCode 2.x with the `session.http.request` hook (2.4.2+) and the
  `experimental.ws.handshake` hook (2.5+).
- WebSocket proxying uses Bun's `new WebSocket(url, { proxy })` support, which
  tunnels through the proxy with HTTP `CONNECT`. The proxy must allow CONNECT to
  `opencode.ai:443` (HTTP/HTTPS proxies; SOCKS proxies are not supported for
  this path).
- If you previously set `providers.<id>.settings.transport` to `"http"` to work
  around the WebSocket path, you can remove that override; the plugin now
  proxies WebSocket traffic itself.
- If the models fetch fails, the cached `limitedModels` from the config file is
  used.
- Debug logs are written to `model-proxy.log` next to the config file.
