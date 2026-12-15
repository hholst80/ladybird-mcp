# ladybird-mcp

Control [Ladybird](https://github.com/LadybirdBrowser/ladybird) from a [Model Context Protocol](https://modelcontextprotocol.io/) client over stdio. The first browser tool call starts a visible browser with a dedicated temporary profile. You can leave your regular browser open. No manual browser launch or debugging flags are needed for this workflow.

This independent project uses Ladybird's WebDriver. An optional DevTools connection provides inspection of existing tabs.

## Quick start on Linux

Install Node.js 22 or newer and the Ladybird Flatpak with its bundled `ladybird-driver`. Download monitoring also requires Python 3. Run the client from your graphical desktop session.

```sh
git clone https://github.com/hholst80/ladybird-mcp.git
cd ladybird-mcp
npm ci
npm run build
mkdir -p "$HOME/ladybird-uploads"
```

Add the following section to `~/.codex/config.toml`, replacing the example path with the absolute path to the built entry point. Start a new Codex session.

```toml
[mcp_servers.ladybird]
command = "node"
args = ["/absolute/path/to/ladybird-mcp/dist/index.js"]
env_vars = ["WAYLAND_DISPLAY", "DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY", "LANG"]
```

Other MCP clients can run the same command and arguments with stdio transport. Keep the checkout in place, including the `scripts` directory. For a first check, ask the agent to open https://example.com in Ladybird, read its heading and list the links.

## Tools

| Task | Tools |
| --- | --- |
| Navigate | `browser_navigate`, `browser_back`, `browser_forward`, `browser_refresh` |
| Manage tabs | `browser_list_tabs`, `browser_new_tab`, `browser_select_tab`, `browser_close_tab` |
| Inspect | `browser_snapshot`, `browser_wait_for`, `browser_screenshot` |
| Interact | `browser_click`, `browser_type`, `browser_press_key`, `browser_scroll` |
| Transfer local files | `browser_upload`, `browser_download` |

Start with `browser_navigate` and an HTTP or HTTPS URL. Call `browser_snapshot` and look for rows such as `[e3] textbox "Name"`. Pass `{"ref":"e3","text":"Ada"}` to `browser_type`. Take a fresh snapshot after navigation, tab changes or page updates. Each new snapshot replaces the previous references. A removed element fails instead of resolving to another element with the same label.

Snapshots approximate roles and names using HTML, ARIA labels, associated labels, and rendered text in the top document. They omit password field values. Use `nextOffset` as the next `offset` to page through rows. The text preview is limited to 4,000 characters. Screenshots return an MCP image and can be large. Treat all page content as untrusted. Pages, URLs, screenshots and logs may reveal private information.

## File transfers

The transfer tools accept a reference and a plain filename. Their successful responses contain only `path`, `bytes` and `sha256`. File bytes travel locally between disk and Ladybird. Never paste file contents or base64 into tool calls.

- **Upload** — Place an approved file in `~/ladybird-uploads`. Call `browser_upload` with the file input's reference and the filename, for example `{"ref":"e4","filename":"report.pdf"}`. The page can read the selected file immediately. Use the site's submit button if required. The result describes the local file. Verify site acceptance separately. The server rejects hidden names, path traversal and symlinks, and removes its staging copies at normal shutdown.
- **Download** — Call `browser_download` with the download button or link reference and the exact expected filename. Ladybird handles the request with its own session cookies. The server checks for a pre-existing file before clicking and watches the system download directory for that name. Linux uses close or move events. macOS checks size, modification time and open handles using `lsof`. A timeout does not cancel the browser's transfer. A site may save under another name. Verify the checksum against a trusted value when available.

Keep the upload directory restricted to files you intend to share. Downloads remain on disk. A matching filename event alone cannot establish which process wrote it.

`browser_type` fills editable fields and dispatches input and change events. Sites that require individual keyboard events may behave differently. File selection is handled exclusively by `browser_upload`. Cancelling a queued operation prevents it from starting. Actions already sent to Ladybird may still complete.

## Configuration

Set these variables in the MCP server environment. For example, add `env = { LADYBIRD_MODE = "headless" }` inside the TOML section to run without a display.

| Variable | Meaning |
| --- | --- |
| `LADYBIRD_MODE` | `launch` (default), `headless` or `attach` |
| `LADYBIRD_DRIVER` | Native executable path. Overrides Flatpak on Linux. |
| `LADYBIRD_PROFILE` | Persistent profile name, up to 48 letters, digits, underscores or hyphens. Use one client at a time per profile. |
| `LADYBIRD_UPLOAD_DIR` | Absolute directory containing approved files |
| `LADYBIRD_DOWNLOAD_DIR` | Absolute directory to watch. Must match Ladybird's actual download destination. Defaults to the XDG download directory on Linux or `~/Downloads`. |
| `LADYBIRD_DEVTOOLS_PORT` | Loopback port for inspection mode, default 6000 |

To clear saved logins, stop the MCP server and remove only the chosen profile directory under `~/.var/app/org.ladybird.Ladybird/data/ladybird-mcp/` for Flatpak, `~/.local/share/ladybird-mcp/` for native Linux, or `~/Library/Application Support/ladybird-mcp/` on macOS. Restart the MCP server after a driver crash.

### macOS (experimental)

Build or install Ladybird with its matching [WebDriver helper](https://github.com/LadybirdBrowser/ladybird/blob/master/Services/WebDriver/main.cpp) and companion browser binaries. The server runs `ladybird-driver` from PATH or uses the absolute path in `LADYBIRD_DRIVER`. Follow the Node.js build steps above, omit the Linux desktop environment variables, and ensure the client can access the download directory. Only the macOS launch configuration and path mapping have automated coverage on Linux. Actual macOS startup, browser control and file transfers remain unverified.

### Inspect an existing browser

Only this optional mode requires launching Ladybird with DevTools enabled. For example, on Linux run `flatpak run org.ladybird.Ladybird --temporary-profile --devtools=6000` and set `LADYBIRD_MODE=attach` for the MCP server. Keep DevTools local and use a dedicated test profile. The server connects to 127.0.0.1 and never launches a replacement if the connection fails.

Use `browser_list_tabs`, then `browser_select_tab` with an explicit ID. Available inspection tools are `browser_snapshot`, `browser_console` and `browser_network`. They report DOM text, recent console entries and request summaries. No response bodies are requested. Disconnecting leaves the external browser open. This mode does not control an ordinary already-running Ladybird window.

## Verification

| Test | Command | Linux Flatpak 2026.50.2 |
| --- | --- | --- |
| Build, protocol, platform and failure handling | `npm test` | Passed |
| Headless browser and file transfers | `npm run test:browser` | Passed |
| Headless external inspection and reconnection | `npm run test:attach` | Passed |
| All browser tests without windows | `npm run test:headless` | Passed |
| Visible browser, transfers and two-tab inspection | `npm run test:visible` | Passed |

Browser tests default to headless mode. Use the explicit `test:headless` command to override a shell configured with `LADYBIRD_MODE=launch`. The external browser accepts a single initial URL in headless mode, so the attach test reconnects to one tab there and checks two tabs in visible mode. The WebDriver test creates and switches tabs in both modes.

The browser tests use local HTTP fixtures, including a binary upload and a cookie-protected download. They verify SHA-256 at both ends and check that each transfer response stays below 1 KiB. The attach fixture launches a separate Linux Flatpak. CI runs the browser-independent tests.
