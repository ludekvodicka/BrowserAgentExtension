// Manual check page for page.input: a menu and an editor that react only to trusted (real) input,
// the second copy in a cross-origin iframe. Run `node scripts/trusted-input-fixture.mjs`, then approve
// http://localhost:8765 and http://127.0.0.1:8765 in Page control.
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 8765);
const part = (title) => `
<h2>${title}</h2>
<button id="menu-button" aria-haspopup="true" aria-expanded="false">Track Changes</button>
<div id="menu-host"></div>
<div id="editor" contenteditable="true" aria-label="${title} editor" style="border:1px solid #888;min-height:3em;padding:4px;margin:8px 0"></div>
<p>Untrusted events ignored: <span id="ignored">0</span>. Trusted input events: <span id="typed">0</span>.</p>
<script>
  const button = document.getElementById("menu-button");
  const host = document.getElementById("menu-host");
  const editor = document.getElementById("editor");
  const ignored = document.getElementById("ignored");
  const typed = document.getElementById("typed");
  const close = () => { host.replaceChildren(); button.setAttribute("aria-expanded", "false"); };
  button.addEventListener("click", event => {
    if (!event.isTrusted) { ignored.textContent = Number(ignored.textContent) + 1; return; }
    if (host.firstChild) return close();
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    for (const label of ["For Everyone", "Just Mine", "Off"]) {
      const item = document.createElement("div");
      item.setAttribute("role", "menuitem");
      item.tabIndex = -1;
      item.textContent = label;
      item.addEventListener("click", event => { if (event.isTrusted) { button.textContent = "Track Changes: " + label; close(); } });
      menu.append(item);
    }
    host.append(menu);
    button.setAttribute("aria-expanded", "true");
  });
  document.addEventListener("keydown", event => { if (event.isTrusted && event.key === "Escape") close(); });
  // The editor keeps only trusted text, as editors with their own text model do.
  editor.addEventListener("beforeinput", event => {
    if (!event.isTrusted) { event.preventDefault(); ignored.textContent = Number(ignored.textContent) + 1; }
    else typed.textContent = Number(typed.textContent) + 1;
  });
</script>`;
const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>Trusted input fixture</title>
<style>body{font:14px system-ui;margin:16px} [role=menu]{border:1px solid #444;display:inline-block;padding:4px;background:#fff}
[role=menuitem]{padding:4px 12px;cursor:pointer} [role=menuitem]:hover{background:#def}</style></head><body>${body}</body></html>`;

createServer((request, response) => {
  const frame = request.url?.startsWith("/frame");
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(page(frame ? part("Frame (127.0.0.1)")
    : `${part("Top page (localhost)")}<iframe src="http://127.0.0.1:${port}/frame" style="width:600px;height:320px;border:4px solid #ccc;padding:6px;margin-top:40px"></iframe>`));
}).listen(port, () => console.log(`Fixture: http://localhost:${port}/ (frame from http://127.0.0.1:${port})`));
