# Gemini Bridge

**English** | [简体中文](README.zh-CN.md)

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

Connect Gemini Web and the official Gemini Desktop client to your **Linux, macOS, or Windows** machine so Gemini can read projects, edit files, inspect Git repos, and run local commands—while you review diffs, approve one action at a time, or stop running commands right from the conversation.

Zero port-forwarding and zero VPS required: works out of the box with a free **Cloudflare Quick Tunnel**, or bring your own reverse proxy / Tailscale Funnel / Cloudflare Named Tunnel via `serve` or `tunnel`.

## Paste to Your Local Agent to Install

> Please install the latest official release of https://github.com/Sword-New-New/Gemini-Bridge using its one-click bootstrap script (`scripts/bootstrap.ps1` on Windows, `scripts/bootstrap.sh` on Linux/macOS). Do not ask me to copy a Chrome Extension ID—v0.2.0+ uses a fixed pre-registered ID. Let me pick a test folder and guide me through pairing with Gemini. Set read permissions to allow and write permissions to ask for the test project. Finally, verify with a new file: confirm it does not exist before approval, and can be read back with the expected content only after I click "Allow once". I will handle login and authorization confirmations myself.

Supports **Linux, macOS, and Windows**. Optional headless web preview is available across platforms, the standalone Desktop Companion targets Windows, and Godot playtesting/recording is verified on Linux. Web screenshots are saved locally alongside console/network diagnostics; if Gemini Web occasionally fails to read an MCP image block directly, attach the saved screenshot file to the chat.

## Key Features

- **Native-Feeling Gemini Web UI**: Injects an isolated Shadow DOM control island and compact approval cards that match Gemini's light and dark themes without breaking page layout. Docks centered at the top on new chats and smoothly settles beneath the prompt box once a conversation starts.
- **Local-First Security Boundary**:
  - All permission changes and approval decisions run **strictly over browser Native Messaging**—no public control port is ever exposed.
  - Approval cards support **Allow once / Allow all / Deny** with collapsible file diffs. Optional `--approval-wait` (`0–45` seconds) lets quick local approvals return the tool result in the same MCP round-trip.
  - **Controlled Command Execution (`run_command` / `command_status` / `stop_command`)**: Prompts by default with highlighted command and working directory. A split approval button switches between **Allow similar (e.g., `npm`)** and **Allow all commands** (auto-disabled for compound or high-risk commands), with background handoff, log tailing, and full child-process tree termination.
  - High-risk actions (file deletion, Git push, Linux power control) are gated separately with live visual status indicators.
- **Background completion alerts** are off by default. Enable them in **Settings → More Settings** to show a desktop notification with the chat title when a reply finishes while you’re in another tab or app. The setting applies to all Gemini tabs. Clicking a browser notification returns to the original tab. Native macOS alerts only display the message. **Test notification** works with alerts off and omits the chat title.
- **Guardrailed Permission Controls**:
  - Opens to a clean summary (**Ask** / **Auto-allow** plus an independent *Auto-skip web consent* toggle synced across tabs), while granular per-action three-state toggles live inside a collapsed *More Settings* drawer (with one-click revocation of approved command prefixes).
  - Custom exceptions (e.g., auto-allow delete or a specific command prefix) are surfaced directly in the summary so you always know your current risk posture.
  - *Auto-skip web consent* is **off by default** and controlled independently (once enabled, it skips all confirmation cards on the Gemini page, including other cloud apps and run-command cards) and requires explicit confirmation before enabling.
