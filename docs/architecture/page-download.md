# File downloads on approved sites (`page.download`)

## Decision

`page.download` fetches a file from an approved Page control site inside an open same-origin tab
(`chrome.scripting.executeScript`, `world: "ISOLATED"`) and returns the raw bytes into the CLI's
`--out` file, without calling `chrome.downloads` and without navigating a tab.

Reasons:

- **No Save dialog.** `chrome.downloads` and normal tab downloads follow the browser profile's
  "Ask where to save each file before downloading" setting (on by default in Brave), which opens a
  native Save dialog that blocks waiting for the user and leaves an unconfirmed `<guid>.tmp` file in
  the Downloads folder.
- **Same-origin session cookies.** A `fetch` from the extension service worker is cross-site and can
  lose session cookies when browser privacy shields block third-party cookies, returning a sign-in
  page instead of the file. Running `fetch(..., { credentials: "include", cache: "no-store" })`
  inside the tab's document makes a same-origin request that carries the tab's session.
- **Required `{tabId, url}` input (no tab-less `{url}` form).** Every other Page control execution
  tool takes `tabId` from `page.tabs`. Requiring a same-origin `tabId` guarantees first-party
  cookies, avoids guessing among multiple open tabs or accounts, and avoids an unverified
  service-worker fallback.
- **Own switch, off by default.** Downloading binary files up to 25 MB from signed-in sites is a
  distinct capability from reading or operating the DOM, so `page.download` has its own switch card
  on the Page control settings tab (**Allow file downloads from approved sites**) and is not turned
  on by the general Page control or Trusted input switches.

## Behavior

- **Access gate:** `url` must be an absolute `http` or `https` URL without credentials. Both
  `url`'s origin and the tab's origin must hold an active Page control site approval and Chrome host
  permission (`permission_missing` otherwise), and `url`'s origin must match the tab's origin
  (`tool_args_invalid` otherwise).
- **Redirects:** `fetch` runs with `redirect: "follow"`. Before reading the body, the injected
  script checks `response.type` (refusing `opaque` / `opaqueredirect`) and checks `response.url`'s
  origin against the currently approved Page control origins, cancelling the body stream if the
  redirect left approved origins (`permission_missing`). The background service worker re-checks
  both the tab origin and `finalUrl`'s origin after the script returns, discarding the body if a
  grant was revoked mid-download. A cross-origin redirect blocked by CORS fails the fetch and
  refuses with `extension_error`.
- **Size limit and chunked transfer:** the cap is 25 MiB (`maxFileBytes`), matching `--file`
  uploads. The injected script rejects a declared `Content-Length` over the cap before reading and
  cancels the `ReadableStream` reader as soon as streamed bytes cross the cap (`result_too_large`).
  The dispatcher enforces the 25 MiB cap and requires `tool.sensitive === true`. Because native
  messaging caps each frame at 1 MiB, `NativeConnection` splits `response.file.data` into ordered
  `responseChunk` messages of 800,000 base64 characters (one empty chunk for a 0-byte file) before
  sending the header `RelayResponse`; the Rust host reassembles them into `response.file` on the
  single JSON line over the pipe (up to `maxResponseBytes` = 36 MiB). On refusal, no file is written
  to `--out`.
- **Sensitive output and metadata:** `page.download` is `sensitive: true`, so the CLI refuses calls
  without `--out` (`output_required`). The CLI decodes `response.file.data` directly to binary bytes
  at `--out` (mode `0600`) for any file extension and prints only metadata on stdout: `url`,
  `finalUrl`, `status`, `mimeType` (normalized lowercase media type without parameters), `fileName`
  (parsed from `Content-Disposition`, preferring RFC 5987 `filename*` over `filename`, stripped to a
  safe basename or `null`), and `bytes`.
- **Non-2xx and HTML warnings:** the tool does not guess whether a response body is a login page.
  Instead, whenever `status` is outside `200..299` or `mimeType` is `text/html` /
  `application/xhtml+xml`, stdout metadata carries an unmistakable `warning` string alongside
  `status` and `mimeType`.

## Entry points

| Area | File |
|---|---|
| Tool gate, header parsing, metadata and warnings | `extension/src/tools/page/pageDownload.ts` |
| Isolated-world same-origin fetch, cap and base64 encoder | `extension/src/tools/page/pageDownloadPage.ts` |
| Switch card and registration | `extension/src/tools/toolRegistry.ts` |
| Wire types (`ResponseFile`, `ResponseChunkMessage`, `maxResponseBytes`) | `shared/protocol.ts`, `host/src/protocol.rs` |
| Response chunking and host reassembly | `extension/src/dispatcher.ts`, `extension/src/connection.ts`, `host/src/host.rs` |
| Pipe 36 MiB reader and binary `--out` writer | `cli/pipeClient.ts`, `cli/browserAgent.ts` |
| Tests | `extension/tests/pageDownload.test.ts`, `extension/tests/connection.test.ts`, `extension/tests/dispatcher.test.ts`, `host/tests/nativeHost.test.ts`, `cli/tests/browserAgent.test.ts` |

## Constraints and trade-offs

- **CORS on cross-origin redirects:** because `fetch` runs in the tab's isolated world, a redirect
  to a second origin succeeds only when that origin is both approved in Page control and permits the
  cross-origin response via CORS. Same-origin downloads (and same-origin redirects) need no CORS
  headers.
- **25 MiB in-memory cap:** the downloaded body is buffered in the tab, base64-encoded, chunked over
  native messaging, reassembled in the native host and decoded in the CLI. Larger files are refused
  with `result_too_large` to keep memory and transfer time bounded within the 30-second call
  deadline.
- **`appdata.gmail.attachments` reuses the page function:** it runs `pageDownloadPage` in the Gmail
  tab with Gmail's attachment host as the one allowed redirect target, without a Page control
  approval, because the Gmail tool's own host permission and switch cover it (agent-channel.md).
