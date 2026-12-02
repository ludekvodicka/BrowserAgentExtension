import { base64ByteLength, isRecord, maxFileBytes } from "../../../../shared/protocol.ts";
import type { BrowserTool, ToolFailure, ToolResult } from "../browserTool.ts";
import { pageDownloadPage } from "./pageDownloadPage.ts";
import { busy, integer, invalid, missing, tabFor, unknownArgument } from "./pageTools.ts";
import { siteAccess, webOrigin } from "./siteAccess.ts";

const downloadTimeoutMs = 25_000;

function sanitizeFileName(raw: string): string | null
{
  const leaf = raw.split(/[/\\]/).pop() ?? "";
  let cleaned = "";
  for (const char of leaf)
  {
    const code = char.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f)
      cleaned += char;
  }
  const trimmed = cleaned.trim().slice(0, 255);
  if (!trimmed || trimmed === "." || trimmed === "..")
    return null;
  return trimmed;
}

function splitDispositionParams(header: string): string[]
{
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const char of header)
  {
    if (escaped)
    {
      current += char;
      escaped = false;
    }
    else if (inQuotes && char === "\\")
    {
      current += char;
      escaped = true;
    }
    else if (char === "\"")
    {
      current += char;
      inQuotes = !inQuotes;
    }
    else if (!inQuotes && char === ";")
    {
      parts.push(current);
      current = "";
    }
    else current += char;
  }
  parts.push(current);
  return parts.slice(1);
}

