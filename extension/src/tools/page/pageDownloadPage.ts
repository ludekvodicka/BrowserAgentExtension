export type PageDownloadPageResult =
  | { kind: "ok"; finalUrl: string; status: number; contentType: string | null; contentDisposition: string | null; bytes: number; data: string }
  | { kind: "too_large"; bytes: number }
  | { kind: "origin_mismatch"; origin: string }
  | { kind: "redirect_denied"; finalOrigin: string | null; finalUrl: string }
  | { kind: "timeout" }
  | { kind: "network_error" };

// Runs in the tab's isolated world so same-origin session cookies are included even when third-party cookies are blocked.
export async function pageDownloadPage(url: string, expectedOrigin: string, allowedOrigins: string[],
  maxBytes: number, timeoutMs: number): Promise<PageDownloadPageResult>
  {
  const originOf = (value: string): string | null =>
  {
    try
    {
      const parsed = new URL(value);
      return (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password ? parsed.origin : null;
    }
    catch
    {
      return null;
    }
  };
  const readBytes = async (response: Response): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; bytes: number }> =>
  {
    if (!response.body)
    {
      const bytes = new Uint8Array(await response.arrayBuffer());
      return bytes.byteLength > maxBytes ? { ok: false, bytes: bytes.byteLength } : { ok: true, bytes };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true)
    {
      const next = await reader.read();
      if (next.done)
        break;
      if (!next.value)
        continue;
      total += next.value.byteLength;
      if (total > maxBytes)
      {
        await reader.cancel().catch(() => {});
        return { ok: false, bytes: total };
      }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(total);
    let cursor = 0;
    for (const chunk of chunks)
    {
      bytes.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    return { ok: true, bytes };
  };
  const toBase64 = (bytes: Uint8Array): string =>
  {
    // Encode in slices divisible by 3 so only the last slice carries base64 padding.
    const parts: string[] = [];
    const step = 12_288;
    for (let offset = 0; offset < bytes.length; offset += step)
    {
      const slice = bytes.subarray(offset, Math.min(offset + step, bytes.length));
      parts.push(btoa(String.fromCharCode(...slice)));
    }
    return parts.join("");
  };

  if (location.origin !== expectedOrigin || originOf(url) !== expectedOrigin)
    return { kind: "origin_mismatch", origin: location.origin };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try
  {
    const response = await fetch(url, { method: "GET", credentials: "include", redirect: "follow", cache: "no-store", signal: controller.signal });
    if (response.type === "opaque" || response.type === "opaqueredirect")
    {
      void response.body?.cancel();
      return { kind: "redirect_denied", finalOrigin: null, finalUrl: "" };
    }
    const finalUrl = response.url || url;
    const finalOrigin = originOf(finalUrl);
    if (!finalOrigin || !allowedOrigins.includes(finalOrigin))
    {
      void response.body?.cancel();
      return { kind: "redirect_denied", finalOrigin, finalUrl: finalUrl.slice(0, 2000) };
    }

    const declared = response.headers.get("content-length");
    if (declared !== null && /^\d+$/.test(declared.trim()))
    {
      const length = Number(declared.trim());
      if (length > maxBytes)
      {
        void response.body?.cancel();
        return { kind: "too_large", bytes: length };
      }
    }

    const body = await readBytes(response);
    if (!body.ok)
      return { kind: "too_large", bytes: body.bytes };

    return {
      kind: "ok",
      finalUrl,
      status: response.status,
      contentType: response.headers.get("content-type"),
      contentDisposition: response.headers.get("content-disposition"),
      bytes: body.bytes.length,
      data: toBase64(body.bytes),
    };
  }
  catch
  {
    return controller.signal.aborted ? { kind: "timeout" } : { kind: "network_error" };
  }
  finally
  {
    clearTimeout(timer);
  }
}
