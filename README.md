# Agent Browser Bridge

![Agent Browser Bridge desktop showcase](docs/screenshot-desktop.png)

I use a private browser engine every day to split web work between my PC and a cloud node. Most pages need a plain HTTP read. Some have a better API. A smaller set needs Chrome or a session that lives on the PC. Agent Browser Bridge is the standalone open-source edition of that setup.

The core uses Node.js built-ins. The offline demo needs no browser, accounts, or network. Install Chrome for live rendering.

[Browser Bridge demo](https://browser.mohammed-km.in)

## Quickstart

Use Node.js 22.18 or newer.

```sh
git clone https://github.com/mohd-km/agent-browser-bridge.git
cd agent-browser-bridge
npm run demo
npm test
npm run setup
node src/cli.js route https://example.com/
```

The wizard writes a local `.env`. You can also copy `.env.example` and edit it. Run the CLI from your checkout so it finds `.env` and keeps state under `data/`.

## Execution ladder

Every request climbs the same four steps, in order, and stops at the first one that works. You supply each step as a small adapter.

1. Official API or CLI, when one exists.
2. A silent background browser on your cloud node.
3. If the cloud browser meets a CAPTCHA or anti-bot wall, a handoff to your PC on its home IP. The bridge reserves a PC slot first, syncs cookies to it, then launches, and always releases the slot.
4. A human, only at a true hard gate: CAPTCHA that the PC could not clear, SMS or hardware one-time codes, payment, or an irreversible delete.

```js
import { createExecutionLadder } from './src/index.js';

const ladder = createExecutionLadder({
  api: async task => yourApiClient(task),
  cloudBrowser: async task => yourCloudBrowser(task),
  reserveSlot: async task => yourPcSlots.reserve(task),
  syncCookies: async ({ url, domains, slot }) => yourCookieSync(url, domains, slot),
  pcBrowser: async (task, { slot }) => yourPcBrowser(task, slot),
  releaseSlot: async slot => yourPcSlots.release(slot)
});

const result = await ladder.run({ url: 'https://workshop.example/report', domains: ['workshop.example'] });
// result.stage is 'api', 'cloud-browser', 'pc-handoff' or 'human'. result.trail lists every step tried.
```

Tasks marked `irreversible: true`, or a gate of `two-factor` or `payment`, go straight to a human. Automation never tries to pass them.

## Isolated browser profiles

Keep personal and work browsing apart. Each profile gets its own user data directory and DevTools port, and each domain belongs to one profile. Vault credentials are resolved through your own adapter, so any password manager works.

```js
import { createProfileRouter } from './src/index.js';

const router = createProfileRouter({
  profiles: {
    personal: { domains: ['family.example'], userDataDir: 'data/profiles/personal', cdpPort: 9301 },
    work: { domains: ['workshop.example'], userDataDir: 'data/profiles/work', cdpPort: 9302, vaultItems: ['workshop'] }
  },
  defaultProfile: 'personal',
  vault: { resolve: async ({ profile, item, field, origin }) => yourVault.get(profile, item, field, origin) }
});

router.select({ url: 'https://app.workshop.example/' }); // the work profile
await router.inject(page, { url: 'https://workshop.example/login', reference: 'vault:workshop:password' });
```

The router refuses two profiles that share a directory, a port or a domain. A profile with `vaultItems` can only use those items.

## Configuration

Copy `.env.example` to `.env`. Every setting is optional, and the offline demo needs none.

| Setting | Purpose |
| --- | --- |
| `BRIDGE_NODE` | `cloud` or `pc`. Decides which browser this machine launches. |
| `BRIDGE_CLOUD_CDP`, `BRIDGE_PC_CDP` | Loopback DevTools endpoints for each node. |
| `BRIDGE_PC_ORIGINS` | Exact origins approved for the PC route. |
| `BRIDGE_QUEUE_DIRECTORY` | Private shared directory for PC pull mode. |
| `BRIDGE_SYNC_DOMAINS`, `BRIDGE_SYNC_KEY` | Domains and 32-byte base64 key for encrypted cookie records. |
| `BRIDGE_RELAY_PORT`, `BRIDGE_RELAY_DOMAINS`, `BRIDGE_PROTECTED_DOMAINS` | Optional loopback relay and the hosts that use it. |
| `BRIDGE_PROFILES_FILE`, `BRIDGE_DEFAULT_PROFILE`, `BRIDGE_PROFILES_ROOT` | Isolated profile definitions, default profile and folder root. |
| `BRIDGE_PORTAL_GUARD_FILE` | JSON blocklist for zero-token pre-flight checks. |
| `SUPERVISED_CDP`, `BROWSER_MCP_ORIGINS` | Supervised Chrome window and MCP adapter origins. |

Run `npm test` after any change. It covers the ladder, the profile router and every safeguard.

## How routing works

```mermaid
flowchart TD
    Work["Web request"] --> HTTP["1. HTTP text"]
    HTTP -->|Needs another reader| API["2. Structured API or connector"]
    API -->|Rendering or interaction required| Router["3. Browser node router"]
    Work -->|Explicit PC policy or live interaction| Router
    Router --> Cloud["Cloud Chrome, headless"]
    Router --> PC["PC Chrome, dedicated profile"]
    Cloud -->|Approved local requirement| PC
    Router -->|Approved PC read| Queue["Shared read-only queue"]
    Queue -->|PC polls or retries locally| PC
    Cloud --- Tabs["Background tabs and agent leases"]
    PC --- Tabs
    Cloud <-->|Encrypted cookie records| PC
```

A plain read stops when it has usable text or structured data. The HTTP reader detects common JavaScript shells. Use `--render` when you know you need the rendered page, or `--api` with a same-origin JSON endpoint. A generic network failure or missing page does not trigger a browser by itself.

An access denial, rate limit, challenge, or cross-origin navigation returns `action-required`. Use the bridge on sites and sessions you control or have permission to access. A human clears interactive CAPTCHA, two-factor and payment gates.

## Use Chrome on one or two nodes

In one terminal, start Chrome with its dedicated profile. The `cloud` role launches headless Chrome. Set `BRIDGE_NODE=pc` on your PC to launch a headed browser in its own profile. Pass a full executable path if Chrome is outside your `PATH`.

```sh
node src/cli.js browser --chrome /path/to/chrome
```

In another terminal:

```sh
node src/cli.js route https://example.com/ --render
node src/cli.js tabs
node src/cli.js doctor
node src/cli.js doctor --repair
```

The Chrome adapter opens a background target in a disposable browser context. Agent leases limit access to the owner, and cleanup closes only targets created by the bridge. Browser output is page text. For live interaction, supply a trusted browser adapter through the Node API.

To add a PC, set `BRIDGE_PC_CDP` on that PC to its local DevTools endpoint, such as `http://127.0.0.1:9222`. Set `BRIDGE_PC_ORIGINS` on both nodes to the exact origins approved for that route. The Chrome DevTools Protocol (CDP) grants control of the browser. Use pull mode to keep PC DevTools private with no inbound SSH or public port.

Use `--pc local-sign-in` for an app that uses a session on the PC. For your own service reachable through an approved network, use `--pc approved-local-network`. A trusted cloud adapter can also signal either requirement. With `BRIDGE_PC_PROFILE_SESSION=true`, approved local sign-in requests use the dedicated PC profile's cookies. Sign in directly in that dedicated profile if needed.

```sh
node src/cli.js route https://workshop.example/schedule --pc local-sign-in
node src/cli.js route --pending
node src/cli.js route --retry TICKET
```

### Let the PC pull approved reads

Set `BRIDGE_QUEUE_DIRECTORY` on both machines to their local path to the same private shared directory. Use a filesystem that supports hard links and atomic directory creation across both clients. Control who can write there. Set `BRIDGE_NODE=pc` on the worker, then run one of these commands there.

```sh
node src/cli.js pull --once
node src/cli.js pull --chrome /path/to/chrome
```

With a shared directory configured, the cloud always enqueues eligible PC work. The PC polls every five seconds and checks its own origin allowlist before rendering. Omit `--chrome` to use an already running local browser. With `--chrome`, an approved pending ticket starts the managed browser if needed. The worker reports ticket IDs and statuses locally. It keeps page content out of the shared directory.

The queue accepts read-only requests without query strings or fragments. The Chrome worker allows same-origin GET and HEAD requests for queued pages. Use paths free of credentials. A successful read removes its ticket. An offline PC leaves tickets pending. An access gate or other failed read parks the ticket for an explicit `route --retry TICKET` on the PC. If a worker crashes mid-read, first confirm it has stopped and then remove its empty `.claim` directory to release the ticket. Independent mirrored folders with eventual sync cannot coordinate concurrent claims.

Without a shared queue directory, the original single-node and explicitly configured loopback tunnel modes remain available.

The doctor checks CDP discovery, an optional Playwright TCP port, and lock files created by the bridge launcher. On Linux it also checks whether a tracked browser is a zombie. Repair removes stale bridge locks. Zombie processes need their parent to reap them, which the doctor reports as a recovery action. Integrators can supply a supervisor restart callback to repair and recheck CDP.

## Protect cloud routes and remember the PC

Put exact hostnames in `BRIDGE_PROTECTED_DOMAINS` and give the relay a loopback port with `BRIDGE_RELAY_PORT`. The bridge installs the same proxy rule when it starts managed cloud Chrome, even if the relay is offline. Protected reads use the relay on the first attempt. When it drops, those reads return `relay-offline` until it recovers. The `doctor` command reports the relay state.

Set `BRIDGE_PC_ORIGINS` for services you operate or have permission to access over your private network. A successful `--pc approved-local-network` read teaches the bridge to prefer the PC for that hostname for 30 days. A trusted Node adapter can also signal `pc-required` with reason `approved-local-network` for a service that is reachable only from the PC. The bridge checks the full origin on every use. The normal human handling for access denials, rate limits and challenges still applies.

## Share browser work between agents

Use `createBrowserBroker` from `src/browser-broker.js` with a trusted browser adapter. Each lease owns an isolated context and a single exact origin. Renew a lease while it is in use, release it at the end, and call `cleanup()` to close idle expired leases.

- `fillForm` sets text, selection and checkbox values. Use ordinary fields and keep submission in your own application flow.
- `extractStructured` reads named text fields from the page.
- `waitAndVerify` waits for selectors and optional matching text, then returns whether the checks passed.

The adapter provides `openIsolated(origin)`, `close(page)`, and `withOrigin(page, origin, operation)`. The last method supplies `fillField`, `readText`, and `waitForChecks` methods that enforce the origin on each access. Its implementation should limit writes to the declared field type and keep password fields and submit controls out of the macro interface. The broker runs in one process. Agents that need to coordinate share the same broker instance.

## Browser safeguards

### Local login codes and vault fills

`createOtpInbox` accepts login-code messages from sender addresses configured for an exact site origin. Use a trusted local mail or message adapter that authenticates senders and supplies the original receipt time. The inbox takes one explicit sign-in code per message, stores the sender, code and site hint in memory, and consumes each code once. Codes expire 15 minutes after receipt. The built-in financial filter checks the whole message, sender and site before extracting a code. Messages mentioning banks, cards, wires, wallets, payments or related terms are dropped even for approved senders. Approve only ordinary login senders and keep all financial and two-factor approvals with the owner.

`createVaultFill` resolves a reference such as `vault:workshop:password` through a local vault adapter at fill time. The adapter receives the expected HTTPS origin with the lookup and must check the actual page origin and password-field type in the same operation as the fill. The wrapper returns no password, redacts adapter errors, and blocks its snapshot API for a target after a fill attempt reaches the browser, even when only part of the fill succeeded. The Chrome reader also withholds text if it finds a filled password field. Use the same page handle and guard for all snapshots in the trusted integration.

```sh
node src/cli.js auth inbox https://workshop.example --adapter ./local-auth.mjs
node src/cli.js auth vault https://workshop.example vault:workshop:password --adapter ./local-auth.mjs
```

The optional adapter is an owner-installed, trusted JavaScript module with a default export. For `inbox`, implement `trustedSenders(origin)` returning a map keyed by site origin, and `messages(origin)` yielding objects with `sender`, `body` and `receivedAt` in Unix milliseconds. The one-shot command reports acceptance and never prints a code. A long-running local integration can use `ingest()` and `take()` directly. For `vault`, implement `resolve({ item, field, origin })` and `open(origin)`. The returned page implements `inspectGate()`, `fillPassword({ origin, password })`, `hasFilledPassword()` and `release()`. Pass structured gate flags from `inspectGate()`. Any adapter you install has the privileges of the CLI process. Keep provider records, raw secrets and adapter logs local.

### Portal guard blocklist and 2-strike circuit breaker

Before opening a connection or launching Chrome, `route` runs a zero-token pre-flight check through `createPortalGuard`. It checks the target host against a local JSON blocklist (`data/portal-guard.json` by default, or `BRIDGE_PORTAL_GUARD_FILE`) and against a rolling 24-hour strike history saved under `data/routing/portal-guard-state.json`.

```sh
node src/cli.js guard check https://gated.example/reports
```

If a host matches a blocklist entry, the bridge returns `action-required` with reason `portal-blocklist` and makes no HTTP or browser call. If an unblocked host returns HTTP 403, a login wall, an access denial, or a CAPTCHA twice within 24 hours, the two-strike circuit breaker trips automatically and pauses automated reads for that host for 24 hours (`reason: circuit-breaker`). Once the oldest strike in the window ages past 24 hours, normal routing resumes.

### Relay routing and cooldowns

Set `BRIDGE_RELAY_PORT` to the port of a local HTTP relay on `127.0.0.1` and `BRIDGE_RELAY_DOMAINS` to comma-separated exact hostnames where you are authorized to use that relay.

```sh
node src/cli.js pac data/relay.pac
```

Create `data/` first if it does not exist. The PAC generator routes only the listed hostnames through the relay. The CLI starts direct and switches a listed site only after an explicit location block on its first contact. The relay probe gives up after 600 ms. Relay reads use an isolated Chrome context and a loopback proxy scoped to the requested origin. Other origins and signed-in PC profiles stay out of that route.

A rate limit or bot check pauses the site for three hours. An account checkpoint starts a 12-hour pause and doubles on each repeat. Node callers can pass an opaque `accountId` to separate accounts on the same host. The CLI uses the default account and saves its host-local policy in `data/routing/`. If a process crashes and leaves a routing lock, confirm that it has stopped before clearing the corresponding lock directory. A failed or offline relay never changes a bot, rate, or account gate into a route switch.

### PC browser lifecycle and human handoff

The managed PC launcher asks Chrome to limit renderer processes to three and disk cache to 100 MB. Chrome may exceed the renderer target for site isolation. A browser with no active tabs closes after 10 idle minutes. A browser with an unchanged set of tabs and URLs closes after 30 minutes. To restore session cookies at the next managed launch, set a local 32-byte base64 `BRIDGE_PC_SESSION_KEY` and an explicit `BRIDGE_SYNC_DOMAINS` list. On managed shutdown the launcher seals allowlisted session cookies in the dedicated profile before closing Chrome. It restores them at the next start and removes the consumed snapshot. A crash or manual close of the Chrome window cannot take a pre-exit snapshot.

```sh
node src/cli.js route https://workshop.example/schedule --render --human-handoff
```

Run the handoff command in a terminal on the PC with its headed Chrome open. When a rendered page shows a CAPTCHA, two-factor prompt or payment gate, the bridge stops, brings its tab to the front and emits a short-lived, target-bound handoff event. The owner clears the gate in Chrome and presses Enter. The bridge checks the same tab again and resumes once it returns to the original site with the gate cleared. The event expires after two minutes. It contains the site origin and a single-use token, with no passwords, codes or tab URL parameters. Integrators can receive the event through Chrome's `onHandoff` callback and pair it with their own authenticated viewer. The bridge opens no remote viewer.

### Download staging

Use a dedicated staging directory and a trusted browser adapter that records completed downloads. Provide a JSON array with one record per file, for example `{"filename":"agenda.pdf","url":"https://workshop.example/files/agenda.pdf","kind":"download"}`.

```sh
node src/cli.js downloads data/incoming data/archive data/completed.json
```

Add `--watch` to re-read the manifest and stage ready files every five seconds. Write the manifest by atomic replacement while the watcher is running. The stager waits until the file has been unchanged for 60 seconds and its companion partial is gone. It leaves `.crdownload`, `.part` and `.tmp` files alone. It uses only download records and skips common screenshot and log names. An archived file looks like `2025-02/workshop.example-agenda.pdf`. The month uses the file's modification time in UTC. Name clashes get `-2`, `-3` and so on without overwriting an archived file.

### Text reads and verified flows

```sh
node src/cli.js route https://workshop.example/schedule --render --snapshot-mode none --text-limit 2000
node src/cli.js flow save https://workshop.example/schedule --selector main
node src/cli.js flow run https://workshop.example --text-limit 2000
```

Text mode returns text with an 8,000-character default budget and marks clipped reads with `truncated`. It avoids page images and DOM tree snapshots. The flow cache saves one read per exact origin after Chrome verifies that it can read nonempty text. It stores the URL, optional CSS selector and verification time under `data/flows/`. Later runs recheck the page with the saved selector. A gate or failed read does not replace a working flow.

## Exchange cookie records

Use the same key on each trusted node. The setup wizard accepts `BRIDGE_SYNC_KEY` from your environment or generates one locally when you enable sync. You can also set your own random 32-byte base64 key in each node's `.env`. Transfer it separately from your encrypted snapshots.

Set `BRIDGE_SYNC_DOMAINS` to an explicit list of domains you control. Exact names match host-only cookies. A domain cookie such as `.workshop.example` requires both `workshop.example` and `*.workshop.example`. Partitioned cookies are skipped.

Provide a JSON array from your own cookie exporter or application. Each record has a `cookie` with `domain`, `path`, `name`, and `value`, an `updatedAt` timestamp in Unix milliseconds, and a stable `node` ID. Cookie expiration `expires` is in Unix seconds. Set `deleted` to `true` for a deletion and omit its value. Use synchronised clocks and preserve timestamps when exchanging records.

```sh
node src/cli.js sync seal data/pc-records.json data/pc.sealed
node src/cli.js sync seal data/cloud-records.json data/cloud.sealed
node src/cli.js sync merge data/merged.sealed data/pc.sealed data/cloud.sealed
node src/cli.js sync open data/merged.sealed data/merged-records.json
```

Move the sealed files between nodes using a transport you trust. Either node can merge them and send the merged snapshot back. The newer record wins, with a deterministic tie breaker and priority for deletions at the same timestamp. Keep deletion records in exchanged snapshots so an older copy cannot resurrect a cookie. The library's `live()` method returns current cookie values for your importer.

The CLI exchanges records and leaves browser import and export under your control. It encrypts snapshots with AES-256-GCM and writes only event names and counts to sync logs. The `open` command creates a new plaintext file, so keep it in your local `data/` directory and protect it as you would your browser profile.

## Exchange SPA state and cookie removals

Add exact HTTPS origins to `BRIDGE_SYNC_STORAGE_ORIGINS` on each participating node when you want to exchange SPA localStorage. The setting is empty by default. Storage records use `{ storage: { origin, items: [{ name, value }] }, updatedAt, node }` inside the same encrypted envelope as cookie records. The latest record replaces all synchronized keys for the origin. An empty item list clears the synchronized snapshot. Keep the envelopes and any plaintext input or output under your control.

Cookie removals use a timestamped tombstone with `deleted: true` and a digest from `cookieValueDigest(value)`. Run `sync plan CURRENT_JSON ENVELOPE OUTPUT_JSON` to produce the cookie `set` and `remove` operations. The plan includes a removal only when the cookie scope and value digest match the observed local record. Your browser adapter must recheck the digest immediately before removing the cookie so a refresh that happens after planning is preserved.

## Related tools

| Tool | What it does |
| --- | --- |
| [Digital Brain](https://brain.mohammed-km.in) | Holds project context, rules, and the execution trail. |
| [Agent Engine](https://github.com/mohd-km/agent-engine) | Routes agent jobs across machines and model providers. |
| [Agent Intent Router](https://github.com/mohd-km/agent-intent-router) | Matches a request to the tools and playbooks it needs. |
| [Memory Hub](https://github.com/mohd-km/memory-hub) | Gives tasks, approvals, and agent activity a shared view. |
| [MCP Connector Hub](https://github.com/mohd-km/mcp-connector-hub) | Connects agents to tools and services. |
| [Research Desk](https://github.com/mohd-km/research-desk) | Organizes research and exports reports. |

## Supervised Chrome and checkpoints

Normal PC and cloud routing use their configured background CDP endpoints. To use a separate visible Chrome window, on the PC set `SUPERVISED_CDP=http://127.0.0.1:9223` to the loopback endpoint of a separate Chrome instance and run `agent-browser-bridge route --supervised --render https://example.org/` in a terminal. The bridge pauses on a human gate, activates the target and checks the page again after you confirm in the terminal. The browser never clears CAPTCHA, MFA or payment on the operator's behalf.

If an approved, read-only PC task queues while the PC is offline, its ticket may be processed by `agent-browser-bridge pull --once` on the PC. A CAPTCHA, MFA or payment checkpoint changes the ticket to `action-required` and stops background polling for that ticket. On the PC use `agent-browser-bridge route --retry <ticket> --supervised` to reopen the saved URL and resume the read under supervision. The checkpoint stores the URL and gate, with no tab contents or credentials.

## Connecting with sibling tools

- [MCP Connector Hub](https://github.com/mohd-km/mcp-connector-hub) can start the optional stdio adapter as a spoke. Use `"transport": "stdio", "command": "node", "args": ["src/cli.js", "mcp"], "cwd": "../agent-browser-bridge", "env": { "BROWSER_MCP_ORIGINS": "https://example.org" }, "tools": ["browser_read"]` for a connector named `browser` when the two repos are side by side. Call `hub_call({connector: "browser", tool: "browser_read", arguments: {url: "https://example.org/", render: true}})`. The MCP adapter permits reads for exact configured origins.
- [Agent Engine](https://github.com/mohd-km/agent-engine) can run `agent-browser-bridge route <url> --render` from an authorized tool wrapper. Parse the JSON result. Preserve the `queued` ticket for PC work, and a typed `action-required` gate for an operator checkpoint.
- Use [Memory Hub](https://github.com/mohd-km/memory-hub) to track a browser read with `hub-track start "Read project status"`, then `hub-track progress "$id" "PC read queued"` while it waits. Call `hub-track done "$id"` after a successful result. Keep the owner-only resume action separate from the task summary.

MIT licensed.
