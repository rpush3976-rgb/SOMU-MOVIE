# SOMU MOVIE BOX

**SOMU MOVIE BOX** is a self-hosted, mobile-first web cinema client for the MovieBox (`aoneroom`)
API with a dark, cinematic interface inspired by the original app: browse Home, Movies, TV Shows,
Anime and Kids tabs, search with suggestions, view title details/cast/episodes/audio languages, and
stream episodes or movies right in the browser with quality switching and subtitles.

Built from the API recovered from `MovieBox.apk`. The extracted protocol (hosts, secrets, request
signing, endpoints, web play, playback requirements) is documented in [`API_SPEC.md`](API_SPEC.md).

> SOMU MOVIE BOX is an unofficial personal project, not affiliated with MovieBox/aoneroom. Use it
> only in ways that comply with applicable law and the service's terms.

## Quick start (local)

Requirements: Node.js 18+ (no npm dependencies).

```bash
cd moviebox-web
node test/server.js             # serves http://127.0.0.1:8090
# or
PORT=9000 node test/server.js
```

Then open **http://127.0.0.1:8090** in the browser. The harness binds to `127.0.0.1` only.

## Deploy to Vercel

This project is a standard Vercel app (Node serverless functions + static files):

1. Push this folder to a Git repo, **or** run `npx vercel` inside it and follow the prompts.
2. In Vercel: *Import Project* → framework auto-detected (None) → **Deploy**.
3. Done — the site is live at `https://<project>.vercel.app`.

Layout that Vercel uses:

| Path | Role |
| --- | --- |
| `index.html` | SPA shell (served at `/`, and as the SPA fallback) |
| `api/[...path].js` | Serverless function handling **all** `/api/*` routes |
| `lib/api.js` | Route logic + image/stream/subtitle proxies |
| `lib/mbox.js` | MovieBox client (signing, visitor token, host rotation, web play) |
| `lib/transport.js` | HTTP(S) client with optional proxy tunnel |
| `static/` | CSS, JS, logos (served as static assets) |
| `test/server.js` | Local dev harness mimicking Vercel |

Environment variables (Vercel → Settings → Environment Variables, optional):

| Variable | Default | Purpose |
| --- | --- | --- |
| `MOVIEBOX_PROTECT` | `1` | Set `0` to disable the same-origin guard on `/api/*` |
| `MOVIEBOX_ALLOWED_ORIGINS` | unset | Extra comma-separated origins allowed to call `/api/*` |
| `MOVIEBOX_ALLOW_ANY_STREAM_HOST` | unset | `1` disables the video/subtitle CDN host allow-list |
| `MOVIEBOX_PROXY` | unset | Outbound HTTP/SOCKS proxy if the hosting IP is blocked upstream |

> If the API starts returning `visitor-login HTTP 403`, the deployment's IP is blocked by the
> upstream API. Set `MOVIEBOX_PROXY` (or create a `proxy.txt` in the project root containing one
> proxy URL) to route requests through a proxy.

## Features