- **Per-Chat Workspace Binding & Session Modes**: Independently bind each Gemini chat tab to a different registered workspace without changing the global default, and tighten per-chat safety modes (**Inherit** / **Read-only** / **Ask** / **Paused**) independently per conversation.
- **Nested projects and whole-disk access**: The most specific workspace controls each file. Parent searches skip unauthorized subprojects. To register a volume root, enable whole-disk access once under More Settings or in the sidebar or desktop Overview. This does not grant project permissions. Turning it off leaves registered subprojects usable. File tools still block protected paths; shell commands and tasks are not sandboxed.
- **Mid-Run Live Notes & Steer (`note` / `steer`)**: Queue live notes or steering instructions for the current chat—or broadcast across all chats—while Gemini is working, plus `gemini-bridge reply` receipts from local scripts.
- **Interactive File Cards (`GB_FILES_V1`)**: Successful file tools issue chat-scoped `fileRef` tokens rendered inline as one-click cards that highlight the file or folder in your OS file manager (strictly reveal, never execute).
- **Bilingual UI (English & 简体中文)**: Unified `auto` / `en` / `zh-CN` language preference synced across the browser extension, side panel, and Desktop Companion.
- **Single-Codebase MV3 Extension**: Zero-dependency build outputs packages for both **Firefox** (Mozilla AMO signed `.xpi` on Releases) and **Chrome / Edge / Brave** with minimal permissions (`https://gemini.google.com/*`, `nativeMessaging`, `notifications`, local `storage`, plus `sidePanel` on Chromium). **Zero telemetry, zero data collection.**
- **Modular Plugin Architecture**: The core stays lean with no browser-engine or game-engine dependencies. Install optional plugins like `plugins/web` (local headless Chromium screenshots & console/network diagnostics) or `plugins/godot` as needed—permission switches appear automatically in *More Settings*.
- **Windows taskbar controls**: Run `gemini-bridge app` to start in the background. Click **Bridge** just left of the notification area on the primary taskbar to manage connections and tunnels. Right-click to start or stop the service or quit. The button is a separate overlay that needs free space on a horizontal taskbar. The console loads on demand and shares the local control plane in-process (no extra HTTP control port). Start/stop `tunnel` or `serve`, configure a Cloudflare Named Tunnel, or enable 256-bit secret-URL mode for direct pairing with the official Windows Gemini desktop client without external browser OAuth redirects.
  - The taskbar pill summarizes activity in plain language. Hovering gently enlarges the idle pill. During a call, shortly after it finishes, or while approval or service issues need attention, hover to see details. Move onto the card to keep it open. Click the pill to manage the service, and click again, use × or click outside to close.
  - After pairing, name the new connection or skip the prompt. Change it later in **More settings**. When a web chat first binds, a notification invites you to name it. Approvals show the chat name or number alongside the connection name. Requests without a chat identifier show only the connection name.
  - Pairing and approval requests slide in at the bottom right, grouped by type. Click to check the pairing code or review a request. The × dismisses only the reminder. Details opened from notifications stay open on outside clicks. The review card closes after the last pending request is resolved.
  - If Gemini desktop cannot redirect for authorization, enable the secret URL in **Connect & Pair**. The web island's **More settings** also lets you choose the authorization mode for the next Bridge app launch. Web-only users can skip this. Keep the URL private.
  - **Windows floating controls** share the web home island and chat toolbar. Hover to expand, then choose Pair Gemini or Activate. For custom connectors, enter the exact Gemini connector name under Settings → More settings. Desktop activation uses Windows UI Automation on the foreground Gemini composer. Activate before typing, review the session ticket and send it yourself. Existing drafts are preserved. If detection fails, type `@` to select the connector manually.
  - The island follows the sidebar and prompt. Drag to override positioning or right-click to reset. Minimizing Gemini sends it to the taskbar dot. Check the source and project before approving requests from other local connections. Run `gemini-bridge app --no-tray` for a window-only launch.

---

## Repository Layout

```text
.
├── extension/          # Cross-browser MV3 extension source & zero-dependency builder
│   ├── src/            # Extension source & standalone UI preview (preview.html)
│   ├── manifest.firefox.json
│   ├── manifest.chromium.json
│   └── build.mjs       # Builds dist/firefox/, dist/chromium/, and release ZIPs
├── backend/            # Local MCP server, approval engine, command runner, CLI & Native Host
├── plugins/
│   ├── web/            # Optional plugin: loopback web preview, interaction, screenshots & diagnostics
│   └── godot/          # Optional plugin: Godot playtesting, recording & runtime inspection
├── scripts/            # Linux / macOS / Windows install scripts & unified verification (check.py)
├── skills/
│   └── gemini-bridge-local-code/
│       └── SKILL.md    # Optional lightweight skill template for reliable local-code MCP routing
└── docs/
    ├── PROTOCOL.md                # Native Messaging v1 & plugin extension contract
    └── CLOUDFLARE_NAMED_TUNNEL.md # Step-by-step Cloudflare Named Tunnel fixed-domain guide
```

---

## One-Click Install (Recommended)

No pre-installed Python, Git, PowerShell 7, or `cloudflared` required. The bootstrap script fetches the latest release, provisions an isolated Python 3.11+ environment via `uv`, downloads `cloudflared`, extracts the Chromium extension to a permanent folder, and pre-registers its deterministic Extension ID (no manual 32-character ID copying required).