function decodeRfc5987(raw: string): string | null
{
  const unquoted = raw.startsWith("\"") && raw.endsWith("\"") && raw.length >= 2 ? raw.slice(1, -1) : raw;
  const match = /^([^']*)'[^']*'(.*)$/.exec(unquoted);
  if (!match)
    return null;
  const charset = match[1].trim().toLowerCase();
  const encoded = match[2];
  if (charset === "utf-8" || charset === "utf8")
  {
    try
    {
      return decodeURIComponent(encoded);
    }
    catch
    {
      return null;
    }
  }
  else if (charset === "iso-8859-1" || charset === "latin1")
    return encoded.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  else return null;
}

export function parseContentDispositionFileName(header: string | null): string | null
{
  if (!header)
    return null;
  let extended: string | null = null;
  let plain: string | null = null;
  for (const part of splitDispositionParams(header))
  {
    const equals = part.indexOf("=");
    if (equals < 0)
      continue;
    const key = part.slice(0, equals).trim().toLowerCase();
    const value = part.slice(equals + 1).trim();
    if (!value)
      continue;
    if (key === "filename*")
    {
      const decoded = decodeRfc5987(value);
      const safe = decoded === null ? null : sanitizeFileName(decoded);
      if (safe)
        extended = safe;
    }
    else if (key === "filename")
    {
      const unquoted = value.startsWith("\"") && value.endsWith("\"") && value.length >= 2
        ? value.slice(1, -1).replace(/\\([\\"])/g, "$1") : value;
      const safe = sanitizeFileName(unquoted);
      if (safe)
        plain = safe;
    }
  }
  return extended ?? plain;
}

export function normalizeMimeType(header: string | null): string
{
  if (!header)
    return "";
  return header.split(";")[0].trim().toLowerCase();
}

export function downloadWarning(status: number, mimeType: string): string | undefined
{
  const non2xx = status < 200 || status >= 300;
  const html = mimeType === "text/html" || mimeType === "application/xhtml+xml";
  if (non2xx && html)
    return `HTTP ${status} response with ${mimeType} content. This is likely an error or sign-in page, not the requested file.`;
  if (non2xx)
    return `HTTP ${status} response (non-2xx). This may be an error response rather than the requested file.`;
  if (html)
    return `Response has MIME type ${mimeType}. If you expected a document or binary file, check whether the site returned a sign-in or error page.`;
  return undefined;
}

async function resolveDownloadTarget(args: unknown): Promise<{ tabId: number; url: string; origin: string } | ToolFailure>
{
  const usage = "page.download takes {tabId, url} with a tabId from page.tabs and an http(s) url without credentials. Use CLI --out <file>.";
  const refused = isRecord(args) ? unknownArgument(args, ["tabId", "url"], usage) : invalid(usage);
  if (refused)
    return refused;
  if (!isRecord(args) || !integer(args.tabId) || typeof args.url !== "string" || !args.url || args.url.length > 8000)
    return invalid(usage);
  const urlOrigin = webOrigin(args.url);
  if (!urlOrigin)
    return invalid("url must be an absolute http(s) URL without credentials.");
  const urlRefused = await siteAccess.check(urlOrigin);
  if (urlRefused)
    return urlRefused;
  const selected = await tabFor(args);
  if ("ok" in selected)
    return selected;
  if (urlOrigin !== selected.origin)
    return invalid(`The download URL origin (${urlOrigin}) differs from the tab's origin (${selected.origin}). Pass a tabId open on ${urlOrigin}.`);
  return { tabId: selected.tab.id!, url: args.url, origin: selected.origin };
}

async function checkDownloadAccess(args: unknown): Promise<ToolFailure | void>
{
  const target = await resolveDownloadTarget(args);
  if ("ok" in target)
    return target;
}

async function runDownload(args: unknown): Promise<ToolResult>
{
  const target = await resolveDownloadTarget(args);
  if ("ok" in target)
    return target;
  const { tabId, url, origin } = target;
  if (busy.has(tabId))
    return missing("Another page operation is running in this tab. Wait for its result before retrying.");
  busy.add(tabId);
  try
  {
    const allowedOrigins = await siteAccess.allowed();
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: "ISOLATED",
      func: pageDownloadPage,
      args: [url, origin, allowedOrigins, maxFileBytes, downloadTimeoutMs],
    });
    const result = injection?.result;
    if (!result)
      return missing("The page changed during the download. Inspect the tab and retry.");
    switch (result.kind)
    {
      case "origin_mismatch":
        return missing("The tab navigated to a different origin before the download started. Inspect the tab and retry.");
      case "redirect_denied":
        return { ok: false, code: "permission_missing", message: result.finalOrigin
          ? `The download redirected to ${result.finalOrigin}, which is not an approved Page control site. Request access with page.requestAccess for ${result.finalOrigin} first.`
          : "The download redirected to a site that is not approved. The response was discarded." };
      case "too_large":
        return { ok: false, code: "result_too_large", message: "The file exceeds the 25 MB download limit and was not written." };
      case "timeout":
        return missing("The download did not finish within 25 seconds.");
      case "network_error":
        return { ok: false, code: "extension_error", message: "The download request failed (network error or a cross-origin redirect blocked by CORS, such as a sign-in redirect). Check that the tab is signed in and the URL stays on an approved origin." };
      case "ok": {
        if (result.bytes > maxFileBytes || base64ByteLength(result.data) > maxFileBytes)
          return { ok: false, code: "result_too_large", message: "The file exceeds the 25 MB download limit and was not written." };
        const finalOrigin = webOrigin(result.finalUrl);
        if (!finalOrigin)
          return { ok: false, code: "permission_missing", message: "The download ended at an unapproved URL. The response was discarded." };
        const originRefused = await siteAccess.check(origin);
        if (originRefused)
          return originRefused;
        if (finalOrigin !== origin)
        {
          const finalRefused = await siteAccess.check(finalOrigin);
          if (finalRefused)
            return finalRefused;
        }
        const mimeType = normalizeMimeType(result.contentType);
        const fileName = parseContentDispositionFileName(result.contentDisposition);
        const warning = downloadWarning(result.status, mimeType);
        return {
          ok: true,
          value: {
            url: url.slice(0, 2000),
            finalUrl: result.finalUrl.slice(0, 2000),
            status: result.status,
            mimeType,
            fileName,
            bytes: result.bytes,
            ...(warning ? { warning } : {}),
          },
          file: { data: result.data },
        };
      }
      default: throw new Error("Unknown download result.");
    }
  }
  catch
  {
    return missing("The page or its permission changed, or scripting is unavailable. Inspect the tab before retrying.");
  }
  finally
  {
    busy.delete(tabId);
  }
}

export const pageDownload: BrowserTool = {
  id: "page.download",
  section: "page",
  group: "control",
  title: "Download a file from an approved site (file only)",
  hosts: [],
  sensitive: true,
  checkAccess: checkDownloadAccess,
  run: runDownload,
};
