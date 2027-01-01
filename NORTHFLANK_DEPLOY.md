# Deploy SOMU MOVIE BOX on Northflank (free Sandbox, always-on)

Northflank's **Developer Sandbox** is the closest free alternative to Render for this app:

- **$0/month** within the Sandbox allowance (up to **$20/month** of Northflank Cloud resources).
- **Always on — no sleeping / no cold starts.**
- Regions include **Asia Southeast (Singapore)** and **Asia South (Delhi)** — both work with
  MovieBox (US / EU / Hong Kong are geo-blocked).
- Deploys straight from GitHub using the existing `Dockerfile`.
- **A valid payment method is required at sign-up** (verification only; usage within the $20
  Sandbox cap is not charged).

Video bytes still go through the Vercel relay (`https://somu-moviebox.vercel.app/api/stream`), so
Northflank only serves small gzipped API responses, static files and the Telegram bot.

---

## 1. What you need

1. A **Northflank account** — <https://app.northflank.com/signup>. Choose the **Developer Sandbox**
   plan and add a payment method under **Billing → Payment methods** (required before creating
   resources).
2. The GitHub repo **`rpush3976-rgb/SOMU-MOVIE-APP`** (private, branch `master`) — connect GitHub
   when Northflank asks. The public repo `rpush3976-rgb/SOMU-MOVIE` also works if you set
   `TELEGRAM_BOT_TOKEN` in the environment.
3. The **Telegram bot token** from @BotFather (`TELEGRAM_BOT_TOKEN`).
   The Docker build excludes `telegram-token.txt` (`.dockerignore`), so the bot reads the token from
   the runtime environment variable on Northflank.

---

## 2. Create the project (dashboard)

1. Northflank dashboard → **Create Project**.
2. Name: `somu-movie-box`
3. Deployment target: **Northflank Cloud**
4. Region: **Asia Southeast — Singapore** (`asia-southeast`)
   (or **Asia South — Delhi** `asia-south-delhi`).
   > The region is fixed when the project is created and cannot be changed later. Pick Singapore or
   > Delhi — do **not** pick US / Europe / Australia.
5. **Create Project**.

---

## 3. Create the combined service

Inside the project → **Create Service** → **Combined Service** (build from Git + run).

| Setting | Value |
| --- | --- |
| Name | `somu-movie-box` |
| Repository | `SOMU-MOVIE-APP` (branch `master`) |
| Build type | **Dockerfile** |
| Dockerfile path | `/Dockerfile` |
| Build context / workdir | `/` |
| Resources / plan | **`nf-compute-20`** (0.2 vCPU, 512 MB RAM — $5.40/mo, inside the $20 cap) |
| Instances | `1` |

### Networking / port

Northflank normally detects `EXPOSE 8090` from the Dockerfile. Verify under **Networking**:

- Port: **8090**
- Protocol: **HTTP**
- Accessibility: **Public**
- Name: **`http`**

### Runtime environment variables

Add these under **Environment / Runtime variables**:

| Variable | Value |
| --- | --- |
| `PORT` | `8090` |
| `HOST` | `0.0.0.0` |
| `STREAM_RELAY_URL` | `https://somu-moviebox.vercel.app` |
| `TELEGRAM_BOT_TOKEN` | your BotFather token (mark as secret) |
| `PUBLIC_URL` | leave unset for the first deploy; add it in step 4 after you get the URL |

Do **not** set `SOMU_DISABLE_BOT=1` or `TELEGRAM_WEBHOOK=1`.
`SOMU_KEEPALIVE` is not needed — Northflank services are always on.

### Health checks (optional but recommended)

Under **Advanced → Health checks**:

- **Readiness probe** — HTTP GET, path `/api/health`, port `8090`, initial delay `5s`,
  period `10s`, timeout `3s`, failure threshold `3`.
- **Liveness probe** — HTTP GET, path `/api/health`, port `8090`, initial delay `30s`,
  period `20s`, timeout `3s`, failure threshold `3`.

Click **Create Service**. The first build takes about 1–3 minutes (no pip/npm dependencies are
installed).

---

## 4. Set `PUBLIC_URL` after the first deploy

1. Open the service → **Networking** → the public port `http` shows a generated URL like:

   ```
   https://http--somu-movie-box--somu-movie-box--xxxxxxxx.code.run
   ```