- **Premium SOMU MOVIE BOX OTT UI** — cinematic black (#08080C) with neon red (#FF303D) / orange
  (#FF7025) gradients, drifting aurora backdrop, premium glass sticky header with logo + search,
  animated pill category nav and scroll-aware glow, cinematic hero carousel with Ken Burns zoom +
  staggered Watch Now / Details actions, ranked poster rows with hover sheen, and a floating glass
  mobile dock (Home, Movies, TV Shows, Anime, Kids) with neon active glow and safe-area padding.
- **Branding** — official SOMU logo (favicon/app mark) and tagline: **WATCH • STREAM • ENJOY**.
- **Motion & micro-interactions** — animated gradient brand text, pulsing section bars, card
  entrance stagger, scroll-reveal rows (IntersectionObserver with graceful fallback), poster/badge
  hover lift + neon rim glow, button shine sweep, episode/cast pop-in, animated tab switching, and
  full `prefers-reduced-motion` support.
- **Home / category tabs** — hero carousel, poster rows, multi-tab ranking lists, custom rows,
  and "coming soon" lists from the app's `tab-operating` layout. Main tabs: Home, Movies, TV Shows,
  Anime, Kids.
- **Search** — debounced type-ahead suggestions, results grid with "Load more" pagination.
- **Detail page** — backdrop, poster, year/duration/rating/content-rating/type pills, genres,
  synopsis, cast & crew, audio/dub chips (switch language versions), season selector and episode
  grid, "More like this" search link.
- **Premium video player** — custom glass control bar (play/pause, ±10s, gradient seek bar with
  buffered track, time, volume/mute, CC toggle, speed control, fit/fill, PiP, fullscreen), auto-hiding
  controls, buffering spinner, keyboard shortcuts (Space/K, ←/→, ↑/↓, M, F, C), and automatic
  **portrait/Shorts detection**: vertical videos switch to a 9:16 frame with a "Shorts" badge and
  open full screen on first play. Standard 16:9 playback keeps a cinematic frame.
- **Watch page** — MP4 quality buttons (1080p/720p/480p/360p, sorted best first), source info
  (resolution, codec, size), subtitles via WebVTT `<track>`s, previous/next episode navigation,
  season chips and episode strip, manual "Refresh stream" for expired links.
- **Robustness** — server-side visitor-token management and host rotation, TTL caches, same-origin
  proxy so the browser never handles secrets or the video `Referer`, broken-image fallbacks,
  skeletons, error states with retry, empty states.

## How it works

```
browser (same origin)
   │  same-origin JSON + video/subtitle streams
   ▼
Vercel function  api/[...path].js → lib/api.js
   ├─ lib/mbox.js (MovieBoxClient) ──signed mobile BFF──▶ api3..api6.aoneroom.com
   │       └─ visitor token ──────────────────────────────▶ h5-api.aoneroom.com / moviebox01.com
   ├─ /api/stream  ── adds Referer: https://moviebox01.com/detail/<detailPath> ──▶ video CDN
   └─ /api/subtitle ── fetches SRT and converts to WebVTT ─────────────────────▶ subtitle CDN
```

- The **mobile BFF** needs per-request HMAC signatures (`x-client-token`, `x-tr-signature`) plus a
  visitor token from `visitor-login`. That logic lives in `lib/mbox.js`.
- **Playback** uses the web/H5 endpoint `wefeed-h5api-bff/subject/play` (bearer token + browser
  headers) which returns direct MP4/DASH URLs.
- The **video CDN rejects requests without a `moviebox01.com` Referer** (HTTP 429), and a browser
  cannot set `Referer` for a cross-origin `<video>` request. `/api/stream` proxies the request
  with the Referer, forwards `Range` and returns `206 Partial Content`, so seeking works.
- **Thumbnails** (posters, hero banners, backdrops, cast avatars) are routed through `/api/image`,
  a same-origin proxy for `pbcdn`/`pbcdnw` image URLs, so they load reliably even if the phone
  browser cannot reach the image CDN directly. If the proxy fails, the browser retries the original
  CDN URL once and then shows the built-in gradient/initial fallback.
- Stream URLs expire after roughly an hour; the Watch page's **Refresh stream** button re-calls
  `/api/play` and seamlessly swaps the source (keeping position and quality).
- Subtitles are listed by the mobile BFF (`get-ext-captions`) and fetched as SRT; `/api/subtitle`
  converts them to WebVTT for HTML5 `<track>`.

## Project layout

```
moviebox-web/
├── index.html             SPA shell (SOMU MOVIE BOX premium UI)
├── vercel.json            Vercel rewrites + security headers
├── package.json           Node metadata (no dependencies)
├── api/
│   └── [...path].js       Vercel serverless entry for /api/*
├── lib/
│   ├── api.js             API routes + image/stream/subtitle proxies
│   ├── mbox.js            MovieBox client: signing, auth, web play
│   └── transport.js       HTTP(S) client + optional proxy tunnel
├── API_SPEC.md            Extracted API protocol reference
├── README.md              This file
├── test/
│   └── server.js          Local dev harness (mimics Vercel)
└── static/
    ├── style.css          SOMU MOVIE BOX premium dark responsive styling
    ├── logo*.png          Brand marks (full / emblem / 192px)
    └── app.js             Hash-router SPA (vanilla JS, no build step)
```

## Local server API

Useful if you want to build another frontend on top of this server (details in `API_SPEC.md` §7):

| Route | Description |
| --- | --- |
| `GET /api/health` | Status, active host, token length, host list |
| `GET /api/tabs` | Bottom tabs and Home sub-tabs |
| `GET /api/home?tabId=1&page=1` | Home/category rows |
| `GET /api/search?q=Avatar&page=1&perPage=20` | Search results + pager |
| `GET /api/suggest?q=avatar` | Search suggestions |
| `GET /api/detail?id=<subjectId>` | Title detail |
| `GET /api/season?id=<subjectId>` | Seasons and episode counts |
| `GET /api/play?subjectId=<id>&se=&ep=&detailPath=` | Play sources + `detailPath` + `referer` |
| `GET /api/captions?subjectId=<id>&resourceId=<streamId>&episode=0` | Subtitle list (local `/api/subtitle` URLs) |
| `GET /api/subtitle?url=<cdn srt url>` | SRT → WebVTT |
| `GET\|HEAD /api/stream?url=<cdn url>&ref=<referer>` | Range-aware video proxy (needs `moviebox01.com` Referer) |
| `GET /api/image?url=<cdn image url>` | Same-origin thumbnail/poster/backdrop proxy (cached 7 days; falls back to the direct CDN URL in the browser if it fails) |

## Using the client directly (Node)

```js
const { MovieBoxClient, base62DetailPath } = require('./lib/mbox');

(async () => {
  const c = new MovieBoxClient();
  const r = await c.search('Avatar', 1, 5);
  console.log(r.data.items[0].subject.title);

  const sid = '1654274595068805784';
  const play = await c.webPlay(sid, 0, 0, base62DetailPath(sid));
  for (const s of play.data.streams) console.log(s.resolutions, s.format, s.codecName, s.url.slice(0, 80));
})();
```

Useful methods: `ensureToken(force)`, `tabs()`, `homeTab(tabId, page)`,
`search(keyword, page, perPage)`, `searchSuggest(keyword)`, `detail(subjectId)`,
`seasonInfo(subjectId)`, `extCaptions(subjectId, resourceId, episode)`,
`streamCaptions(subjectId, streamId)`, `webPlay(subjectId, se, ep, detailPath)`.

## Telegram bot (optional)

`telegram-bot.js` is a zero-dependency Telegram bot that runs next to the local server (so it uses
the phone's residential IP) and opens the web app as a Telegram Web App for playback.

```bash
# 1. create a bot with @BotFather and copy the token
echo '123456789:AA...' > telegram-token.txt     # gitignored
# 2. run (server must be up: node test/server.js)
node telegram-bot.js
```

Menu: Search · Trending · Movies / TV Shows / Anime / Kids · Categories · Watchlist ·
**Watch Online (Web App)**. Title cards show poster, rating/year/genre/description,
`▶️ Watch Online`, `📥 Download / Quality` (480p/720p/1080p stream links) and `🎬 Preview`.

## Routes in the SPA

| Hash route | Page |
| --- | --- |
| `#/home/<tabId>` | Home/category (1 Home, 2 Movies, 5 TV Shows, 8 Anime, 23 Kids, ...) |
| `#/search?q=<query>` | Search results (`#/search` shows the landing state) |
| `#/detail/<subjectId>` | Title detail |
| `#/watch/<subjectId>?se=<season>&ep=<episode>&dp=<detailPath>` | Player (movies use `se=0&ep=0`) |
| `#/bot` | In-built web bot: chat-style search → title card → inline preview + Play |

## Troubleshooting

- **"ServiceNotAvailable" / 440** — the API hosts reject malformed client headers. Ensure
  `x-client-info` is the rich JSON payload and `x-client-status: 0` is present (the bundled client
  already does this). The client rotates hosts automatically.
- **Video won't play / "Playback failed"** — press **Refresh stream** (links expire ~1 hour), or
  reload the episode. The CDN also requires the `moviebox01.com` Referer; always play through
  `/api/stream`, not the raw CDN URL.
- **429 on a stream URL** — you requested the CDN directly without the proxy/Referer.
- **Subtitles missing** — not every title/stream has captions; or the subtitle CDN host was not in
  the allow-list (see `MOVIEBOX_ALLOW_ANY_STREAM_HOST`).
- **Search returns odd fuzzy matches for nonsense queries** — that's the upstream search behavior,
  not a bug.
- **DASH-only or VIP-locked source** — the web client plays MP4 streams only; a DASH-only title or
  a VIP-locked episode will show "No stream available". Other episodes/audio versions may work.

## Notes & limitations

- Uses a visitor token (not a logged-in account). VIP-locked episodes may not be playable.
- MP4 streams only; DASH/HLS sources from the play response are ignored.
- Downloads, novel hub, live TV/sports and profile features are not implemented.
- No persistence/login; token + cache live in memory (and `/tmp` for the token), so each cold
  start performs a fresh `visitor-login`.
- The API is unofficial and may change; host/CDN names and secrets come from this APK version
  (`4.0.03.1020.03`) and might need updating in `lib/mbox.js` later.

## Verification done

- Signed mobile API: `visitor-login`, `bottom-tab`, `tab-operating`, `search`, `search-suggest`,
  `get`, `season-info`, `play-info/v2`, `get-ext-captions` all returned HTTP 200.
- Web play: `h5-api.aoneroom.com/wefeed-h5api-bff/subject/play` returned MP4 streams for
  `Avatar` (480/720/1080) and `Breaking Bad` S1E1 (360/480/720/1080).
- Stream proxy: `GET /api/stream` with `Range: bytes=0-1023` returned `206`, `video/mp4`,
  `Content-Range: bytes 0-1023/1499268646`; `HEAD` works; disallowed hosts are rejected.
- Subtitle proxy: `/api/captions` returned English caption for Breaking Bad; `/api/subtitle`
  returned `WEBVTT`.
- Frontend: ran the SPA against the live server in jsdom covering home rendering, tab switching,
  ranking chips, suggestions, search + pagination, detail (series + movie), season switching,
  watch page (qualities, caption track, quality switch, refresh stream), and back navigation —
  0 console/runtime errors.
