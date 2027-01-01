import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FALLBACK_NEWS,
  configuredProxyStrategy,
  filterNewsForCity,
  parseRss,
  shouldRefreshNews,
  stripHtml,
  fetchWorldNews,
  type NewsItem,
} from "./news";

describe("stripHtml", () => {
  it("removes tags and collapses whitespace", () => {
    expect(stripHtml("  <b>Hello</b>   world  ")).toBe("Hello world");
  });

  it("decodes common entities", () => {
    expect(stripHtml("a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39;")).toBe(
      'a & b <c> "d" \'e\'',
    );
  });

  it("unwraps CDATA sections", () => {
    expect(stripHtml("<![CDATA[Summit begins in Geneva]]>")).toBe("Summit begins in Geneva");
  });
});

describe("parseRss", () => {
  const XML = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <item>
    <title><![CDATA[First <headline> story]]></title>
    <link>https://example.com/a</link>
    <description>&lt;b&gt;Summary one&lt;/b&gt;</description>
    <pubDate>Tue, 18 Aug 2026 10:00:00 GMT</pubDate>
  </item>
  <item>
    <title>Second story</title>
    <description>No link in this one</description>
  </item>
  <item>
    <description>Item without a title should be skipped</description>
  </item>
</channel></rss>`;

  it("extracts titles, links and summaries", () => {
    const items = parseRss(XML, "Test Source");
    expect(items).toHaveLength(2);
    // CDATA is unwrapped first, then any embedded tags are stripped
    expect(items[0]!.title).toBe("First story");
    expect(items[0]!.url).toBe("https://example.com/a");
    expect(items[0]!.source).toBe("Test Source");
    expect(items[0]!.publishedAt).toContain("2026");
  });

  it("skips items without a title", () => {
    const items = parseRss(XML, "Test Source");
    expect(items.every((i) => i.title.length > 0)).toBe(true);
  });

  it("caps output at 15 items", () => {
    const many = `<rss><channel>${"<item><title>t</title><link>https://e.com</link></item>".repeat(30)}</channel></rss>`;
    expect(parseRss(many, "S")).toHaveLength(15);
  });

  it("returns [] for non-RSS input", () => {
    expect(parseRss("<html><body>not a feed</body></html>", "S")).toEqual([]);
  });

  it("falls back to current time on unparseable pubDate without dropping items (#30)", () => {
    const feed = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <item>
    <title>Valid date story</title>
    <link>https://example.com/valid</link>
    <pubDate>Tue, 18 Aug 2026 10:00:00 GMT</pubDate>
  </item>
  <item>
    <title>Garbage date story</title>
    <link>https://example.com/bad</link>
    <pubDate>not-a-valid-date</pubDate>
  </item>
  <item>
    <title>Another valid story</title>
    <link>https://example.com/valid2</link>
    <pubDate>Wed, 19 Aug 2026 12:30:00 GMT</pubDate>
  </item>
</channel></rss>`;

    const before = Date.now();
    const items = parseRss(feed, "Test Source");
    const after = Date.now();

    expect(items).toHaveLength(3);
    expect(items[0]!.publishedAt).toBe("2026-08-18T10:00:00.000Z");
    expect(items[1]!.title).toBe("Garbage date story");
    const fallbackMs = Date.parse(items[1]!.publishedAt);
    expect(Number.isNaN(fallbackMs)).toBe(false);
    expect(fallbackMs).toBeGreaterThanOrEqual(before);
    expect(fallbackMs).toBeLessThanOrEqual(after);
    expect(items[2]!.publishedAt).toBe("2026-08-19T12:30:00.000Z");
  });

  it("falls back to current time when pubDate is missing or blank (#30)", () => {
    const feed = `<rss><channel>
      <item><title>No pubDate</title><link>https://example.com/none</link></item>
      <item><title>Blank pubDate</title><link>https://example.com/blank</link><pubDate>   </pubDate></item>
    </channel></rss>`;

    const before = Date.now();
    const items = parseRss(feed, "Test Source");
    const after = Date.now();

    expect(items).toHaveLength(2);
    for (const item of items) {
      const ms = Date.parse(item.publishedAt);
      expect(Number.isNaN(ms)).toBe(false);
      expect(ms).toBeGreaterThanOrEqual(before);
      expect(ms).toBeLessThanOrEqual(after);
    }
  });
});

