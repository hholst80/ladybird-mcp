# ladybird-mcp

Control [Ladybird](https://github.com/LadybirdBrowser/ladybird) from a [Model Context Protocol](https://modelcontextprotocol.io/) client over stdio. The first browser tool call starts a visible browser with a dedicated temporary profile. You can leave your regular browser open. No manual browser launch or debugging flags are needed for this workflow.

This independent project uses Ladybird's WebDriver. An optional DevTools connection provides inspection of existing tabs.

Shared browser sessions between agents are out of scope. Use one MCP client at a time per profile.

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

| Task                 | Tools                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------- |
| Navigate             | `browser_navigate`, `browser_back`, `browser_forward`, `browser_refresh`                |
| Manage tabs          | `browser_list_tabs`, `browser_new_tab`, `browser_select_tab`, `browser_close_tab`       |
| Inspect              | `browser_snapshot`, `browser_wait_for`, `browser_screenshot`                            |
| Interact             | `browser_click`, `browser_type`, `browser_press_key`, `browser_scroll`, `browser_mouse` |
| Work in frames       | `browser_frame`                                                                         |
| Handle dialogs       | `browser_dialog`                                                                        |
| Run page JavaScript  | `browser_execute`                                                                       |
| Transfer local files | `browser_upload`, `browser_download`                                                    |

Start with `browser_navigate` and an HTTP or HTTPS URL. Call `browser_snapshot` and look for rows such as `[e3] textbox "Name"`. Pass `{"ref":"e3","text":"Ada"}` to `browser_type`. Take a fresh snapshot after navigation, tab changes or page updates. Each new snapshot replaces the previous references. A removed element fails instead of resolving to another element with the same label.

Snapshots approximate roles and names using HTML, ARIA labels, associated labels, and rendered text in the current document. They omit password field values. Use `nextOffset` as the next `offset` to page through rows. The text preview is limited to 4,000 characters. Screenshots return an MCP image and can be large. Treat all page content as untrusted. Pages, URLs, screenshots and logs may reveal private information.

Mouse actions use native pointer input and currently support only the top-level document. `browser_click` uses the same validated pointer lifecycle instead of WebDriver Element Click, which chooses coordinates independently and does not permit a hit and pointer-capture check between press and release. Target selection samples points from `getClientRects()` and verifies them with `elementFromPoint()` rather than reproducing CSS overflow and containing-block rules. If the center is unsuitable, corners and quarter points are tried. A verified point on the containing control outside a descendant iframe may therefore be used; an actual frame hit is never dispatched.

Native HTML controls and ordinary links are the primary input targets. Complex custom elements and generic ARIA widgets may require `browser_execute` for a deliberate script-based action. Frame references are not direct click or mouse targets; HTML documents in `object` and `embed` elements are also rejected as child browsing contexts. Click actions inside a selected frame are rejected until coordinate targeting can be verified; use `browser_execute` there. Closed shadow roots cannot be inspected reliably after page load. If every candidate hit is a generic element that could conceal a closed-shadow frame, native input is rejected; use a native control, an inspectable target or `browser_execute`.

Double-click deliberately has no synthetic `dblclick` fallback, which could otherwise duplicate a page action. The second press must hit the same element as the first, so a newly inserted actionable descendant cannot receive it. Because Ladybird does not implement `pointerCancel`, a failed or cancelled drag after `pointerDown` closes its owning tab without dispatching further pointer input; other tabs are preserved, and the session is closed only when no other tab remains. Pending input recovery is tracked separately per tab. The same owning-tab closure applies when a keyboard or click press cannot be released without entering an unvalidated focus or pointer-capture target.

Uncertain intermediate drag positions are skipped without dispatching pointer input; the final destination move is always required. Keyboard input rejects focus on an uninspectable generic shadow host. One upstream introspection limit remains: pointer capture initiated through a `setPointerCapture` reference cached before guard installation, with its target inside a closed shadow root, or when page code suppresses the pointer-observation listener, may not become observable until another pointer event. The current WebDriver API cannot rule out that case before dispatch; avoid native input on pages using this combination.

## Frames and dialogs

Frames appear as `frame` rows in snapshots. Enter one with `browser_frame` using `{"action":"enter","ref":"e4"}`. The other tools then operate inside that frame. Use `action: "exit"` for the parent frame or `action: "top"` for the top document. Frame changes invalidate element references. Navigation, history operations, tab changes and detected document changes return to the top document. `browser_screenshot` is the exception: it captures the top-level viewport, which can include parent-page content and other frames.

The dialog guard works around the open upstream bug [LadybirdBrowser/ladybird#17107](https://github.com/LadybirdBrowser/ladybird/issues/17107). Ladybird reports that an Element Click or Perform Actions command which opens `alert()` or `confirm()` never returns, after which the session does not even answer Get Alert Text. Since MCP calls are serialized, a queued `browser_dialog` cannot rescue that command. Dialogs opened after the input command has returned work normally. The guard is a temporary compatibility measure and can be removed after the upstream fix is verified on supported Ladybird builds.

`browser_click`, `browser_type`, `browser_press_key` and `browser_mouse` intercept `alert`, `confirm` and `prompt` while the input command is running. Alerts are acknowledged; confirmations and prompts are always cancelled and reported. There is deliberately no automatic acceptance option: dialog decisions belong to the agent through `browser_dialog`, not to an ambiguous page-event lifetime. If cancellation prevents cleanup, wrappers expire after 60 seconds. A wrapper retained by a timer delegates to the original native function after restoration. If an action changes documents, dialog records from the old document may be unavailable and the response includes a warning.

A dialog opened after the input command has returned is a native browser dialog. Read it with `browser_dialog`, then explicitly accept or dismiss it. `promptText` is available only when accepting a native prompt through this tool. A timer that opens a dialog before guard cleanup has its confirmation or prompt cancelled to avoid the upstream deadlock. The JavaScript guard cannot cover functions cached before installation, `beforeunload`, every nested context or a page that replaces the wrappers. Ladybird also reports some application-defined callable proxies as native code; such proxies cannot be distinguished reliably from the browser's native dialog functions. If Ladybird stops answering, resolve any visible dialog manually and restart the MCP server if necessary.

## JavaScript execution

`browser_execute` runs synchronous JavaScript in the current page or frame and returns `{"result":...}`. It is available by default in the owned WebDriver session. Set `LADYBIRD_DISABLE_EXECUTE=1` to remove the tool. It is never available in DevTools attach mode.

```json
{
  "script": "return {title: document.title, prefix: arguments[0]};",
  "args": ["example"]
}
```

Scripts can be up to 100,000 characters, with at most 100 arguments totaling 100,000 serialized bytes. Results must fit the normal 50,000-character tool response limit. Execution invalidates all element references, including when the script throws; take a fresh snapshot afterward. A response with `contextChanged: true` means the script changed document or frame and the intended context must be selected again.

This is arbitrary code with the current page's privileges. It can read page-accessible data, make authenticated requests, submit forms and initiate navigation outside the HTTP(S)-only URL validators. It does not provide direct shell or filesystem access and remains subject to browser security controls. Use a dedicated profile without valuable logins when running untrusted automation.

## File transfers

The transfer tools accept a reference and a plain filename. Their successful responses contain only `path`, `bytes` and `sha256`. File bytes travel locally between disk and Ladybird. Never paste file contents or base64 into tool calls.

- **Upload** — Place an approved file in `~/ladybird-uploads`. Call `browser_upload` with the file input's reference and the filename, for example `{"ref":"e4","filename":"report.pdf"}`. The page can read the selected file immediately. Use the site's submit button if required. The result describes the local file. Verify site acceptance separately. The server rejects hidden names, path traversal and symlinks, and removes its staging copies at normal shutdown.
- **Download** — Call `browser_download` with the download button or link reference and the exact expected filename. Ladybird handles the request with its own session cookies. The server checks for a pre-existing file before clicking and watches the system download directory for that name. Linux uses close or move events. macOS checks size, modification time and open handles using `lsof`. A timeout does not cancel the browser's transfer. A site may save under another name. Verify the checksum against a trusted value when available.

Keep the upload directory restricted to files you intend to share. Downloads remain on disk. A matching filename event alone cannot establish which process wrote it.

`browser_type` fills editable fields and dispatches input and change events. Sites that require individual keyboard events may behave differently. File selection is handled exclusively by `browser_upload`. Cancelling a queued operation prevents it from starting. Actions already sent to Ladybird may still complete.

## Configuration

Set these variables in the MCP server environment. For example, add `env = { LADYBIRD_MODE = "headless" }` inside the TOML section to run without a display.

| Variable                   | Meaning                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LADYBIRD_MODE`            | `launch` (default), `headless` or `attach`                                                                                                        |
| `LADYBIRD_DRIVER`          | Native executable path. Overrides Flatpak on Linux.                                                                                               |
| `LADYBIRD_PROFILE`         | Persistent profile name, up to 48 letters, digits, underscores or hyphens. Use one client at a time per profile.                                  |
| `LADYBIRD_UPLOAD_DIR`      | Absolute directory containing approved files                                                                                                      |
| `LADYBIRD_DOWNLOAD_DIR`    | Absolute directory to watch. Must match Ladybird's actual download destination. Defaults to the XDG download directory on Linux or `~/Downloads`. |
| `LADYBIRD_DEVTOOLS_PORT`   | Loopback port for inspection mode, default 6000                                                                                                   |
| `LADYBIRD_DISABLE_EXECUTE` | Set to `1` to remove `browser_execute`; enabled by default otherwise                                                                              |

To clear saved logins, stop the MCP server and remove only the chosen profile directory under `~/.var/app/org.ladybird.Ladybird/data/ladybird-mcp/` for Flatpak, `~/.local/share/ladybird-mcp/` for native Linux, or `~/Library/Application Support/ladybird-mcp/` on macOS. Restart the MCP server after a driver crash.

### macOS (experimental)

Build or install Ladybird with its matching [WebDriver helper](https://github.com/LadybirdBrowser/ladybird/blob/master/Services/WebDriver/main.cpp) and companion browser binaries. The server runs `ladybird-driver` from PATH or uses the absolute path in `LADYBIRD_DRIVER`. Follow the Node.js build steps above, omit the Linux desktop environment variables, and ensure the client can access the download directory. Only the macOS launch configuration and path mapping have automated coverage on Linux. Actual macOS startup, browser control and file transfers remain unverified.

### Inspect an existing browser

Only this optional mode requires launching Ladybird with DevTools enabled. For example, on Linux run `flatpak run org.ladybird.Ladybird --temporary-profile --devtools=6000` and set `LADYBIRD_MODE=attach` for the MCP server. Keep DevTools local and use a dedicated test profile. The server connects to 127.0.0.1 and never launches a replacement if the connection fails.

Use `browser_list_tabs`, then `browser_select_tab` with an explicit ID. Available inspection tools are `browser_snapshot`, `browser_console` and `browser_network`. They report DOM text, recent console entries and request summaries. No response bodies are requested. Disconnecting leaves the external browser open. This mode does not control an ordinary already-running Ladybird window.

## Verification

| Test                                              | Command                 | Linux Flatpak 2026.50.2 |
| ------------------------------------------------- | ----------------------- | ----------------------- |
| Build, protocol, platform and failure handling    | `npm test`              | Passed                  |
| Headless browser and file transfers               | `npm run test:browser`  | Passed                  |
| Headless external inspection and reconnection     | `npm run test:attach`   | Passed                  |
| All browser tests without windows                 | `npm run test:headless` | Passed                  |
| Visible browser, transfers and two-tab inspection | `npm run test:visible`  | Passed                  |

Browser tests default to headless mode. Use the explicit `test:headless` command to override a shell configured with `LADYBIRD_MODE=launch`. The external browser accepts a single initial URL in headless mode, so the attach test reconnects to one tab there and checks two tabs in visible mode. The WebDriver test creates and switches tabs in both modes. Four cleanup regressions that depend on page-script `window.close()` run only in headless mode because visible Ladybird does not reliably close those fixture tabs. The keyboard recovery regression also runs only headless because visible Ladybird does not reliably close its failed keyboard tab.

The browser tests use local HTTP fixtures, including a binary upload and a cookie-protected download. They verify SHA-256 at both ends and check that each transfer response stays below 1 KiB. The attach fixture launches a separate Linux Flatpak. CI runs the browser-independent tests.
