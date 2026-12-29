# MovieBox / aoneroom API — extracted specification (used by SOMU MOVIE BOX)

Reverse-engineered from `MovieBox.apk` (`com.community.oneroom`, versionName `4.0.03.1020.03`,
versionCode `50020133`) and the `hx.*` patch classes in `classes3.dex` (Morphe build).
Everything below was verified against the live API on 2026-12-29.

> Unofficial documentation for personal/educational use. The API is not public, has no
> stability guarantees, and is operated by a third party. Respect their terms and local law.

---

## 1. Hosts

| Purpose | Hosts |
| --- | --- |
| Mobile BFF (`/wefeed-mobile-bff/...`, signed) | `api6.aoneroom.com`, `api4sg.aoneroom.com`, `api5.aoneroom.com`, `api4.aoneroom.com`, `api3.aoneroom.com` |
| Mobile bootstrap | `apig.inmoviebox.com` |
| Web/H5 player (`/wefeed-h5api-bff/...`) | `h5-api.aoneroom.com`, `moviebox01.com`, `123moviesfree.club`, `movieboxonline.net` |
| Web detail page (Referer) | `https://moviebox01.com/detail/<detailPath>` |
| TV BFF (signed, optional) | `tv.aoneroom.com` (`/wefeed-tv-bff/...`) |
| Image CDN | `pbcdn.aoneroom.com` (no Referer required, `access-control-allow-origin: *`) |
| Video CDN | e.g. `bcdnxw.hakunaymatata.com`, `sbcdnw.hakunaymatata.com` (Referer required) |
| Subtitle CDN | e.g. `cacdn.hakunaymatata.com` |

Hosts rotate; the mobile client tries the API hosts in order, dropping the cached token and moving
to the next host on HTTP 401/407/440/441 or 5xx.

## 2. Secrets (from `AndroidManifest.xml` meta-data, stored base64)

| Name | Value | Decoded |
| --- | --- | --- |
| `gateway_secret_online` | `76iRl07s0xSN9jqmEWAt79EBJZulIQIsV64FZr2O` | 30 bytes, hex `efa891974eecd3148df63aa611602defd101259ba521022c57ae0566bd8e` |
| `gateway_secret_test` | `Xqn2nnO41/L92o1iuXhSLHTbXvY4Z5ZZ62m8mSLA` | 30 bytes (alternative key, not needed for live hosts) |

Both are ordinary base64 and decode to the raw HMAC key directly. The client uses
`gateway_secret_online` as the HMAC-MD5 key.

Optional build tag asset: `assets/hx.cer`, SHA-256
`03d4b741632d136bc23e2de4c6adcdb7712f1980b619c183221801730bbd0410`.

## 3. Mobile API signing (`x-client-token`, `x-tr-signature`)

Recovered from `hx.gateway.GatewaySignature`, `GatewayHeaders`, `ClientInfo`, `BuildTag`.

Let `ts` be the current Unix time in **milliseconds** (string), and let `body` be the exact
request body bytes (empty for GET).

### 3.1 `x-client-token`

```
x-client-token = "{ts},{md5_hex(reverse("{ts}"))}"
```

Example: for `ts = "1798500000000"`, the MD5 input is `"000000058971"`.

### 3.2 Canonical string

Seven lines joined with `\n` (LF):

```
{METHOD}            GET / POST
{Accept}            application/json
{Content-Type}      application/json
{body_len}          decimal byte length of body, empty string when there is no body
{ts}                same millisecond timestamp
{body_md5}          md5_hex(body), empty string when there is no body
{canonical_path}
```

`canonical_path`:

1. Take the full request target `path?query` (exactly as sent, including percent-encoding).
2. If there is no `?`, use the path unchanged.
3. Otherwise URL-decode the query string once, split on `&`, drop empty pieces.
4. Sort the pieces by the text before the first `=` (the key), lexicographically.
   The order of values is not changed, and `=` is not re-encoded.
5. Rejoin with `&` and prefix `path?`.

This is what the decompiled `GatewaySignature.canonicalPath` does with `Uri.decode`.

### 3.3 `x-tr-signature`

```
digest  = HMAC-MD5(key = decoded gateway_secret_online, msg = canonical_string)   # raw bytes
x-tr-signature = "{ts}|2|{standard_base64(digest)}"
```

### 3.4 `X-Client-Build` (optional)

Format `MICROS_WITH_NONCE`, salt `"oneroom"`:

```
tsTag = f"{ms // 1000}{(ms % 1000) * 1000:06d}{random(0..999)}"
tag   = tsTag + "." + md5_hex(cert_sha256 + "oneroom" + tsTag)
```

Where `cert_sha256` is the hex SHA-256 of `assets/hx.cer`. The same tag is added to
`x-client-info` as the key `X-Client-Build` and sent in the `X-Client-Build` header.
Tested endpoints work without it; our client leaves it off by default.

### 3.5 Example signing code (reference)

```python
import base64, hashlib, hmac, time, urllib.parse

SECRET = base64.b64decode("76iRl07s0xSN9jqmEWAt79EBJZulIQIsV64FZr2O")

def sign(method, url, body=b"", ts=None, accept="application/json", content_type="application/json"):
    ts = str(ts or int(time.time() * 1000))
    u = urllib.parse.urlsplit(url)
    target = u.path + (("?" + u.query) if u.query else "")
    if "?" in target:
        path, query = target.split("?", 1)
        parts = [p for p in urllib.parse.unquote(query).split("&") if p]
        parts.sort(key=lambda s: s.split("=", 1)[0])
        target = path + "?" + "&".join(parts)
    canonical = "\n".join([
        method.upper(), accept, content_type,
        str(len(body)) if body else "", ts,
        hashlib.md5(body).hexdigest() if body else "", target,
    ])
    digest = hmac.new(SECRET, canonical.encode(), hashlib.md5).digest()
    token = ts + "," + hashlib.md5(ts[::-1].encode()).hexdigest()
    return {"x-client-token": token, "x-tr-signature": ts + "|2|" + base64.b64encode(digest).decode()}
```

### 3.6 Required headers for mobile BFF calls

| Header | Value |
| --- | --- |
| `User-Agent` | `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36` (the app itself uses `com.community.mbox.in/50020130 ... Cronet/...`; both work) |
| `Accept` | `application/json` |
| `Content-Type` | `application/json` (POST bodies are sent as compact JSON without spaces) |
| `x-client-token` | see above |
| `x-tr-signature` | see above |
| `x-client-info` | JSON string, see fields below |
| `x-client-status` | `0` |
| `Authorization` | `Bearer <visitor token>` (required for almost everything except `visitor-login` and maybe a few public endpoints) |

`x-client-info` sample (compact JSON string):

```json
{"package_name":"com.community.oneroom","version_name":"4.0.03.1020.03","version_code":50020133,"os":"android","os_version":"14","install_store":"official","brand":"Google","model":"Pixel 8","system_language":"en","net":"NETWORK_WIFI","region":"IN","timezone":"Asia/Calcutta","sp_code":"","device_id":"<32 hex>","gaid":"<uuid>"}
```

Omitting fields or sending only `{}` for `x-client-info` can trigger HTTP 440
`ServiceNotAvailable`; the richer payload above is what works. `device_id` and `gaid` are stable
random IDs generated once per client install.

## 4. Authentication

### 4.1 Visitor login (primary)

```http
POST https://api6.aoneroom.com/wefeed-mobile-bff/user-api/visitor-login
Content-Type: application/json
<body>
```

Body is `{}` (2 bytes). Signed with the mobile headers, no `Authorization` header.

Response:

```json
{"code": 0, "message": "ok", "data": {"token": "eyJhbGciOiJIUzI1NiIs..."}}
```

The token is a JWT (~163+ chars) and is reused as `Authorization: Bearer <token>` on both the
mobile BFF and the H5 play endpoint. Tokens last well over 30 minutes in testing; the client
re-logs in when a request returns 401/407/440/441.

### 4.2 Bootstrap alternative

```http
GET https://apig.inmoviebox.com/wefeed-mobile-bff/tab/ranking-list?tabId=0&categoryType=4516404531735022304&page=1&perPage=1
```

Signed the same way, no bearer needed. The response's **`x-user` header** is a JSON string
containing `token`, which can be used as the visitor token. This is useful if visitor-login is
rate-limited or fails on every host.

## 5. Mobile BFF endpoints

All paths are relative to an API host (e.g. `https://api6.aoneroom.com`). Unless noted, requests
are signed and carry `Authorization: Bearer <token>`. Responses use the envelope
`{"code": 0, "message": "ok", "data": ...}`; any non-zero `code` is an error.

