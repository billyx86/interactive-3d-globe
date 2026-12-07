import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_BODY_BYTES,
  handleProxyRequest,
  readResponseBodyWithLimit,
} from "./proxy";

function makeChunkedStream(
  chunks: Uint8Array[],
  hooks?: { onPull?: (index: number) => void; onCancel?: () => void },
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      hooks?.onPull?.(index);
      controller.enqueue(chunks[index]!);
      index += 1;
    },
    cancel() {
      hooks?.onCancel?.();
    },
  });
}

describe("readResponseBodyWithLimit (issue #20)", () => {
  it("reassembles multi-chunk responses within the byte limit", async () => {
    const enc = new TextEncoder();
    const stream = makeChunkedStream([
      enc.encode("<rss>"),
      new Uint8Array(0),
      enc.encode("<channel/>"),
      enc.encode("</rss>"),
    ]);
    const res = new Response(stream);

    const result = await readResponseBodyWithLimit(res, 1024);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new TextDecoder().decode(result.bytes)).toBe("<rss><channel/></rss>");
    }
  });

  it("allows a response whose total size equals the exact limit", async () => {
    const stream = makeChunkedStream([
      new Uint8Array(50).fill(1),
      new Uint8Array(50).fill(2),
    ]);
    const res = new Response(stream);

    const result = await readResponseBodyWithLimit(res, 100);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bytes.byteLength).toBe(100);
      expect(result.bytes[0]).toBe(1);
      expect(result.bytes[99]).toBe(2);
    }
  });

  it("aborts and cancels immediately mid-stream when accumulated bytes exceed the limit", async () => {
    let pulls = 0;
    let cancelled = false;
    const onAbort = vi.fn();

    // Infinite generator: would OOM if buffered with arrayBuffer()
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(40).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = new Response(stream);

    // Limit is 100 bytes: chunk 1 (40), chunk 2 (80), chunk 3 (120 > 100) → abort immediately
    const result = await readResponseBodyWithLimit(res, 100, onAbort);
    expect(result).toEqual({ ok: false, reason: "too-large" });
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
    // Must stop right after the chunk that crossed the threshold (no runaway pulls).
    expect(pulls).toBeLessThanOrEqual(4);
  });

  it("fast-fails when Content-Length exceeds the limit without reading chunks", async () => {
    let pulls = 0;
    let cancelled = false;
    const onAbort = vi.fn();

    const stream = makeChunkedStream([new Uint8Array(10)], {
      onPull: () => {
        pulls += 1;
      },
      onCancel: () => {
        cancelled = true;
      },
    });
    const res = new Response(stream, {
      headers: { "content-length": "999999999" },
    });

    const result = await readResponseBodyWithLimit(res, 100, onAbort);
    expect(result).toEqual({ ok: false, reason: "too-large" });
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
    expect(pulls).toBe(0);
  });

  it("still enforces the streaming cap when Content-Length under-reports actual size", async () => {
    let cancelled = false;
    const onAbort = vi.fn();
    const stream = makeChunkedStream(
      [new Uint8Array(60), new Uint8Array(60), new Uint8Array(60)],
      {
        onCancel: () => {
          cancelled = true;
        },
      },
    );
    const res = new Response(stream, {
      headers: { "content-length": "50" },
    });

    const result = await readResponseBodyWithLimit(res, 100, onAbort);
    expect(result).toEqual({ ok: false, reason: "too-large" });
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
  });

  it("safely returns an empty buffer when response.body is null", async () => {
    const res = new Response(null, { status: 204 });
    expect(res.body).toBeNull();

    const result = await readResponseBodyWithLimit(res, 100);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bytes.byteLength).toBe(0);
    }
  });
});

describe("handleProxyRequest (issue #20)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns 400 on missing or non-http(s) ?url=", async () => {
    const missing = await handleProxyRequest(
      new Request("http://localhost:8080/api/proxy"),
    );
    expect(missing.status).toBe(400);

    const pathStyle = await handleProxyRequest(
      new Request("http://localhost:8080/api/proxy/https%3A%2F%2Fexample.com"),
    );
    expect(pathStyle.status).toBe(400);

    const ftp = await handleProxyRequest(
      new Request("http://localhost:8080/api/proxy?url=ftp%3A%2F%2Fexample.com%2Fa"),
    );
    expect(ftp.status).toBe(400);
  });

  it("preserves the SSRF 403 guard", async () => {
    const res = await handleProxyRequest(
      new Request("http://localhost:8080/api/proxy?url=http%3A%2F%2F127.0.0.1%2Fsecret"),
    );
    expect(res.status).toBe(403);
  });

  it("proxies a normal chunked upstream response with 200 and headers", async () => {
    const enc = new TextEncoder();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          makeChunkedStream([enc.encode("<rss>"), enc.encode("</rss>")]),
          {
            status: 200,
            headers: { "content-type": "application/rss+xml; charset=utf-8" },
          },
        ),
      ),
    );

    const res = await handleProxyRequest(
      new Request(
        "http://localhost:8080/api/proxy?url=https%3A%2F%2F93.184.216.34%2Ffeed.xml",
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.text()).toBe("<rss></rss>");
  });

  it("aborts the upstream fetch and returns 502 'Upstream response too large' once MAX_BODY_BYTES is exceeded", async () => {
    let fetchSignal: AbortSignal | undefined;
    let pulls = 0;
    let cancelled = false;
    const chunkSize = 1024 * 1024; // 1 MB per chunk

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        fetchSignal = init?.signal ?? undefined;
        // Stream would emit 100 MB (100 chunks) if not stopped at 4 MB
        const hugeStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            controller.enqueue(new Uint8Array(chunkSize));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(hugeStream, { status: 200 });
      }),
    );

    const res = await handleProxyRequest(
      new Request(
        "http://localhost:8080/api/proxy?url=https%3A%2F%2F93.184.216.34%2Fhuge.xml",
      ),
    );

    expect(res.status).toBe(502);
    expect(await res.text()).toBe("Upstream response too large");
    expect(fetchSignal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
    // 4 MB / 1 MB = 4 chunks allowed; 5th chunk crosses MAX_BODY_BYTES and stops immediately.
    expect(pulls).toBeLessThanOrEqual(MAX_BODY_BYTES / chunkSize + 2);
  });

  it("returns 502 'Upstream fetch failed' when the upstream stream errors mid-body", async () => {
    let fetchSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        fetchSignal = init?.signal ?? undefined;
        const failingStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(16));
          },
          pull(controller) {
            controller.error(new Error("connection reset"));
          },
        });
        return new Response(failingStream, { status: 200 });
      }),
    );

    const res = await handleProxyRequest(
      new Request(
        "http://localhost:8080/api/proxy?url=https%3A%2F%2F93.184.216.34%2Fflaky.xml",
      ),
    );

    expect(res.status).toBe(502);
    expect(await res.text()).toBe("Upstream fetch failed");
    expect(fetchSignal?.aborted).toBe(true);
  });
});