describe("FALLBACK_NEWS", () => {
  it("items are well-formed", () => {
    for (const item of FALLBACK_NEWS) {
      expect(item.id.length).toBeGreaterThan(0);
      expect(item.title.length).toBeGreaterThan(0);
      expect(item.summary.length).toBeGreaterThan(0);
      expect(item.url).toMatch(/^https:\/\//);
      expect(Number.isNaN(Date.parse(item.publishedAt)), item.id).toBe(false);
    }
  });

  it("ids are unique", () => {
    const ids = FALLBACK_NEWS.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("filterNewsForCity", () => {
  const items: NewsItem[] = [
    { id: "1", title: "Tokyo rail line opens", summary: "Transit expansion", source: "S", url: "https://e.com", publishedAt: new Date().toISOString(), region: "tokyo" },
    { id: "2", title: "Markets rally in Asia", summary: "Nikkei hits high", source: "S", url: "https://e.com", publishedAt: new Date().toISOString(), region: "global" },
    { id: "3", title: "Weather front moves over Europe", summary: "Rain expected", source: "S", url: "https://e.com", publishedAt: new Date().toISOString(), region: "europe" },
  ];

  it("returns everything when there are no keywords", () => {
    expect(filterNewsForCity(items, [])).toHaveLength(items.length);
  });

  it("matches keywords across title, summary and region", () => {
    const matched = filterNewsForCity(items, ["tokyo", "nikkei"]);
    const ids = matched.map((n) => n.id);
    // Direct keyword hits: item 1 (tokyo) and item 2 (nikkei)
    expect(ids).toContain("1");
    expect(ids).toContain("2");
    // 2 matches < 3, so the rest are blended in to fill the feed
    expect(matched.length).toBe(items.length);
  });

  it("blends in extras when matches are scarce", () => {
    const matched = filterNewsForCity(items, ["tokyo"]);
    // 1 direct match (< 3) → blended with up to 6 extras
    expect(matched.length).toBeGreaterThan(1);
    expect(matched[0]!.id).toBe("1");
  });
});

describe("fetchWorldNews", () => {
  it("returns the fallback set when all feeds fail", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("offline"))));
    const { items, live } = await fetchWorldNews();
    expect(live).toBe(false);
    expect(items).toEqual(FALLBACK_NEWS);
    vi.unstubAllGlobals();
  });

  it("returns live items from a successful feed", async () => {
    const xml = `<rss><channel>${[0, 1, 2, 3].map((i) => `<item><title>Headline ${i}</title><link>https://e.com/n${i}</link><description>Body ${i}</description></item>`).join("")}</channel></rss>`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("allorigins")) {
          return { ok: true, text: async () => xml };
        }
        throw new Error("no proxy");
      }),
    );
    const { items, live } = await fetchWorldNews();
    expect(live).toBe(true);
    expect(items.length).toBeGreaterThanOrEqual(3);
    vi.unstubAllGlobals();
  });
});

describe("shouldRefreshNews", () => {
  const now = 1_000_000_000_000;

  it("refreshes when nothing has been loaded yet", () => {
    expect(shouldRefreshNews(null, false, now)).toBe(true);
  });

  it("does not refresh fresh live data", () => {
    expect(shouldRefreshNews(now - 4 * 60 * 1000, true, now)).toBe(false);
  });

  it("refreshes live data at or past the 5-minute cycle", () => {
    expect(shouldRefreshNews(now - 5 * 60 * 1000, true, now)).toBe(true);
  });

  it("does not refresh recent fallback data (still within retry window)", () => {
    expect(shouldRefreshNews(now - 10 * 60 * 1000, false, now)).toBe(false);
  });

  it("retries stale fallback data at or past the 15-minute window", () => {
    expect(shouldRefreshNews(now - 15 * 60 * 1000, false, now)).toBe(true);
  });
});

describe("proxy chain", () => {
  const xml = `<rss><channel><item><title>Proxy test</title><link>https://e.com/p</link></item></channel></rss>`;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("tries the self-hosted proxy first, then public fallbacks", async () => {
    vi.stubEnv("VITE_NEWS_PROXY", "http://localhost:8080/api/proxy");
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(String(url));
        if (calls.length <= 3) throw new Error("self-hosted proxy down");
        return { ok: true, text: async () => xml };
      }),
    );
    const { live } = await fetchWorldNews();
    expect(live).toBe(true);
    // The three feeds each start on the self-hosted proxy (same origin).
    expect(calls.slice(0, 3).every((c) =>
      c.startsWith("http://localhost:8080/api/proxy?url="),
    )).toBe(true);
    // Each feed then falls through to the first public strategy.
    expect(calls.some((c) => c.includes("api.allorigins.win"))).toBe(true);
    // Public #2 is only reached if public #1 also fails — not the case here.
    expect(calls.some((c) => c.includes("corsproxy.io"))).toBe(false);
  });

  it("falls back to the next public proxy when one is rate-limited", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        calls.push(u);
        if (u.includes("allorigins")) throw new Error("403 rate limited");
        if (u.includes("corsproxy")) return { ok: true, text: async () => xml };
        throw new Error(`unexpected target ${u}`);
      }),
    );
    const { live } = await fetchWorldNews();
    expect(live).toBe(true);
    expect(calls.some((c) => c.includes("allorigins"))).toBe(true);
    expect(calls.some((c) => c.includes("corsproxy"))).toBe(true);
  });

  it("passes an AbortSignal to fetch (per-feed timeout budget)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return { ok: true, text: async () => xml };
      }),
    );
    await fetchWorldNews();
  });

  it("builds a ?url= query-param URL matching the /api/proxy route contract (issue #19)", () => {
    const feedUrls = [
      "https://feeds.bbci.co.uk/news/world/rss.xml",
      "https://example.com/rss?section=world&limit=10",
      "http://feeds.example.org/news/all.xml",
    ];

    for (const base of [
      "http://localhost:8080/api/proxy",
      "http://localhost:8080/api/proxy/",
      "/api/proxy",
      "/api/proxy/",
    ]) {
      vi.stubEnv("VITE_NEWS_PROXY", base);
      const strategy = configuredProxyStrategy();
      expect(strategy).toBeDefined();

      for (const feedUrl of feedUrls) {
        const built = strategy!.build(feedUrl);
        const parsedReq = new URL(built, "http://localhost:8080");
        expect(parsedReq.pathname).toBe("/api/proxy");

        const target = parsedReq.searchParams.get("url");
        expect(target).toBe(feedUrl);

        const parsedTarget = new URL(target!);
        expect(["http:", "https:"]).toContain(parsedTarget.protocol);
      }
    }
  });
});
