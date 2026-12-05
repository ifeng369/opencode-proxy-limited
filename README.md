# opencode-model-proxy-limited

OpenCode V2 plugin that automatically routes models with `limited_regions: true`
(from https://opencode.ai/inference/go/v1/models) through a configurable proxy.

All OpenCode Go models share the same host (`opencode.ai`), so a normal
domain-level proxy rule cannot separate them. This plugin rewrites only the
requests for limited models, at the HTTP layer, and forwards them through the
proxy you configure. Other models stay direct, and streaming responses (SSE)
keep working.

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
   `go.limited_regions === true`. It refreshes every `refreshIntervalHours`
   (default 12 hours) and falls back to the cached list if the network request
   fails.
2. It registers a `session.http.request` hook. When the model id is in the
   limited list, the request is rewritten to a loopback relay on `127.0.0.1`.
3. The relay forwards the original URL, method, headers and body through Bun's
   `fetch(..., { proxy })` and streams the response back unchanged.

The relay only accepts `https://opencode.ai` targets and is bound to loopback,
so it cannot be used as a general-purpose open proxy.

## Notes

- Requires OpenCode 2.x with the `session.http.request` hook (2.4.2+).
- If the models fetch fails, the cached `limitedModels` from the config file is
  used.
- Debug logs are written to `model-proxy.log` next to the config file.