| # | Method | Path | Params / body | Notes |
| --- | --- | --- | --- | --- |
| 1 | `POST` | `/wefeed-mobile-bff/user-api/visitor-login` | body `{}` | No bearer. Returns visitor token. |
| 2 | `GET` | `/wefeed-mobile-bff/subject-api/bottom-tab` | — | Bottom tabs and Home sub-tabs. |
| 3 | `GET` | `/wefeed-mobile-bff/tab-operating` | `tabId`, `pageNum` | Home/category rows. `tabId=1` is the default Home page. `tab-operating-page` also works. |
| 4 | `POST` | `/wefeed-mobile-bff/subject-api/search` | JSON body `{"keyword":"Avatar","page":1,"perPage":20}` | Fuzzy search. |
| 5 | `GET` | `/wefeed-mobile-bff/subject-api/search-suggest` | `keyword` | Type-ahead suggestions. |
| 6 | `GET` | `/wefeed-mobile-bff/subject-api/get` | `subjectId` | Title detail (movie or series). |
| 7 | `GET` | `/wefeed-mobile-bff/subject-api/season-info` | `subjectId` | Seasons and episode counts for series. |
| 8 | `GET` | `/wefeed-mobile-bff/subject-api/play-info/v2` | `subjectId`, `se`, `ep`, `isVip=true` | Mobile play info (MP4 + DASH). |
| 9 | `GET` | `/wefeed-mobile-bff/subject-api/get-ext-captions` | `subjectId`, `resourceId`, `episode` (0-based) | Subtitle list for a stream. |
| 10 | `GET` | `/wefeed-mobile-bff/subject-api/get-stream-captions` | `subjectId`, `streamId` | Fallback subtitle list. |

Other paths present in the app (`Endpoints.java`), not all tested here:
`/wefeed-mobile-bff/subject-api/resource/v2`, `/subject-api/resource-position/v2`,
`/subject-api/resource-position`, `/vip/member/detail`, `/user-api/profile`,
`/activity/marketing/sku-promotion`, `/ugc/video/first-by-subject`,
`/ugc/video/download`, `/ugc/collection/download-list`, `/tab-operating-page`,
`/tv-channel-operating`. TV equivalents live under `/wefeed-tv-bff/...` on `tv.aoneroom.com`
(e.g. `/wefeed-tv-bff/user/visitor-login`, `/wefeed-tv-bff/subject/play-info/v2`).

### 5.1 `bottom-tab` response

`data`:

```json
{
  "badgeVer": "2",
  "version": "e2f6aa1",
  "isUgcEnabled": false,
  "bottomTabs": [
    {
      "name": "Home", "btTabCode": "HOME", "btTabType": "BT_HOME",
      "operateTabId": "0", "defaultSubTabCode": "",
      "subTabs": [
        {"name": "Football", "tabId": 33, "tabCode": "...", "type": "..."},
        {"name": "Trending", "tabId": 1},
        {"name": "Movie", "tabId": 2}
      ]
    }
  ]
}
```

Bottom tabs: Home, NovelHub, VIP, Downloads, Me. Home sub-tabs observed (name → `tabId`):

| Name | tabId | Name | tabId |
| --- | --- | --- | --- |
| Football | 33 | Trending | 1 |
| Movie | 2 | Anime | 8 |
| Cricket | 32 | TVshow | 5 |
| TVChannel | 42 | Midnight 🔞 | 9 |
| ShortTV_Discover | 13 | Kids | 23 |
| Education | 3 | Music | 4 |
| Community | 30 | IndianTv | 20 |
| Hindi | 15 | Tamil | 24 |
| Telugu | 25 | Game | 11 |

### 5.2 `tab-operating` (home rows)

`GET /wefeed-mobile-bff/tab-operating?tabId=<tabId>&pageNum=1`

`data` has `items` (array of rows), `tabId`, `version`, `ops` (trace id), `groupPos`, `newsPos`,
`trendingTitle`. Row `type` values observed: `BANNER`, `SINGLE_IMAGE`, `RANKING_LIST_MULTI_TAB`,
`SPORT_LIVE`, `SUBJECTS_MOVIE`, `FILTER`, `CUSTOM`, `APPOINTMENT_LIST`.

- `BANNER` → `item.banner.banners[]`: `{image, content, deepLink, subjectId, subject?}`.
  `deepLink` looks like `oneroom://com.community.oneroom?type=/movie/detail&id=<id>&subject_type=<type>`.
