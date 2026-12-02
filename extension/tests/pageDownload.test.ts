import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { maxFileBytes } from "../../shared/protocol.ts";
import { groups, tools } from "../src/tools/toolRegistry.ts";
import { downloadWarning, normalizeMimeType, pageDownload, parseContentDispositionFileName } from "../src/tools/page/pageDownload.ts";
import { pageDownloadPage } from "../src/tools/page/pageDownloadPage.ts";
import type { PageDownloadPageResult } from "../src/tools/page/pageDownloadPage.ts";
import { hostPattern, SiteAccess } from "../src/tools/page/siteAccess.ts";

let data: Record<string, unknown>;
let permitted: Set<string>;
let tabById: Map<number, chrome.tabs.Tab>;

function makeTab(id: number, url: string): chrome.tabs.Tab
{
  return { id, windowId: 1, url, title: "Document", active: true, status: "complete", discarded: false } as chrome.tabs.Tab;
}

async function approve(origin: string): Promise<void>
{
  permitted.add(hostPattern(origin));
  await new SiteAccess().beginApproval(origin, null);
}

beforeEach(() =>
{
  data = { instanceId: "00000000-0000-4000-8000-000000000000", agentAccess: true, enabledTools: [pageDownload.id] };
  permitted = new Set();
  tabById = new Map([
    [7, makeTab(7, "https://docs.example/site/page")],
    [8, makeTab(8, "https://other.example/home")],
    [9, makeTab(9, "https://unapproved.example/page")],
  ]);
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: vi.fn(() => Promise.resolve(structuredClone(data))),
        set: vi.fn((values: Record<string, unknown>) => { Object.assign(data, structuredClone(values)); return Promise.resolve(); }),
      },
    },
    permissions: {
      contains: vi.fn(({ origins }: { origins: string[] }) => Promise.resolve(origins.every(origin => permitted.has(origin)))),
    },
    action: {
      setBadgeText: vi.fn(() => Promise.resolve()),
      getBadgeText: vi.fn(() => Promise.resolve("")),
    },
    tabs: {
      get: vi.fn((id: number) =>
      {
        const tab = tabById.get(id);
        return tab ? Promise.resolve(tab) : Promise.reject(new Error("No tab"));
      }),
    },
    scripting: { executeScript: vi.fn() },
  });
});

