// Reads the unsubscribe information of one raw message (RFC 5322 text as Gmail's "Show original" gives it): the List-Unsubscribe
// targets (RFC 2369), whether the sender offers the one-click POST of RFC 8058 with a DKIM signature that Gmail checked, and the
// unsubscribe links of the message body. The service worker has no DOMParser, so the body's HTML is read with patterns.

export type MailtoTarget = { address: string; subject: string | null; body: string | null; url: string };
export type BodyLink = { url: string; text: string };
export type OneClick = { offered: boolean; signed: boolean; signer: string | null; url: string | null };
export type UnsubscribeInfo = {
  from: string | null; subject: string | null; date: string | null;
  listUnsubscribe: { mailto: MailtoTarget[]; https: string[]; other: string[] } | null;
  oneClick: OneClick; bodyLinks: BodyLink[];
};
type Header = { name: string; value: string };

const maxLinks = 10;
const maxText = 200;
// Words of unsubscribe links and their neighbours in the languages the user's mail arrives in, plus the usual English variants.
const unsubscribeWords = new RegExp(["unsubscri", "\\bunsub\\b", "opt[\\s_-]?out", "odhl[aá][sš]", "zru[sš]it\\s+odb[eě]r", "odhl[aá]sit", "abbestell", "abmeld",
  "d[ée]sabonn", "d[ée]sinscri", "darse de baja", "disiscri", "uitschrijv", "afmeld", "wypisz", "leiratkoz",
  "e-?mail preferences", "subscription preferences", "manage (your )?(e-?mail )?(subscriptions?|preferences)"].join("|"), "i");

// Header block and body, split at the first empty line; header lines folded per RFC 5322 are joined.
export function splitMessage(raw: string): { headers: Header[]; body: string }
{
  const match = /(^|\r?\n)\r?\n/.exec(raw);
  const head = match ? raw.slice(0, match.index) : raw;
  const body = match ? raw.slice(match.index + match[0].length) : "";
  const headers: Header[] = [];
  for (const line of head.split(/\r?\n/))
  {
    if (/^[ \t]/.test(line) && headers.length)
      headers[headers.length - 1].value += ` ${line.trim()}`;
    else
    {
      const colon = line.indexOf(":");
      if (colon > 0)
        headers.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() });
    }
  }
  return { headers, body };
}

const headerValue = (headers: Header[], name: string) => headers.find(header => header.name === name)?.value ?? null;

function decodeBytes(bytes: Uint8Array, charset: string): string
{
  try
  {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  }
  catch
  {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

const latin1Bytes = (text: string) => Uint8Array.from(text, char => char.charCodeAt(0) & 0xff);

function quotedPrintable(text: string, charset: string): string
{
  const joined = text.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let index = 0; index < joined.length; index++)
  {
    const hex = joined[index] === "=" ? joined.slice(index + 1, index + 3) : "";
    if (/^[0-9a-f]{2}$/i.test(hex))
    {
      bytes.push(parseInt(hex, 16));
      index += 2;
    }
    else
    {
      const code = joined.charCodeAt(index);
      // A character outside Latin-1 means the text was never encoded; keep it as UTF-8.
      bytes.push(...(code < 256 ? [code] : new TextEncoder().encode(joined[index])));
    }
  }
  return decodeBytes(Uint8Array.from(bytes), charset);
}

function base64(text: string, charset: string): string
{
  try
  {
    return decodeBytes(latin1Bytes(atob(text.replace(/[^A-Za-z0-9+/=]/g, ""))), charset);
  }
  catch
  {
    return "";
  }
}

// RFC 2047 encoded words in a header (=?charset?B|Q?text?=); white space between two encoded words is dropped.
export function decodeHeader(value: string): string
{
  return value.replace(/(=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)\s+(?==\?)/g, "$1").replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g, (_, charset: string, kind: string, text: string) =>
    kind.toUpperCase() === "B" ? base64(text, charset) : quotedPrintable(text.replace(/_/g, " "), charset));
}

