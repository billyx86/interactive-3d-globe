import { createFileRoute } from "@tanstack/react-router";
import { isBlockedHostname } from "@/lib/ssrf";

/**
 * Same-origin CORS proxy for RSS feeds (#7, #15, #17, #20).
 *
 * The client's proxy chain (`src/data/news.ts`) tries this route first —
 * same origin, no third-party rate limits — before falling back to public
 * CORS proxies. Server-side, fetches run without browser CORS restrictions,
 * so feeds that blocked the old public-proxy User-Agent work here.
 *
 * Security model:
 *  - only `?url=` (absolute http/https) is served, max 2048 chars
 *  - SSRF guard (`src/lib/ssrf.ts`, #17): string deny-list + DNS resolution of
 *    every A/AAAA record, blocking private/loopback/link-local/metadata ranges
 *    (including trailing-dot and IPv4-mapped IPv6 forms)
 *  - 20 s fetch budget, 4 MB response cap enforced while streaming chunks (#20)
 *  - response is passed through untouched (feeds are public XML/HTML)
 */
const MAX_URL_LEN = 2048;
const FETCH_TIMEOUT_MS = 20_000;
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

export type ReadBodyResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: "too-large" };

/**
 * Read a Fetch `Response` body incrementally with a hard byte ceiling (#20).
 *
 * Streams chunks via `response.body.getReader()` instead of buffering with
 * `arrayBuffer()`. The moment the declared `Content-Length` or accumulated
 * chunk size exceeds `maxBytes`, `onAbort` is invoked (to abort the upstream
 * fetch), the stream/reader is cancelled, and `{ ok: false, reason: "too-large" }`
 * is returned immediately without retaining the offending chunk.
 *
 * Fallback for `response.body === null`: per the Fetch spec, `Response.body`
 * is `null` only for bodiless responses (e.g. 204/304 or `new Response(null)`).
 * Rather than calling unbounded `arrayBuffer()`, a `null` body is safely
 * treated as 0 bytes.
 */
export async function readResponseBodyWithLimit(
  res: Response,
  maxBytes: number = MAX_BODY_BYTES,
  onAbort?: () => void,
): Promise<ReadBodyResult> {
  const contentLengthHeader = res.headers.get("content-length")?.trim();
  if (contentLengthHeader && /^\d+$/.test(contentLengthHeader)) {
    const declaredBytes = Number(contentLengthHeader);
    if (declaredBytes > maxBytes) {
      onAbort?.();
      await res.body?.cancel("Upstream response too large").catch(() => {});
      return { ok: false, reason: "too-large" };
    }
  }

  // Per the Fetch spec, `res.body` is null only for bodiless responses
  // (e.g. 204/304 or `new Response(null)`). Returning an empty buffer avoids
  // ever falling back to unbounded `arrayBuffer()`.
  if (res.body === null) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        onAbort?.();
        await reader.cancel("Upstream response too large").catch(() => {});
        return { ok: false, reason: "too-large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  if (chunks.length === 1) {
    return { ok: true, bytes: chunks[0]! };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

export async function handleProxyRequest(request: Request): Promise<Response> {
  const target = new URL(request.url).searchParams.get("url") ?? "";
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return new Response("Invalid or missing ?url= parameter", { status: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return new Response("Only http(s) URLs are proxied", { status: 400 });
  }
  if (target.length > MAX_URL_LEN || (await isBlockedHostname(parsed.hostname))) {
    return new Response("URL not allowed", { status: 403 });
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new DOMException("Upstream fetch timed out", "TimeoutError")),
    FETCH_TIMEOUT_MS,
  );

  try {
    let res: Response;
    try {
      res = await fetch(parsed, {
        signal: controller.signal,
        headers: {
          // RSS publishers expect browser-like clients
          "user-agent":
            "Mozilla/5.0 (compatible; Orbital-Globe/1.0; +https://github.com/billyx86/interactive-3d-globe)",
          accept: "application/rss+xml, application/xml, text/xml, */*",
        },
      });
    } catch {
      return new Response("Upstream fetch failed", { status: 502 });
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return new Response(`Upstream responded ${res.status}`, { status: 502 });
    }

    let bodyResult: ReadBodyResult;
    try {
      bodyResult = await readResponseBodyWithLimit(res, MAX_BODY_BYTES, () =>
        controller.abort(),
      );
    } catch {
      controller.abort();
      return new Response("Upstream fetch failed", { status: 502 });
    }

    if (!bodyResult.ok) {
      return new Response("Upstream response too large", { status: 502 });
    }

    const contentType = res.headers.get("content-type") ?? "application/octet-stream";
    return new Response(Buffer.from(bodyResult.bytes), {
      status: 200,
      headers: {
        "content-type": contentType,
        // Short client-side cache keeps refreshes honest while trimming load
        "cache-control": "no-cache, max-age=0",
        "access-control-allow-origin": "*",
      },
    });
  } finally {
    clearTimeout(timeout);
  }
}

export const Route = createFileRoute("/api/proxy")({
  server: {
    handlers: {
      GET: ({ request }) => handleProxyRequest(request),
    },
  },
});