- `SUBJECTS_MOVIE` / `APPOINTMENT_LIST` → `item.title`, `item.subjects[]` with `subjectId`,
  `title`, `subjectType` (1 movie, 2 series, 5 short), `releaseDate`, `corner`, `cover {url,...}`,
  `imdbRatingValue` (or `imdbRate`), `genre`, `hasResource`, `detailUrl`, `duration`, etc.
- `RANKING_LIST_MULTI_TAB` → `item.rankingListData.items[]`, each group `{title, categoryId?, subjects[]}`.
- `CUSTOM` → `item.customData.items[]`, a mix of detail links, staff links, category links and
  post links. Entries with `deepLink` containing `/movie/detail` (or a usable `subjectId`) are
  playable titles; skip `/movie/staff`, `/home/category`, `/post/...`.

### 5.3 Search

`POST /wefeed-mobile-bff/subject-api/search` with `{"keyword": "Breaking Bad", "page": 1, "perPage": 20}`.

`data`: `{accurate, counts, items[], pager{hasMore,nextPage,page,perPage,totalCount}, staffs,
subjectType, verticalRanks}`. Each item has the same core fields as home subjects (`subjectId`,
`title`, `subjectType`, `cover.url`, `releaseDate`, `imdbRatingValue`, `corner`, `genre`, `dubs`, ...).

Caveat: search is fuzzy. Nonsense keywords still return loosely related titles and `pager.totalCount`
can be smaller than the number of items in a page (e.g. `totalCount: 12` with 16 items). Treat
`pager.nextPage` / `hasMore` as the pagination source of truth.

### 5.4 Search suggestions

`GET /wefeed-mobile-bff/subject-api/search-suggest?keyword=avatar` → `data.items[]` with a `word`
field (e.g. `"Breaking Bad [Hindi]"`).

### 5.5 Title detail

`GET /wefeed-mobile-bff/subject-api/get?subjectId=<id>`

Key `data` fields: `subjectId`, `title`, `subjectType`, `hasResource`, `releaseDate`,
`duration`, `durationSeconds`, `contentRating`, `countryName`, `genre`, `language`, `imdbRatingValue`,
`seNum` (number of seasons; `0` for movies), `season`, `description`, `cover {url,...}`, `stills`
(image URL or object), `trailer {cover, url,...}`, `staffList[]` (`name`, `character`, `avatarUrl`,
`staffId`, `staffType`, `2` = director), `dubs[]` (`subjectId`, `lanName`, `lanCode`, `original`),
`subtitles`, `detailUrl`, `viewers`, etc.

`dubs` is how language versions are modelled: each dub is a separate `subjectId` with its own
detail/play data. The current subject usually appears as one of the dubs.

### 5.6 Season info

`GET /wefeed-mobile-bff/subject-api/season-info?subjectId=<series id>`

```json
{"seasons": [{"se": 1, "maxEp": 7, "resolutions": [{"epNum": 7, "resolution": 1080}],
  "vipInfo": {"freeEpisodeCount": 2, "previewSeconds": 300, "requireMemberType": 1}}]}
```

`maxEp` is the episode count for the season. Empty or `maxEp <= 0` rows should be ignored.

### 5.7 Mobile play info

`GET /wefeed-mobile-bff/subject-api/play-info/v2?subjectId=<id>&se=1&ep=1&isVip=true`

Returns `streams` (same style of MP4/DASH objects as the web play endpoint). This requires the
app's device-bound context in production and is not what the web client uses; the H5 endpoint in
section 6 is the practical choice for a web client.

### 5.8 Captions

`GET /wefeed-mobile-bff/subject-api/get-ext-captions?subjectId=<id>&resourceId=<stream id>&episode=0`

`data.extCaptions[]`: `{id, lan, lanName, url, ...}` (or similar; inspect raw response).
Fallback: `/wefeed-mobile-bff/subject-api/get-stream-captions?subjectId=<id>&streamId=<stream id>`.
`resourceId`/`streamId` is a stream's `id` from the play response (not the subject id).
Subtitle files are SRT (`application/x-subrip`-style XML) and can be fetched from
`cacdn...hakunaymatata.com` with or without a Referer. Convert to WebVTT for HTML5 `<track>`.

## 6. Web/H5 play endpoint (what the web client uses)

```http
GET https://h5-api.aoneroom.com/wefeed-h5api-bff/subject/play
    ?subjectId=<id>&se=<se>&ep=<ep>&detailPath=<detailPath>
    &streamSignType=1&supportCodecs[hevc]=1&supportCodecs[h264]=1
```

Also answers on `https://moviebox01.com` (and the other web hosts) with the same path and query.
No `x-tr-signature` here — only headers:

