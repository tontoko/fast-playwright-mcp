# Architecture

## Tool registry and visibility

Every configured tool is registered in one immutable `ToolRegistry`. A registration contains the tool, its capability group, aliases, search keywords, and optional upstream attribution. Registry construction rejects duplicate names, overlong descriptions, and malformed upstream source metadata.

`ToolVisibility` belongs to one `BrowserServerBackend` instance. It determines which registered tools are returned from `tools/list`:

- `adaptive` exposes seven bootstrap tools plus tools enabled during the session;
- `minimal` exposes only discovery and the read/action gateways;
- `full` exposes every capability-filtered tool.

Visibility does not control callability. The MCP call handler resolves known tool names against the complete registry so integrations with cached names remain compatible.

## Discovery and gateways

`browser_tools` searches the local registry and changes session visibility. Search is deterministic and has no external dependency.

`browser_query` accepts read-only targets. `browser_execute` accepts action and destructive targets. Both validate arguments with the target tool's Zod schema and return the target response without an additional wrapper. Gateways and batch execution cannot recursively target themselves or one another.

## Context budgets

MCP schemas are compacted once and cached by schema identity. Nested annotation prose is removed while validation constraints and literal values remain unchanged. `benchmark/tool-catalog.ts` measures the serialized profile response and CI enforces the adaptive tool-count, byte, ratio, and description-length limits.

## Browser lifecycle

With `--connect-tool`, `browser_connect` switches between the configured default, persistent, isolated, CDP, and extension connection methods. The `cdp` method can attach either to an endpoint configured before server start (`--cdp-endpoint`) or to a runtime target supplied in the call (`cdpPort` for loopback or `cdpEndpoint` for an arbitrary CDP URL), so attaching does not require an MCP restart. While a browser is open, the first connection change per session is rejected with an instruction to confirm before repeating the call; switching before the browser is open does not require confirmation. Repeating an identical connection selection is a no-op. Standard, remote, CDP, and extension-relay modes implement the same backend contract. Hidden tool lookup uses the complete registry in every mode.

### Fixed CDP port for test automation

Persistent and isolated Chromium launches (`chrome`, `msedge`, and `chromium`) accept an optional fixed `cdpPort` (1024-65535), while the `cdp` connection method accepts a runtime `cdpPort` or `cdpEndpoint` for attaching. This is particularly useful for test automation:

- External Playwright sessions, CDP clients, and debugging tools can attach to the exact browser instance launched by the MCP server through a predictable `http://127.0.0.1:<cdpPort>` endpoint.
- Test harnesses can allocate a known port before starting a run, so scripts and CI jobs do not need to discover a random port from a profile directory or browser log.
- A stable endpoint makes it practical to combine MCP-driven browser setup with independent CDP-based inspection, tracing, network interception, or assertions from the test framework.
- The same runtime flexibility applies in the other direction: `browser_connect` can attach to an arbitrary running Chromium browser with `{ "name": "cdp", "cdpPort": 9222 }` or `{ "name": "cdp", "cdpEndpoint": "http://127.0.0.1:9222" }` even when the server was started without `--cdp-endpoint`.
- Switching back to `persistent` or `isolated` without `cdpPort` disposes the previous context, closes the browser, and releases the port, so a test run can explicitly choose between debuggable and non-debuggable browser launches.
- Fixed ports are intentionally used instead of `0`: Chrome's `--remote-debugging-port=0` chooses an ephemeral port whose value is only available after launch through `DevToolsActivePort`, which is unsuitable for preconfigured test automation clients.

`cdpPort` with `persistent` or `isolated` is only supported for local Chromium-based launches, must be in the fixed range, and still follows the normal profile-lock rules when the same `userDataDir` is used. `cdpPort` and `cdpEndpoint` for `cdp` are mutually exclusive.

## Output and response boundaries

Repository-managed files are reserved through `OutputManager` and finalized after writing. Cleanup is serialized, ignores symbolic links, protects the active target, and removes the oldest completed files first when a configured size limit is exceeded.

Configured secrets are redacted at the response serialization boundary. Text from direct calls and gateway calls passes through the same redactor; image bytes are not modified.

## Upstream relationship

The repository is maintained independently from Microsoft Playwright MCP. `upstream.json` records the last reviewed upstream point. The audit workflow produces a read-only artifact; it does not modify code, issues, or pull requests.

Behavior is ported selectively with a regression or conformance test and adapted to this repository's response model, selector behavior, extension support, and Ultracite/Biome rules. Upstream formatter, linter, release automation, and unrelated generated files are not merged wholesale.

## MCP Apps

The dashboard is opt-in through the `apps` capability. The server advertises the resource only when both list and read handlers are installed. Its HTML, JavaScript, and CSS are bundled into one generated resource with an exact-hash Content Security Policy.

The dashboard does not load remote code or poll continuously. It can request only screenshot preview, tab listing, and explicit tab selection. Page-controlled strings are rendered through DOM nodes and `textContent`.

```mermaid
flowchart TD
  Client[MCP client] --> Server[MCP server]
  Server --> Registry[Immutable full tool registry]
  Server --> Visibility[Session-local visibility]
  Visibility --> Listed[Visible tools/list]
  Registry --> Calls[Direct and gateway call resolution]
  Calls --> Context[Browser context]
  Context --> Browser[Playwright browser]
  Context --> Output[Output manager]
  Context --> Redactor[Secret redactor]
  Server --> Apps[Optional offline MCP Apps resource]
```