// A header's value and its parameters, such as Content-Type: text/html; charset="utf-8".
function parameters(value: string): { value: string; params: Record<string, string> }
{
  const [first, ...rest] = value.split(";");
  const params: Record<string, string> = {};
  for (const part of rest)
  {
    const equals = part.indexOf("=");
    if (equals > 0)
      params[part.slice(0, equals).trim().toLowerCase()] = part.slice(equals + 1).trim().replace(/^"(.*)"$/, "$1");
  }
  return { value: first.trim().toLowerCase(), params };
}

type TextPart = { type: "text/html" | "text/plain"; text: string };

// The text parts of a MIME entity, multipart ones walked to a depth of 8.
function textParts(headers: Header[], body: string, depth = 0): TextPart[]
{
  const type = parameters(headerValue(headers, "content-type") ?? "text/plain");
  if (type.value.startsWith("multipart/") && type.params.boundary && depth < 8)
  {
    const lines = body.split(/\r?\n/);
    const parts: string[][] = [];
    let current: string[] | null = null;
    for (const line of lines)
    {
      const trimmed = line.trimEnd();
      if (trimmed === `--${type.params.boundary}--`)
        break;
      if (trimmed === `--${type.params.boundary}`)
        parts.push(current = []);
      else
        current?.push(line);
    }
    return parts.flatMap(part =>
    {
      const inner = splitMessage(part.join("\n"));
      return textParts(inner.headers, inner.body, depth + 1);
    });
  }
  if (type.value !== "text/html" && type.value !== "text/plain")
    return [];
  const encoding = (headerValue(headers, "content-transfer-encoding") ?? "").toLowerCase();
  const charset = type.params.charset ?? "utf-8";
  const text = encoding === "quoted-printable" ? quotedPrintable(body, charset) : encoding === "base64" ? base64(body, charset) : body;
  return [{ type: type.value, text }];
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
const decodeEntities = (text: string) => text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (whole, name: string) =>
{
  const lower = name.toLowerCase();
  const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : lower.startsWith("#") ? parseInt(lower.slice(1), 10) : NaN;
  return Number.isFinite(code) ? (code <= 0x10ffff ? String.fromCodePoint(code) : whole) : entities[lower] ?? whole;
});
const shortText = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, maxText);
const webUrl = (url: string) => /^https?:\/\/[^\s]+$/i.test(url) ? url : null;

function htmlLinks(html: string): BodyLink[]
{
  const links: BodyLink[] = [];
  for (const [, attributes, inner] of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi))
  {
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes);
    const url = href ? webUrl(decodeEntities((href[1] ?? href[2] ?? href[3]).trim())) : null;
    const text = shortText(decodeEntities(inner.replace(/<[^>]*>/g, " ")));
    const title = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
    if (url && (unsubscribeWords.test(text) || unsubscribeWords.test(url) || (title && unsubscribeWords.test(title[1] ?? title[2]))))
      links.push({ url, text });
  }
  return links;
}

// A plain-text link counts when it, its line or the line above names unsubscribing.
function plainLinks(text: string): BodyLink[]
{
  const lines = text.split(/\r?\n/);
  return lines.flatMap((line, index) => [...line.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)].map(match => match[0])
    .filter(url => unsubscribeWords.test(url) || unsubscribeWords.test(line) || unsubscribeWords.test(lines[index - 1] ?? ""))
    .map(url => ({ url, text: shortText(line.replace(url, "")) || shortText(lines[index - 1] ?? "") })));
}

function mailto(url: string): MailtoTarget
{
  const [target, query = ""] = url.slice("mailto:".length).split("?");
  const decode = (text: string) =>
  {
    try { return decodeURIComponent(text); }
    catch { return text; }
  };
  const field = (name: string) =>
  {
    const pair = query.split("&").find(item => item.split("=")[0].toLowerCase() === name);
    return pair === undefined ? null : decode(pair.slice(pair.indexOf("=") + 1));
  };
  return { address: decode(target), subject: field("subject"), body: field("body"), url };
}