### Windows (run in regular built-in PowerShell)

```powershell
irm https://raw.githubusercontent.com/Sword-New-New/Gemini-Bridge/main/scripts/bootstrap.ps1 | iex
```

By default on Windows, this installs the **Desktop Companion + Desktop shortcut + `cloudflared` + pre-registered Chromium extension** (`%LOCALAPPDATA%\GeminiBridge\extension\chromium`):
- **Official Windows Gemini desktop client**: Double-click the **Gemini Bridge** Desktop shortcut to add a project folder, start the tunnel, and copy the `/mcp` URL—no browser extension required.
- **Chrome / Edge / Brave web UI**: Open `chrome://extensions` (or `edge://extensions`) → enable **Developer mode** → **Load unpacked** → select `%LOCALAPPDATA%\GeminiBridge\extension\chromium` (the Extension ID is already pre-registered).
- Optional plugins: set `$env:GEMINI_BRIDGE_WEB = '1'` before running the command above; pin a specific tag with `$env:GEMINI_BRIDGE_VERSION = 'v0.2.8'`.

### Linux / macOS

```bash
curl -fsSL https://raw.githubusercontent.com/Sword-New-New/Gemini-Bridge/main/scripts/bootstrap.sh | bash
```

With optional plugins:

```bash
curl -fsSL https://raw.githubusercontent.com/Sword-New-New/Gemini-Bridge/main/scripts/bootstrap.sh | bash -s -- --web --godot
```

---

## Manual Installation

### 0. Get the Local Service

