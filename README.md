# Orbital — Interactive 3D Globe

[![CI](https://github.com/billyx86/interactive-3d-globe/actions/workflows/ci.yml/badge.svg)](https://github.com/billyx86/interactive-3d-globe/actions/workflows/ci.yml)

Explore Earth in 3D with a **real-time day/night cycle**, **clickable cities**, and a **live world news** feed.

## Features

- **3D globe** — Blue Marble day map, bump topography, night city lights (dark side only), atmosphere, stars — textures vendored locally, no CDN needed
- **Day / night** — Sun position from live UTC (`sunLon ≈ 180 − hours/24 × 360`) + seasonal declination
- **23 cities** — Pulsing markers; click for local clock, population, description (dataset is validated at load — see "Adding cities" below)
- **World news** — BBC / Guardian / Al Jazeera RSS via the app's own `/api/proxy` route (same origin, no third-party rate limits), falling back to public CORS proxies, with a curated fallback if all feeds are blocked
- **Proxy SSRF guard** — `/api/proxy` validates target hosts both as literals (blocking loopback, private, link-local, and cloud-metadata ranges with trailing-dot and IPv4-mapped IPv6 normalisation) and by resolving every A/AAAA record before fetching; implemented in `src/lib/ssrf.ts` with unit coverage in `src/lib/ssrf.test.ts` (issue #17)
- **City-filtered news** — Selecting a city filters headlines by region keywords
- **HUD** — UTC clock, sun longitude, spin & city-lights toggles

## Stack

React 19 · TanStack Start / Router · Three.js · React Three Fiber · Drei · Tailwind v4 · Zustand · Lucide

## Run

```bash
npm install
chmod +x startup.sh && ./startup.sh
# or: npm run dev
```

App serves on **http://0.0.0.0:8080**

To route RSS news feeds through a self-hosted proxy (such as the built-in `/api/proxy` route), copy `.env.example` to `.env` and set `VITE_NEWS_PROXY`. This is optional — when unset, the app falls back to public CORS proxies and then to a built-in curated fallback feed.

## Controls

| Action | How |
|--------|-----|
| Orbit | Drag |
| Zoom | Scroll |
| Select city | Click amber/sky marker or list |
| Auto-spin | Top bar **Spin** |
| Night lights | Top bar **Lights** |
| Refresh news | Panel refresh icon |

## Scripts

- `npm run dev` — development server
- `npm run build` — production / Vercel build
- `npm run typecheck` — TypeScript check
- `npm test` — vitest suite (cities, news, sun math, store, validation, SSRF)

CI (GitHub Actions) runs typecheck + tests + build on every push and PR.

## Development & Testing

Install dependencies from the lockfile and run the full local verification pipeline (matching CI):

```bash
npm ci
npm run typecheck
npm test
npm run build
```

- `npm ci` — clean install of exact dependencies from `package-lock.json`
- `npm run typecheck` — run TypeScript type checking (`tsc --noEmit`)
- `npm test` — execute the Vitest unit test suite
- `npm run build` — verify the production bundle compiles cleanly

For local news feed proxying via the self-hosted `/api/proxy` route, copy `.env.example` to `.env` and set `VITE_NEWS_PROXY` (for example, `VITE_NEWS_PROXY=/api/proxy`). When left unset, the app falls back to public CORS proxies and the curated fallback feed.

## Adding cities

Cities are curated data in `src/data/cities.ts`. To add one:

```ts
{
  id: "your-city",        // kebab-case, unique
  name: "Your City",
  country: "Some Country",
  lat: 12.3,              // -90..90
  lon: 45.6,              // -180..180
  population: "1.0M",
  timezone: "UTC",        // any valid IANA timezone
  description: "One line shown in the city panel.",
  keywords: ["your city", "some country"],  // used for news filtering
},
```

Every entry is validated at module load by `validateCities`
(`src/lib/validate.ts`) — bad ids, coordinates, timezones, or duplicate ids
throw immediately, and `src/data/cities.test.ts` asserts the same invariants
for the whole dataset. Markers, the city panel, and news filtering all read
from the same `CITIES` array, so a new entry appears everywhere automatically.

## Security notes

- **DNS-rebinding trade-off on `/api/proxy` (issue #21):** `isBlockedHostname`
  (`src/lib/ssrf.ts`) performs a DNS pre-flight check before `fetch` runs, and
  `fetch` resolves the hostname again when opening the socket. That leaves a
  short time-of-check/time-of-use (TOCTOU) window where an attacker-controlled
  domain with a zero TTL could rebind to a private address between pre-flight
  and connect. Pinning the pre-resolved IP directly into the upstream request
  URL is intentionally not done because it breaks TLS SNI and certificate
  hostname verification on standard HTTPS endpoints. Revisit this (e.g. with a
  custom dispatcher/lookup hook or an explicit host allowlist) if `/api/proxy`
  is ever opened to untrusted user input rather than fetching public RSS feeds.

## Assets

Earth textures live in `public/textures/` (vendored — NASA Blue Marble /
Black Marble + three-globe topology, all public domain). To swap in higher
resolutions, replace the files in place and keep the names.

### Asset sources

| File (`public/textures/`) | Source | Status |
|---------------------------|--------|--------|
| `earth-blue-marble.jpg` | NASA Blue Marble Next Generation | Public domain |
| `earth-night.jpg` | NASA Black Marble | Public domain |
| `earth-topology.png` | three-globe topology | Public domain |

## License

MIT — see [LICENSE](LICENSE).