// The tags of a DKIM-Signature header: d, s and the signed header names of h, in lower case.
function dkimSignature(value: string): { domain: string; selector: string; signed: string[] }
{
  const tags = new Map(value.replace(/\s+/g, "").split(";").map(tag => [tag.slice(0, tag.indexOf("=")).toLowerCase(), tag.slice(tag.indexOf("=") + 1)] as const));
  return { domain: (tags.get("d") ?? "").toLowerCase(), selector: (tags.get("s") ?? "").toLowerCase(),
    signed: (tags.get("h") ?? "").toLowerCase().split(":").filter(Boolean) };
}

// The DKIM results of Gmail's own Authentication-Results header, the top one from mx.google.com: a sender can write such a header
// lower in its message, but Gmail adds its own above all others.
function gmailDkimPasses(headers: Header[]): { domain: string; selector: string | null }[]
{
  const results = headers.find(header => header.name === "authentication-results" && /^mx\.google\.com\s*;/i.test(header.value));
  if (!results)
    return [];
  return results.value.split(";").map(part => part.trim()).filter(part => /^dkim=pass\b/i.test(part)).map(part =>
  {
    const domain = /\bheader\.d=([^\s;]+)/i.exec(part)?.[1] ?? /\bheader\.i=[^\s@;]*@([^\s;]+)/i.exec(part)?.[1] ?? "";
    return { domain: domain.toLowerCase(), selector: /\bheader\.s=([^\s;]+)/i.exec(part)?.[1].toLowerCase() ?? null };
  });
}

// RFC 8058: one click needs an https target, "List-Unsubscribe-Post: List-Unsubscribe=One-Click", and a valid DKIM signature that
// covers both headers. Gmail's check of the signature is taken from its Authentication-Results.
function oneClick(headers: Header[], https: string[]): OneClick
{
  const offered = https.length > 0 && headerValue(headers, "list-unsubscribe-post")?.replace(/\s+/g, "") === "List-Unsubscribe=One-Click";
  const passes = gmailDkimPasses(headers);
  const signer = headers.filter(header => header.name === "dkim-signature").map(header => dkimSignature(header.value))
    .find(signature => signature.domain && ["list-unsubscribe", "list-unsubscribe-post"].every(name => signature.signed.includes(name))
      && passes.some(pass => (pass.domain === signature.domain || pass.domain.endsWith(`.${signature.domain}`)) && (pass.selector === null || pass.selector === signature.selector)));
  return { offered, signed: offered && !!signer, signer: offered ? signer?.domain ?? null : null, url: offered ? https[0] : null };
}

export function unsubscribeInfo(raw: string): UnsubscribeInfo
{
  // <pre> drops a leading line break, and a blank first line would read as a message without headers.
  const { headers, body } = splitMessage(raw.trimStart());
  const list = headerValue(headers, "list-unsubscribe");
  const targets = list === null ? [] : [...list.matchAll(/<([^>]*)>/g)].map(match => match[1].replace(/\s+/g, ""));
  const listUnsubscribe = list === null ? null : {
    mailto: targets.filter(url => /^mailto:/i.test(url)).map(mailto),
    https: targets.filter(url => /^https:\/\//i.test(url)),
    other: targets.filter(url => !/^(mailto:|https:\/\/)/i.test(url)) };
  const links = new Map<string, BodyLink>();
  for (const part of textParts(headers, body))
    for (const link of part.type === "text/html" ? htmlLinks(part.text) : plainLinks(part.text))
      if (!links.has(link.url) && links.size < maxLinks)
        links.set(link.url, link);
  const decoded = (name: string) =>
  {
    const value = headerValue(headers, name);
    return value === null ? null : decodeHeader(value);
  };
  return { from: decoded("from"), subject: decoded("subject"), date: headerValue(headers, "date"), listUnsubscribe,
    oneClick: oneClick(headers, listUnsubscribe?.https ?? []), bodyLinks: [...links.values()] };
}
