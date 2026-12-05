# Agent Browser Bridge

![Agent Browser Bridge desktop showcase](docs/screenshot-desktop.png)

I use a private browser engine every day to split web work between my PC and a cloud node. Most pages need a plain HTTP read. Some have a better API. A smaller set needs Chrome or a session that lives on the PC. Agent Browser Bridge is the standalone open-source edition of that setup.

The core uses Node.js built-ins. The offline demo needs no browser, accounts, or network. Install Chrome for live rendering.

[Browser Bridge demo](https://browser.mohammed-km.in)

## Try it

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
    PC -->|Offline and queueable| Queue["Local read-only queue"]
    Queue -->|Explicit retry| PC
    Cloud --- Tabs["Background tabs and agent leases"]
    PC --- Tabs
    Cloud <-->|Encrypted cookie records| PC
```

A plain read stops when it has usable text or structured data. The HTTP reader detects common JavaScript shells. Use `--render` when you know you need the rendered page, or `--api` with a same-origin JSON endpoint. A generic network failure or missing page does not trigger a browser by itself.

An access denial, rate limit, challenge, or cross-origin navigation returns `action-required`. Use the bridge on sites and sessions you control or have permission to access. Keep CAPTCHA handling and personal-account scraping outside this workflow.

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

To add a PC, configure `BRIDGE_PC_CDP` with the loopback address of the PC browser or the local end of a secure tunnel. Set `BRIDGE_PC_ORIGINS` to the exact origins approved for that route. The Chrome DevTools Protocol (CDP) grants control of the browser. Keep it on loopback and use an authenticated tunnel between nodes.

Use `--pc local-sign-in` for an app that uses a session on the PC. For your own service reachable through an approved network, use `--pc approved-local-network`. A trusted cloud adapter can also signal either requirement. With `BRIDGE_PC_PROFILE_SESSION=true`, approved local sign-in requests use the dedicated PC profile's cookies. Sign in directly in that dedicated profile if needed.

```sh
node src/cli.js route https://workshop.example/schedule --pc local-sign-in
node src/cli.js route --pending
node src/cli.js route --retry TICKET
```

If the PC is offline, eligible reads get a local ticket. They can be retried after reconnecting and stay queued until a read succeeds. URLs with query strings or fragments and requests for live interaction are excluded from the queue. Use paths free of secrets.

The doctor checks CDP discovery, an optional Playwright TCP port, and lock files created by the bridge launcher. On Linux it also checks whether a tracked browser is a zombie. Repair removes stale bridge locks. Zombie processes need their parent to reap them, which the doctor reports as a recovery action. Integrators can supply a supervisor restart callback to repair and recheck CDP.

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

## Related tools

| Tool | What it does |
| --- | --- |
| [Digital Brain](https://brain.mohammed-km.in) | Holds project context, rules, and the execution trail. |
| [Agent Engine](https://github.com/mohd-km/agent-engine) | Routes agent jobs across machines and model providers. |
| [Agent Intent Router](https://github.com/mohd-km/agent-intent-router) | Matches a request to the tools and playbooks it needs. |
| [Memory Hub](https://github.com/mohd-km/memory-hub) | Gives tasks, approvals, and agent activity a shared view. |
| [MCP Connector Hub](https://github.com/mohd-km/mcp-connector-hub) | Connects agents to tools and services. |
| [Research Desk](https://github.com/mohd-km/research-desk) | Organizes research and exports reports. |

MIT licensed.
