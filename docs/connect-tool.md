# Connect Tool

`--connect-tool` exposes the `browser_connect` tool so an agent can choose or change the browser connection at runtime instead of fixing it at MCP startup. This is useful when an agent should switch between a logged-in persistent profile, a clean isolated session, an already running Chromium browser over CDP, or the browser extension without restarting the MCP server.

## Configuration

Add `--connect-tool` to the MCP server arguments:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": [
        "@tontoko/fast-playwright-mcp@latest",
        "--connect-tool"
      ]
    }
  }
}
```

`--connect-tool` is optional and can be combined with the existing static connection methods. The static connection configuration is evaluated once at startup in this order; the first matching method wins:

| Priority | Static connection method | Configured via |
|---:|---|---|
| 1 | Extension mode | CLI `--extension` |
| 2 | Remote Playwright browser | `browser.remoteEndpoint` in JSON config (`--config`) |
| 3 | CDP attach | `browser.cdpEndpoint` in JSON config (`--config`), CLI `--cdp-endpoint`, or `PLAYWRIGHT_MCP_CDP_ENDPOINT` |
| 4 | Isolated | `browser.isolated` in JSON config (`--config`) or CLI `--isolated` |
| 5 | Persistent profile (default) | none of the above |

`--config` is not a separate connection method; it is only the JSON file that can provide fields such as `browser.remoteEndpoint`, `browser.cdpEndpoint`, or `browser.isolated`.

With `--connect-tool`, the statically selected connection from priorities 1–5 remains the initial connection (**configured default**), and `browser_connect` adds the dynamic connection methods below, including the runtime CDP options and the requirement to close the current browser before switching. The static precedence follows the Playwright MCP browser-factory order (`extension` → `remoteEndpoint` → `cdpEndpoint` → `isolated` → `persistent`).

When `--extension` is combined with `--connect-tool`, the server starts in extension mode and `browser_connect` is available to switch to another connection method. Without `--connect-tool`, `--extension` continues to run the dedicated extension-only mode.

## Dynamic connection methods

- **`persistent`** — Launch a browser using the persistent profile (or the configured `userDataDir`). Optionally add a fixed `cdpPort` to launch with `--remote-debugging-port=<port>` for external Playwright/CDP clients or debugging tools.
- **`isolated`** — Launch a fresh temporary profile for a clean test session. Optionally add `cdpPort` for a fixed debugging endpoint.
- **`cdp`** — Attach to an already running Chromium-based browser over CDP:
  - preconfigured before startup with `--cdp-endpoint <url>`, `browser.cdpEndpoint` in the JSON config, or `PLAYWRIGHT_MCP_CDP_ENDPOINT`; or
  - supplied at runtime with `cdpPort` (connects to `http://127.0.0.1:<port>`) or `cdpEndpoint` (arbitrary CDP URL).
- **`extension`** — Connect through the Playwright MCP Browser Extension (see [extension/README.md](../extension/README.md)).

`browser_connect` accepts either `name` or the alias `method`, plus optional `cdpPort`/`cdpEndpoint`:

```json
browser_connect { "name": "persistent", "cdpPort": 9222 }
```

Launch a persistent browser with a fixed CDP port so an external Playwright session or test harness can attach to `http://127.0.0.1:9222`.

```json
browser_connect { "name": "isolated", "cdpPort": 9333 }
```

Start a clean isolated session with a fixed debugging port.

```json
browser_connect { "name": "cdp", "cdpPort": 9222 }
```

Attach at runtime to a Chromium browser already listening on `127.0.0.1:9222` — no `--cdp-endpoint` and no MCP restart required.

```json
browser_connect { "name": "cdp", "cdpEndpoint": "http://127.0.0.1:9222" }
```

Attach to an arbitrary CDP endpoint at runtime.

```json
browser_connect { "name": "persistent" }
browser_connect { "name": "isolated" }
```

Switch back to a normal launch; if a browser is open, close it with `browser_close` first. Omitting `cdpPort` closes the previous browser and releases the debugging port.