2. Copy that exact URL (no trailing slash).
3. Go to **Environment** → add/update:

   ```
   PUBLIC_URL=https://http--somu-movie-box--somu-movie-box--xxxxxxxx.code.run
   ```

4. Save / deploy the change. This makes the Telegram bot's **Watch Online / Web App** buttons and
   fallback stream links point to Northflank. Without it the bot falls back to
   `http://127.0.0.1:8090`, which does not work in Telegram.

---

## 5. Verify

```bash
URL=https://http--somu-movie-box--somu-movie-box--xxxxxxxx.code.run

curl -sS "$URL/api/health"
# Expect: ok:true, release:"2027-01-01.4", streamRelay:"https://somu-moviebox.vercel.app",
#         bot.configured:true, bot.running:true, bot.username:"somumovieboxbot"

curl -sS --compressed "$URL/api/search?q=avatar&page=1&perPage=5" | head -c 300
# Expect: gzipped JSON with results

curl -sSI "$URL/" | head -n 5
# Expect: HTTP/2 200
```

Then check:

- **Website**: open the `code.run` URL on your phone → Home loads, posters load from the image CDN,
  search works, and playing a title requests `https://somu-moviebox.vercel.app/api/stream?...`
  (not the Northflank domain).
- **Telegram**: send `/start` to @somumovieboxbot → menu appears; the Web App button opens the
  Northflank URL; `/download` buttons point to the Vercel relay.

---

## 6. Optional: deploy with the Northflank CLI

`northflank-service.json` in the repo root is a ready service definition for the official CLI.
Create the project in the dashboard first (so you can choose the region), then:

```bash
npm install -g @northflank/cli
northflank login
northflank put service combined \
  --projectId "$PROJECT_ID" \
  --noDefaults -o json \
  --file northflank-service.json
```

Then open the service in the dashboard, add `TELEGRAM_BOT_TOKEN` (secret) and `PUBLIC_URL`
(as above), and let it redeploy.

---

## 7. Cost and bandwidth notes

- **Sandbox cap**: $20/month of resources included. `nf-compute-20` (0.2 vCPU / 512 MB) is
  **$5.40/month**, leaving room for builds and small egress. If the app runs out of memory, switch
  to `nf-compute-50` (0.5 vCPU / 1 GB, **$12/month**) — still inside the cap.
- **Egress** is billed at $0.06/GB against the $20 cap, but with the Vercel relay, video bytes do not
  pass through Northflank; only gzipped JSON (search ~9 KB), static files and bot messages do.
- **Telegram previews**: the bot first sends the relay URL to Telegram (`sendVideo` with `video` URL)
  so the video is fetched through Vercel, not uploaded from Northflank. Only if Telegram rejects the
  URL does it fall back to a direct upload (max 45 MB).
- No persistent volume or database is needed. The bot watchlist is stored under `/tmp`.

---

## 8. Troubleshooting

| Symptom | Fix |
| --- | --- |
| Search/play returns `440` / `Service not available in current region` | Project was created in a blocked region (US/EU). Create a new project in **Singapore** or **Delhi** — region cannot be changed. |
| `bot.configured: false` in `/api/health` | `TELEGRAM_BOT_TOKEN` is missing. The Docker build excludes `telegram-token.txt`; add the env var and redeploy. |
| `502` / readiness probe failing | Make sure a public HTTP port `8090` exists and `PORT=8090`, `HOST=0.0.0.0`. Health path is `/api/health`. |
| Telegram Web App button opens `127.0.0.1:8090` | Set `PUBLIC_URL` to your `https://...code.run` URL and redeploy. |
| Build fails | Build type must be **Dockerfile**, path `/Dockerfile`, work dir `/`. |
| Payment method prompt blocks sign-up | Northflank Sandbox requires card verification. Without a card, stay on Render after the 1 Jan reset, or try Railway Free. |

---

## Rollback / running both

Nothing in the app hard-codes Northflank:

- The stream relay defaults to `https://somu-moviebox.vercel.app` regardless of host.
- Render (`render.yaml`) still works after the monthly bandwidth reset (1 Jan, 00:00 UTC /
  05:30 IST). With video on the Vercel relay and posters on the image CDN, Render's 5 GB/month
  outbound quota is no longer a problem for normal use.
- You can run Northflank and Render side by side and switch the link you share at any time.