| Header | Value |
| --- | --- |
| `User-Agent` | Chrome Android UA (same as mobile) |
| `Accept` | `application/json` |
| `Referer` | `https://moviebox01.com/detail/<detailPath>` |
| `Accept-Language` | `en` |
| `sec-ch-ua`, `sec-ch-ua-mobile: ?1`, `sec-ch-ua-platform: "Android"`, `sec-fetch-dest: empty`, `sec-fetch-mode: cors`, `sec-fetch-site: same-origin` | Chrome client hints |
| `x-client-info` | `{"timezone":"Asia/Calcutta"}` |
| `x-request-lang` | `en` |
| `x-vip-restrict` | `0` |
| `x-no-high-risk-restrict` | `0` |
| `x-source` | empty |
| `x-u-aid` | random UUID |
| `Authorization` | `Bearer <mobile visitor token>` |
| `x-fetc-url` | `"h5sec\u00a0"` (note the trailing non-breaking space) |
| `x-fetch-thief` | `"everyday\u00a0"` (trailing NBSP) |

The two published headers (`x-fetc-url`, `x-fetch-thief`) come from the app's `PublishedHeaders`
mechanism and may be rotated by the server; `hx` refreshes them by re-reading the site when the
play API refuses a request (401/403/441 or an "upgrade notice" body). Keep them configurable.

`se` and `ep` are 0-based for movies (`se=0&ep=0`), 1-based for series (`se=1&ep=1`).

### 6.1 `detailPath`

A base62 encoding of the numeric `subjectId` using alphabet
`0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ` (standard positional base
conversion, most significant digit first). Example: `1654274595068805784` → `CFH5SVTAcY1`.
If the detail response happens to include a non-empty `detailUrl`, the last path segment of
`/detail/<segment>` can be used instead. The `Referer` must use this same `detailPath`.

### 6.2 Response

Envelope `{"code": 0, "data": {...}, "message": "ok"}`. `data`:

| Field | Meaning |
| --- | --- |
| `streams[]` | MP4 sources: `id`, `url`, `resolutions` (`"1080"`, sometimes `"1080,720"`), `format` (`"MP4"`), `codecName` (`"h264"`), `size` (bytes as string), `duration` (seconds), `vipLocked`, `signCookie`, `signHeaderKey` |
| `dash[]` | DASH sources with `url`, `signCookie` (`Edge-Cache-Cookie=...`), `signHeaderKey` (`X-MB-Token`), etc. |
| `hls[]` | HLS sources when present (not used by this web client) |
| `hasResource` | Whether a playable resource exists |
| `vipLocked` | Whether the episode is VIP-locked for this token |
| `freeNum`, `limited`, `limitedCode`, `shareUnlocked`, `playConfig`, `codecPriority` | Account/limits metadata. `playConfig.maxResolution` (e.g. 480) may be lower than the resolutions actually returned (1080 streams were still present and playable in testing). |

Example MP4 stream:

```json
{
  "id": "917372448910312616",
  "url": "https://bcdnxw.hakunaymatata.com/resource/<hash>.mp4?sign=<sig>&t=1798504241",
  "resolutions": "1080",
  "format": "MP4",
  "codecName": "h264",
  "size": "1499268646",
  "duration": 10689,
  "vipLocked": false
}
```

The stream `url` is short-lived (roughly one hour, tied to the `t=` Unix timestamp). Re-call the
play endpoint to get fresh URLs when playback fails or stalls. `webPlay` in `lib/mbox.js`
adds `detailPath` and `referer` to the payload for convenience.

### 6.3 Video CDN playback requirements

A `GET`/`HEAD` on a stream URL **must** include a `Referer` pointing at
`https://moviebox01.com/detail/<detailPath>` (and a browser-like `User-Agent`). Without it the CDN
returns HTTP **429**. Browsers do not let a page set `Referer` to another origin, so a web client
cannot play these URLs directly and needs a same-origin proxy (see section 8) that forwards the
`Range` header. With `Range: bytes=0-2047` the CDN answered `206 Partial Content`, `video/mp4`,
`Content-Range: bytes 0-2047/<size>`, body starting with `\x00\x00\x00 ftypisom`.

The DASH URLs additionally need the `signCookie` as a `Cookie` header and the `signHeaderKey`
header. They are not used by the bundled web client (MP4 streams are used instead).

## 7. Local proxy API (Vercel function)