afterEach(() =>
{
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("registers page.download as a sensitive tool under its own off-by-default switch", () =>
{
  expect(pageDownload.sensitive).toBe(true);
  expect(tools.some(tool => tool.id === "page.download")).toBe(true);
  const pageGroup = groups.find(group => group.section === "page" && group.id === "control")!;
  const switches = pageGroup.switches!;
  expect(switches.map(item => item.id)).toEqual(["page", "trusted", "download"]);
  expect(switches.find(item => item.id === "page")!.tools).not.toContain("page.download");
  expect(switches.find(item => item.id === "trusted")!.tools).not.toContain("page.download");
  expect(switches.find(item => item.id === "download")!.tools).toEqual(["page.download"]);
});

it("parses Content-Disposition filenames including RFC 5987 filename*, quotes and sanitization", () =>
{
  expect(parseContentDispositionFileName("attachment; filename=\"Report.docx\"")).toBe("Report.docx");
  expect(parseContentDispositionFileName("attachment; filename=report.pdf")).toBe("report.pdf");
  expect(parseContentDispositionFileName("attachment; filename=\"a \\\"quoted\\\"; name.txt\"")).toBe("a \"quoted\"; name.txt");
  expect(parseContentDispositionFileName("attachment; filename=\"fallback.docx\"; filename*=UTF-8''P%C5%99%C3%ADloha%201.docx")).toBe("Příloha 1.docx");
  expect(parseContentDispositionFileName("attachment; filename*=utf-8'cs'Zpr%C3%A1va%202026.pdf; filename=\"Zprava.pdf\"")).toBe("Zpráva 2026.pdf");
  expect(parseContentDispositionFileName("attachment; filename*=ISO-8859-1''%A3%20rates.pdf")).toBe("£ rates.pdf");
  expect(parseContentDispositionFileName("attachment; filename*=UTF-8''%E0%A4%A; filename=\"valid.bin\"")).toBe("valid.bin");
  expect(parseContentDispositionFileName("inline; filename=\"../../secret/doc.pdf\"")).toBe("doc.pdf");
  expect(parseContentDispositionFileName("attachment; filename=\"C:\\temp\\notes\x00.txt\"")).toBe("notes.txt");
  expect(parseContentDispositionFileName("attachment; filename=\"..\"")).toBeNull();
  expect(parseContentDispositionFileName("attachment")).toBeNull();
  expect(parseContentDispositionFileName(null)).toBeNull();
  expect(normalizeMimeType("Text/HTML; charset=utf-8")).toBe("text/html");
  expect(normalizeMimeType(null)).toBe("");
});

it("flags non-2xx status and HTML responses with clear warnings without guessing on normal documents", () =>
{
  expect(downloadWarning(200, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBeUndefined();
  expect(downloadWarning(200, "application/pdf")).toBeUndefined();
  expect(downloadWarning(200, "text/html")).toContain("text/html");
  expect(downloadWarning(401, "text/html")).toContain("HTTP 401");
  expect(downloadWarning(401, "text/html")).toContain("text/html");
  expect(downloadWarning(404, "application/json")).toContain("HTTP 404");
});

it("downloads a file from an approved origin and returns metadata separately from binary bytes", async () =>
{
  await approve("https://docs.example");
  const payload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02, 0x03]);
  const injected: PageDownloadPageResult = {
    kind: "ok",
    finalUrl: "https://docs.example/files/report.docx",
    status: 200,
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document; charset=binary",
    contentDisposition: "attachment; filename=\"fallback.docx\"; filename*=UTF-8''Zpr%C3%A1va.docx",
    bytes: payload.length,
    data: payload.toString("base64"),
  };
  vi.mocked(chrome.scripting.executeScript).mockResolvedValueOnce([{ result: injected }] as never);

  const result = await pageDownload.run({ tabId: 7, url: "https://docs.example/_layouts/15/download.aspx?id=1" });
  expect(result).toEqual({
    ok: true,
    value: {
      url: "https://docs.example/_layouts/15/download.aspx?id=1",
      finalUrl: "https://docs.example/files/report.docx",
      status: 200,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      fileName: "Zpráva.docx",
      bytes: payload.length,
    },
    file: { data: payload.toString("base64") },
  });
  expect(chrome.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({
    target: { tabId: 7, frameIds: [0] },
    world: "ISOLATED",
    func: pageDownloadPage,
  }));
});

it("reports non-2xx and HTML responses with warning metadata", async () =>
{
  await approve("https://docs.example");
  const html = Buffer.from("<html><body>Sign in</body></html>", "utf8");
  vi.mocked(chrome.scripting.executeScript).mockResolvedValueOnce([{
    result: {
      kind: "ok",
      finalUrl: "https://docs.example/login",
      status: 200,
      contentType: "text/html; charset=utf-8",
      contentDisposition: null,
      bytes: html.length,
      data: html.toString("base64"),
    } satisfies PageDownloadPageResult,
  }] as never);

  const result = await pageDownload.run({ tabId: 7, url: "https://docs.example/file.docx" });
  expect(result.ok).toBe(true);
  if (result.ok)
  {
    const value = result.value as { status: number; mimeType: string; fileName: string | null; bytes: number; warning?: string };
    expect(value).toMatchObject({ status: 200, mimeType: "text/html", fileName: null, bytes: html.length });
    expect(value.warning).toContain("text/html");
  }
});

it("refuses unapproved origins, cross-origin URLs against the tab, and invalid arguments", async () =>
{
  await approve("https://docs.example");
  await approve("https://other.example");

  expect(await pageDownload.run({ tabId: 9, url: "https://unapproved.example/file.pdf" })).toMatchObject({ code: "permission_missing" });
  expect(await pageDownload.run({ tabId: 7, url: "https://unapproved.example/file.pdf" })).toMatchObject({ code: "permission_missing" });
  expect(await pageDownload.run({ tabId: 7, url: "https://other.example/file.pdf" })).toMatchObject({ code: "tool_args_invalid" });
  expect(await pageDownload.run({ tabId: 7, url: "javascript:alert(1)" })).toMatchObject({ code: "tool_args_invalid" });
  expect(await pageDownload.run({ tabId: 7, url: "https://user:pass@docs.example/file.pdf" })).toMatchObject({ code: "tool_args_invalid" });
  expect(await pageDownload.run({ url: "https://docs.example/file.pdf" })).toMatchObject({ code: "tool_args_invalid" });
  expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
});

it("refuses redirects to an unapproved origin and grants revoked mid-download", async () =>
{
  await approve("https://docs.example");
  vi.mocked(chrome.scripting.executeScript).mockResolvedValueOnce([{
    result: { kind: "redirect_denied", finalOrigin: "https://login.example", finalUrl: "https://login.example/auth" } satisfies PageDownloadPageResult,
  }] as never);
  const redirected = await pageDownload.run({ tabId: 7, url: "https://docs.example/file.docx" });
  expect(redirected.ok).toBe(false);
  if (!redirected.ok)
  {
    expect(redirected.code).toBe("permission_missing");
    expect(redirected.message).toContain("https://login.example");
  }

  // Defense in depth: even if an unapproved finalUrl somehow came back, background discards the body.
  vi.mocked(chrome.scripting.executeScript).mockResolvedValueOnce([{
    result: { kind: "ok", finalUrl: "https://unapproved.example/leak.bin", status: 200, contentType: "application/octet-stream",
      contentDisposition: null, bytes: 4, data: "QUJDRA==" } satisfies PageDownloadPageResult,
  }] as never);
  const revoked = await pageDownload.run({ tabId: 7, url: "https://docs.example/file.docx" });
  expect(revoked).toMatchObject({ code: "permission_missing" });
  expect(revoked).not.toHaveProperty("file");
});

it("refuses files over the 25 MB limit with result_too_large", async () =>
{
  await approve("https://docs.example");
  vi.mocked(chrome.scripting.executeScript).mockResolvedValueOnce([{
    result: { kind: "too_large", bytes: maxFileBytes + 1 } satisfies PageDownloadPageResult,
  }] as never);
  const result = await pageDownload.run({ tabId: 7, url: "https://docs.example/huge.bin" });
  expect(result).toMatchObject({ ok: false, code: "result_too_large" });
  expect(result).not.toHaveProperty("file");
});

it("in-page script checks origin, cancels redirects to unapproved origins, enforces the byte cap and encodes > 1 MiB bodies", async () =>
{
  vi.stubGlobal("location", { origin: "https://docs.example" });

  // Redirect to an unapproved origin cancels the body stream without reading it.
  const cancelRedirect = vi.fn(() => Promise.resolve());
  const fetchMock = vi.fn<() => Promise<unknown>>(() => Promise.resolve({
    type: "cors",
    url: "https://unapproved.example/login",
    status: 200,
    headers: new Headers({ "content-type": "text/html" }),
    body: { cancel: cancelRedirect, getReader: vi.fn() },
  }));
  vi.stubGlobal("fetch", fetchMock);
  expect(await pageDownloadPage("https://docs.example/doc.docx", "https://docs.example", ["https://docs.example"], 1024, 5000))
    .toEqual({ kind: "redirect_denied", finalOrigin: "https://unapproved.example", finalUrl: "https://unapproved.example/login" });
  expect(cancelRedirect).toHaveBeenCalledTimes(1);

  // Declared Content-Length above cap cancels immediately.
  const cancelLarge = vi.fn(() => Promise.resolve());
  fetchMock.mockResolvedValueOnce({
    type: "basic",
    url: "https://docs.example/huge.bin",
    status: 200,
    headers: new Headers({ "content-length": "2000" }),
    body: { cancel: cancelLarge, getReader: vi.fn() },
  });
  expect(await pageDownloadPage("https://docs.example/huge.bin", "https://docs.example", ["https://docs.example"], 1024, 5000))
    .toEqual({ kind: "too_large", bytes: 2000 });
  expect(cancelLarge).toHaveBeenCalledTimes(1);

  // Streaming body exceeding cap mid-stream cancels the reader.
  const cancelStream = vi.fn(() => Promise.resolve());
  const chunks = [new Uint8Array(600), new Uint8Array(600)];
  let chunkIndex = 0;
  fetchMock.mockResolvedValueOnce({
    type: "basic",
    url: "https://docs.example/stream.bin",
    status: 200,
    headers: new Headers(),
    body: {
      cancel: vi.fn(),
      getReader: () => ({
        read: () => Promise.resolve(chunkIndex < chunks.length ? { done: false, value: chunks[chunkIndex++] } : { done: true, value: undefined }),
        cancel: cancelStream,
      }),
    },
  });
  expect(await pageDownloadPage("https://docs.example/stream.bin", "https://docs.example", ["https://docs.example"], 1024, 5000))
    .toEqual({ kind: "too_large", bytes: 1200 });
  expect(cancelStream).toHaveBeenCalledTimes(1);

  // Body larger than 1 MiB (not divisible by 3) encodes cleanly across slices and decodes bit-for-bit identically.
  const large = new Uint8Array(1_100_005);
  for (let i = 0; i < large.length; i++)
    large[i] = (i * 31 + 7) & 0xff;
  const parts = [large.subarray(0, 400_001), large.subarray(400_001, 800_003), large.subarray(800_003)];
  let partIndex = 0;
  fetchMock.mockResolvedValueOnce({
    type: "basic",
    url: "https://docs.example/big.docx",
    status: 200,
    headers: new Headers({ "content-type": "application/octet-stream", "content-disposition": "attachment; filename=\"big.docx\"" }),
    body: {
      cancel: vi.fn(),
      getReader: () => ({
        read: () => Promise.resolve(partIndex < parts.length ? { done: false, value: parts[partIndex++] } : { done: true, value: undefined }),
        cancel: vi.fn(() => Promise.resolve()),
      }),
    },
  });
  const ok = await pageDownloadPage("https://docs.example/big.docx", "https://docs.example", ["https://docs.example"], maxFileBytes, 5000);
  expect(ok.kind).toBe("ok");
  if (ok.kind === "ok")
  {
    expect(ok.bytes).toBe(large.length);
    expect(Buffer.from(ok.data, "base64").equals(Buffer.from(large))).toBe(true);
  }
  expect(fetchMock).toHaveBeenLastCalledWith("https://docs.example/big.docx", expect.objectContaining({
    method: "GET",
    credentials: "include",
    redirect: "follow",
    cache: "no-store",
  }));
});
