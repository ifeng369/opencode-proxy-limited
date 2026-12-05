# opencode-model-proxy-limited

OpenCode V2 plugin that automatically routes models with `limited_regions: true`
(from https://opencode.ai/inference/go/v1/models) through a configurable proxy.

## Install (local)

Add to `opencode.json` / `opencode.jsonc`:

```json
{
  "plugins": [
    "E:/开发测试/model-proxy"
  ]
}
```

Or copy the directory to `~/.config/opencode/plugins/model-proxy/`.

## Config file

Generated at `~/.config/opencode/model-proxy.json` (or `%APPDATA%/opencode/model-proxy.json` on Windows):

```json
{
  "proxy": "http://127.0.0.1:7897",
  "limitedModels": ["muse-spark-1.2-contributor", "muse-spark-1.3-contributor", "jev-1.14", "beam-contributor"],
  "updatedAt": "..."
}
```

Edit `proxy` to change the proxy address (default `http://127.0.0.1:7897`), then restart OpenCode.

You can also pass it via opencode config:

```json
{
  "plugins": [
    { "package": "E:/开发测试/model-proxy", "options": { "proxy": "http://127.0.0.1:7897" } }
  ]
}
```

## How it works

- On startup, fetches the models list and extracts `go.limited_regions === true` ids.
- Refreshes every hour and rewrites the config file.
- Overrides `fetch` so requests to `opencode.ai` whose body references a limited model
  are sent with Bun's `proxy` option set to the configured proxy.

## Notes

- OpenCode runs on Bun, so `fetch(..., { proxy })` is supported.
- If the models fetch fails, cached `limitedModels` from the config file is used.
- Non-limited model requests are untouched.