The serverless function (`api/[...path].js` → `lib/api.js`) exposes a same-origin JSON/stream API
for the SPA (and for any other frontend):

| Route | Query | Returns |
| --- | --- | --- |
| `GET /` | — | SPA shell (`index.html`) |
| `GET /api/health` | — | `{ok, host, tokenLength, apiHosts}` |
| `GET /api/tabs` | — | Raw `bottom-tab` envelope (cached 5 min) |
| `GET /api/home` | `tabId=1`, `page=1` | Raw `tab-operating` envelope (cached 5 min) |
| `GET /api/search` | `q`, `page=1`, `perPage=20` (max 40) | Raw search envelope (cached 2 min) |
| `GET /api/suggest` | `q` | `{code:0, data:{items:[...]}}` |
| `GET /api/detail` | `id` or `subjectId` | Raw `get` envelope (cached 10 min) |
| `GET /api/season` | `id` or `subjectId` | Raw `season-info` envelope (cached 10 min) |
| `GET /api/play` | `subjectId`, `se=0`, `ep=0`, optional `detailPath` | `{code, message, data, detailPath, referer}` |
| `GET /api/captions` | `subjectId`, `resourceId`, optional `episode=0` | `{code:0, data:{captions:[{id,lan,lanName,url}]}}` where `url` is a local `/api/subtitle?...` URL |
| `GET /api/subtitle` | `url` (allow-listed subtitle CDN URL) | SRT fetched upstream and converted to `text/vtt` |
| `GET\|HEAD /api/stream` | `url` (allow-listed video CDN URL), `ref` (`moviebox01.com` Referer) | Streams upstream body; forwards `Range` and returns 206/416; passes through `Content-Type`, `Content-Range`, `Accept-Ranges`, `Content-Length` |
| `GET /api/image` | `url` (allow-listed image CDN URL, `*.aoneroom.com`) | Same-origin proxy for posters/backdrops/avatars; streams `image/*` with a 7-day `Cache-Control` |

Errors are JSON `{"error": "..."}` with HTTP 400 for bad input, 502 for upstream failures (or the
upstream 403/404/429 status for `/api/stream`). Upstream calls forward the browser-less client's
signed headers; the browser never sees the mobile secrets or visitor token.

Stream allow-list host suffixes: `.aoneroom.com`, `.hakunaymatata.com`, `.inmoviebox.com`
(subtitles also `.hakunaymatata.net`). Set `MOVIEBOX_ALLOW_ANY_STREAM_HOST=1` to disable the
allow-list if the CDN domains change. `ref` is restricted to `https://*.moviebox01.com/...`
and defaults to `https://moviebox01.com/`.

## 8. Errors, retries and quirks

- HTTP 440 with `ServiceNotAvailable` means the signature headers were rejected — usually an
  incomplete `x-client-info` or missing `x-client-status: 0`, or a stale token/host. Rotate host,
  re-login and retry.
- HTTP 401/441 on the H5 play endpoint means an expired visitor token (refresh via visitor-login)
  or rotated published headers (`x-fetc-url` / `x-fetch-thief`).
- HTTP 440/401 on one API host does not mean all hosts are broken; the client cycles
  `api6 → api4sg → api5 → api4 → api3`.
- Video stream URLs expire (about an hour); MP4 downloads require the `Referer`; direct browser
  playback fails with 429.
- Image URLs (`pbcdn.aoneroom.com`) work without Referer and allow CORS.
- The API mixes booleans, numbers and numeric strings between endpoints (`"True"` vs `true`,
  `"7.9"` vs `7.9`, `"size": "1499268646"`). Parse defensively.
- `x-client-info` values used here are synthetic (Pixel 8 / Android 14 / IN / Asia/Calcutta).
  Different region/timezone values may surface different catalogue/streams.

## 9. Reference implementation

- `lib/mbox.js` — self-contained Node client implementing everything in this spec:
  `ensureToken()`, `tabs()`, `homeTab()`, `search()`, `searchSuggest()`, `detail()`,
  `seasonInfo()`, `extCaptions()`, `streamCaptions()`, `webPlay()`, `headersFor()`.
- `lib/api.js` — API routes and image/stream/subtitle proxies built on that client.
- `lib/transport.js` — HTTP(S) transport with optional outbound proxy tunnel.

Useful public protocol notes that helped cross-check the decompiled code:
`mc-shizzy/moviebox-internal-api` (`OFFICIAL_API_DOCUMENTATION.md`) and
`walterwhite-69/Moviebox-API`.