Requires **Python 3.11+**. Download the matching source archive and browser extension asset from [Releases](https://github.com/Sword-New-New/Gemini-Bridge/releases), extract it, and enter the directory containing `scripts/`. For development, clone the repo:

```bash
git clone https://github.com/Sword-New-New/Gemini-Bridge.git
cd Gemini-Bridge
```

### 1. Install the Browser Extension

For Chromium-based browsers, extract `gemini-bridge-chromium.zip` from Releases into a permanent folder and load it below. Node.js is only required when building from source:

```bash
node extension/build.mjs
```

Build outputs are written to `dist/`:

- **Chrome / Edge / Brave**:
  1. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
  2. Click **Load unpacked** and select the extracted folder (or `dist/chromium/` when building from source).
  3. The Extension ID is fixed (`emacdnjklablpggjeffmmnmjpfdjieal`) via `manifest.chromium.json` and pre-registered automatically by the install scripts—**no manual ID copying required** (only pass `-ChromeId` / `--chrome-id` if you customized the manifest key).
- **Firefox**:
  - Daily use: Download the Mozilla-signed `.xpi` from Releases and drag it into Firefox to install.
  - Development: Run `web-ext run --source-dir dist/firefox --start-url https://gemini.google.com/app`.

### 2. Install the Local Service & Register Native Messaging

On **Windows**, run in a regular (non-elevated) built-in `powershell` (or `pwsh`). Both Firefox and the fixed Chromium Extension ID are registered automatically; append `-Web` for local web screenshot support:

```powershell
# Recommended: install local service + desktop companion + desktop shortcut
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Desktop -Shortcut

# Core CLI & browser Native Host only (without desktop companion)
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

Open a new terminal after installation. On **Linux / macOS**:

```bash
# Base installation (auto-registers Firefox + fixed Chromium Extension ID)
bash scripts/install.sh

# Optional: install local headless web preview & screenshot plugin
bash scripts/install.sh --web

# Optional: install Godot engine plugin (combinable with --web)
bash scripts/install.sh --godot
```

### 3. Register a Project & Connect to Gemini

```bash
# Register a local project directory (optionally pass --tasks-file for preset tasks)
gemini-bridge add /path/to/your-project

# Start the local MCP service + free temporary HTTPS tunnel
gemini-bridge tunnel
```

Bridge starts the local MCP service first. When Cloudflare Quick Tunnel returns HTTP 429, Bridge waits 1, 5, 15, 30 and then 60 minutes between attempts. A longer Retry-After value takes precedence when cloudflared reports it. The cooldown survives restarts. Gemini can connect only after the public HTTPS endpoint is available.

**Optional Tailscale Funnel** provides a stable HTTPS address while the device name and tailnet domain remain unchanged. [Install Tailscale](https://tailscale.com/download), sign in, then choose **Bridge → tunnel → Public tunnel → Tailscale Funnel** and apply the change. From a terminal, run `gemini-bridge tunnel --tunnel-provider tailscale`. Follow any Tailscale authorization prompt.

[Funnel](https://tailscale.com/docs/features/tailscale-funnel) exposes MCP to the public internet. Bridge still requires OAuth or a secret URL. Keep private URLs confidential. Bridge leaves existing Tailscale routes on port 443 alone and reports any conflict. Stopping Bridge closes its foreground Funnel without signing you out.

On Windows, register projects with e.g. `gemini-bridge add "D:\MyProject"` (or add/remove workspaces live in the extension or Desktop Companion UI). Temporary tunnel URLs change on restart and require updating the `/mcp` URL in Gemini, **while existing chats preserve continuity via automatic / one-click session ticket rebinding**: after reconnecting, opening or clicking *Insert token* / *Activate* in an existing chat automatically rebinds its session ticket, session mode, and bound workspace to the new connection.

**SSH workspaces:** In the Gemini Web overlay, open **Add Workspace**, choose **SSH remote folder**, and enter the host or SSH config alias and an absolute remote directory. Username and port are optional. **Test & Add** uses your local SSH configuration, key, or agent and saves the workspace only if the remote directory is reachable. Select it from the workspace menu and set its permissions there.

Open Gemini Web's **Left sidebar → More / Settings → Connected Apps → Custom** (direct link: `https://gemini.google.com/apps`) and paste the printed `/mcp` HTTPS URL. On first pairing, run `gemini-bridge approve <PAIRING_CODE>` in your terminal to authorize locally, then refresh Gemini—the control island turns green when connected.

> **Bring your own gateway**: Prefer your own HTTPS reverse proxy, Tailscale Funnel, or loopback-only setup? Use `gemini-bridge serve --origin https://your-domain.example`. For a permanent custom Cloudflare domain that survives restarts without updating `/mcp` (or when Quick Tunnel hits HTTP 429 and you want a fixed domain), pass `--tunnel-token <TOKEN> --origin https://your-domain.example` to `tunnel` or `app` (prefer setting `GEMINI_BRIDGE_TUNNEL_TOKEN` via environment variable; see the step-by-step [Cloudflare Named Tunnel Guide](docs/CLOUDFLARE_NAMED_TUNNEL.md)).
> For the official Windows desktop client, launch `gemini-bridge app` (or the desktop shortcut) to manage `tunnel`/`serve`, optionally enable *Secret-URL mode* (no browser OAuth redirect), and copy the MCP URL with one click. Never sync your local state directory to cloud drives. See [backend/README.md](backend/README.md) for full CLI and test documentation.

### 4. Activate & Verify in a New Chat

To save context, Gemini Web does not automatically attach custom MCP connectors to new chats:

1. **Click "Activate" on the control island** (or type `@` in the prompt box and select your local connection). The extension mounts the official MCP chip while preserving any text you already typed.
2. **Send a quick check**: Ask Gemini to inspect your default local project status, then test a write action to confirm the local approval card pops up as expected.

> **Tool Guidance & Optional Skill**: The MCP server includes built-in bilingual tool instructions that steer Gemini to inspect, patch, and verify local projects safely. For even more consistent workflows, see the optional skill template in [skills/gemini-bridge-local-code/SKILL.md](skills/gemini-bridge-local-code/SKILL.md).

---

## Standalone Frontend Preview (No Backend Required)

Preview all extension UI states (generic core, Godot plugin, first-run onboarding, high-risk approval cards, save conflicts) directly in any browser:

```bash
python3 -m http.server 18765 --bind 127.0.0.1 --directory extension/src
# Open http://127.0.0.1:18765/preview.html
```

---

## Windows Window Screenshots

On an interactive Windows desktop, `list_windows` enumerates visible, non-minimized top-level windows (title, process basename, dimensions, and `unique_title`) using the selected project's `read` permission, and `window_screenshot` captures a single unique window by exact title in an isolated subprocess (8s timeout with one retry). Captures also reuse the selected project's `read` permission, protect against window swaps via `window_identity`, and return a `screenshot_path` plus a 15-minute connection-scoped download ticket that can be passed directly to `read_image` without copying files into your project. Some protected or hardware-accelerated windows may not render.

## Optional Plugins (Web Preview / Godot)

The core ships without browser-engine or game-engine dependencies. Enable plugins on demand:

- **Web Preview & Screenshots (`plugins/web`)**: Install with `--web` on Linux/macOS (`-Web` on Windows `install.ps1`, or `$env:GEMINI_BRIDGE_WEB = '1'` with `bootstrap.ps1`) to enable `web_screenshot`, `web_open`, `web_interact`, and `web_close`. Runs a sandboxed headless Chromium restricted strictly to same-origin local loopback URLs (blocking cross-port, external, and `file://` navigation), returning crisp WebP screenshots plus console, page, and network errors. See [plugins/web/README.md](plugins/web/README.md).
- **Godot Playtesting & Inspection (`plugins/godot`)**: Install with `--godot` to launch isolated Godot sessions, send bounded input sequences, capture screenshots/clips, and inspect runtime state. See [plugins/godot/README.md](plugins/godot/README.md).

After installing a plugin and restarting `gemini-bridge`, its three-state permission switch appears automatically under *More Settings*.

---

## Compliance & Disclaimer

- **Independent Source-Available Project**: Gemini Bridge is an independent community project not affiliated with, sponsored by, or endorsed by Google LLC. All product names and trademarks belong to their respective owners.
- **Standard Official Protocol**: Tool calls use Google's official Custom Connected Apps (remote MCP) protocol. Gemini Bridge **does not reverse-engineer private web APIs, bypass paywalls or authentication, or automate unattended bulk requests**. The in-page island is strictly a local control and approval UI; activation is user-initiated and never sends messages on your behalf.
- **Platform Policy Boundaries**:
  - Gemini Bridge does not bundle autonomous agent-to-agent dispatch adapters, aligning with Google's [Connected Apps Policy](https://developers.google.com/connected-apps/connected-apps-policy).
  - *Auto-skip web consent* is **off by default** and controlled independently (never auto-enabled by *Auto-allow*); once enabled, it skips all web confirmation prompts on the Gemini page (including renamed connectors, other cloud apps, and run-command cards), while all local writes, deletes, and commands remain governed by Bridge's local permission engine.
  - We recommend setting your connector to **Always allow** via Gemini's *More → Customize* menu first. Automatically skipping platform consent prompts may violate Google's [Connected Apps Policy](https://developers.google.com/connected-apps/connected-apps-policy) or [Gemini Guidelines](https://support.google.com/gemini/answer/18481641) and could result in service restrictions—enabling it is your informed choice and responsibility.
- **Local Security & Responsibility**:
  - `run_command` executes under your OS user account and, when permitted, can access local resources outside registered projects. Always work under Git version control and use per-session *Read-only* or *Ask* restrictions as needed.
  - Protect your local state directory, pairing credentials, secret URLs, and Named Tunnel tokens—never sync them to public cloud storage or commit them to Git.
  - Provided "AS IS" under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) (`LicenseRef-MITNC-1.0`; historical commits remain under [MIT](LICENSE-MIT-HISTORICAL), and third-party GoPeak code remains under [GOPEAK_LICENSE.txt](plugins/godot/gemini_bridge_godot/GOPEAK_LICENSE.txt)). The authors are not liable for data loss, system changes, or third-party account restrictions resulting from use or misconfiguration.

## Protocol & License

- Native Messaging v1 and plugin contracts: [docs/PROTOCOL.md](docs/PROTOCOL.md).
- License: [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) (`LicenseRef-MITNC-1.0`, source-available, not OSI Open Source).
  - From this license change onward, code and new commits copyrighted by `Sword-New-New` are licensed under `MITNC-1.0`.
  - Historical commits prior to this change (including existing external contributions) remain under the original MIT License ([LICENSE-MIT-HISTORICAL](LICENSE-MIT-HISTORICAL)).
  - Third-party GoPeak runtime inspection code remains under its original MIT notice ([plugins/godot/gemini_bridge_godot/GOPEAK_LICENSE.txt](plugins/godot/gemini_bridge_godot/GOPEAK_LICENSE.txt)).

## Contributing & Verification

From the repository root (with backend Python dependencies and Node.js installed), run:

```bash
python scripts/check.py
```

This runs all backend unit tests, frontend regression tests, dual extension builds, and ZIP verification in one pass.

Built with multi-model collaborative development and cross-verification:

- **Gemini 4 Neon**: Cross-browser extension, in-page control island & approval UX, documentation
- **GPT 6.2 Sol**: Local MCP backend, permission & approval engine, cross-browser Native Host, optional plugins
- **GPT 6.2 Astra**: Security boundary auditing, architecture review, and independent end-to-end regression testing
