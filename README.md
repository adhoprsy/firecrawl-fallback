# firecrawl-fallback

A small, dependency-free reverse proxy for Firecrawl-compatible clients. It tries
a configurable local Firecrawl service first and uses the official API only when
local extraction fails and the target site is allowed by policy.

```text
client -> http://127.0.0.1:8787 -> local Firecrawl
                              \-> official API (policy permitting)
```

## Routing

| Local result | Behavior |
|---|---|
| 2xx, 3xx, or another 4xx | Pass through unchanged with `X-Firecrawl-Route: local` |
| 5xx or `success: false` | Retry once against the official API when policy allows it |
| Unreachable or timed out | Same as a 5xx response |
| Official API also fails | Return 502 with both failure reasons |

Request bodies are buffered so they can be replayed once. Responses are streamed
after buffering stops at the inspection limit.

## Configuration

| Variable | Default |
|---|---|
| `PORT` | `8787` |
| `FIRECRAWL_LOCAL_URL` | `http://127.0.0.1:3002` |
| `FIRECRAWL_CLOUD_URL` | `https://api.firecrawl.dev` |
| `FIRECRAWL_API_KEY` | Empty |
| `LOCAL_TIMEOUT_MS` | `60000` |
| `CLOUD_TIMEOUT_MS` | `60000` |

The listener binds only to `127.0.0.1`. Set the upstream URLs for your deployment;
do not commit private network addresses or credentials.

## Run and test

```bash
node proxy.mjs
curl -s http://127.0.0.1:8787/healthz
node --test test.mjs
```

The shipped policy denies all paid API calls. Manage the allowlist with:

```bash
node policy.mjs list
node policy.mjs allow example.com
node policy.mjs deny example.com
node policy.mjs default deny
```

## LaunchAgent

Copy `launchagent.plist.example` to a local filename, replace the display-name and
path placeholders, and set environment values for your machine. Keep the resulting
plist private and load it with `launchctl`.

Never commit a populated plist, `.env` file, logs, or a real API key.