### Example: isolated browser with fixed CDP port 9222

`playwright.json`:

```json
{
  "browser": {
    "browserName": "chromium",
    "isolated": true,
    "launchOptions": {
      "channel": "chrome",
      "headless": false
    }
  }
}
```

MCP server configuration:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": [
        "@tontoko/fast-playwright-mcp@latest",
        "--connect-tool",
        "--config",
        "/absolute/path/to/playwright.json"
      ]
    }
  }
}
```

Select the isolated browser with CDP port 9222 before opening the browser:

```json
browser_connect { "name": "isolated", "cdpPort": 9222 }
```

The browser then uses a fresh isolated profile and exposes CDP on `http://127.0.0.1:9222` for external Playwright/CDP clients.

## Test automation with fixed CDP ports

Persistent and isolated Chromium launches accept a fixed `cdpPort` (1024–65535). This is useful for test automation:

- External Playwright sessions, CDP clients, and debugging tools can attach to the exact browser instance launched by the MCP server through a predictable `http://127.0.0.1:<cdpPort>` endpoint.
- Test harnesses can allocate a known port before starting a run, so scripts and CI jobs do not need to discover a random port from a profile directory or browser log.
- A stable endpoint makes it practical to combine MCP-driven browser setup with independent CDP-based inspection, tracing, network interception, or assertions from a test framework.
- Switching back to `persistent` or `isolated` without `cdpPort` disposes the previous context, closes the browser, and releases the port, so a test run can explicitly choose between debuggable and non-debuggable browser launches.
- Fixed ports are intentionally used instead of `0`: Chrome's `--remote-debugging-port=0` chooses an ephemeral port whose value is only available after launch through `DevToolsActivePort`, which is unsuitable for preconfigured test automation clients.

`cdpPort` with `persistent` or `isolated` is only supported for local Chromium-based launches (`chrome`, `msedge`, `chromium`), must be in the fixed range, and still follows the normal profile-lock rules when the same `userDataDir` is used. `cdpPort` and `cdpEndpoint` are mutually exclusive.

## Rules and behavior

- `cdpPort` must be a fixed integer between `1024` and `65535`; `0`/random ports are intentionally rejected.
- `cdpPort` and `cdpEndpoint` are mutually exclusive.
- `cdpPort` with `persistent` or `isolated` is only supported for Chromium-based browsers (`chrome`, `msedge`, `chromium`). `cdpEndpoint` is only valid with the `cdp` method.
- `name: "cdp"` without `cdpPort`, `cdpEndpoint`, or a configured startup `cdpEndpoint` returns a clear error. A configured endpoint that is not running produces an `isError` response on the next browser tool call (the server stays alive); retry after the browser endpoint starts.
- Connection selection is lazy: `browser_connect` selects the target, while the actual CDP/launch connection is established on the next browser tool call.
- Repeating an identical connection selection is a no-op and does not close the current browser or discard tabs.
- **Switching requires a closed browser:** while a browser/tab is open, every connection change is rejected with an explanation that switching closes the current browser and discards open tabs. Ask the user for confirmation, call `browser_close` first, then repeat `browser_connect`. Switching before a browser is open does not require `browser_close`.
- `--cdp-endpoint` and config-based CDP settings are still supported; runtime `cdpPort`/`cdpEndpoint` simply lets an agent choose or change the attach target without restarting the MCP server.
- If `127.0.0.1` is not suitable for a launched browser, add `--remote-debugging-address=<address>` to `browser.launchOptions.args` in the JSON config. This is a config-time setting only; `browser_connect` does not accept a bind address. `cdpPort` still attaches to `127.0.0.1`; use `cdpEndpoint` for another address. Binding CDP to non-loopback interfaces exposes the browser without authentication and should only be done deliberately in trusted networks.
- When attaching to an existing browser via `cdp`, the browser keeps its own profile, cookies, permissions, and extensions; MCP launch options such as `contextOptions.geolocation` are not applied to that already-running context.
