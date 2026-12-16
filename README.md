# ReliefGrid

ReliefGrid is a live-demo-ready emergency response and supply coordination platform. The demo uses simulated regional data. **Not for real emergency decisions.** Weather can use Open-Meteo when available; the seeded scenario, routing and agent workflows run offline without API keys.

## Run it

Requirements: Node.js 20+, npm, and Python 3.11+.

```powershell
npm install
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm run dev
```

On macOS/Linux, use `.venv/bin/python -m pip install -r requirements.txt` after creating the virtual environment.

Open [http://localhost:3000](http://localhost:3000). One `npm run dev` command starts the Next.js app and FastAPI service together. The backend API is available at [http://localhost:8010/docs](http://localhost:8010/docs).

## Sign in

The app opens on a sign-in screen. Every account uses the demo password `relief123`.

| Email | Role | Sees |
| --- | --- | --- |
| `coordinator@reliefgrid.local` | Coordinator | Whole network, scenarios, approvals |
| `admin@reliefgrid.local` | Administrator | Whole network, scenarios, approvals, account creation |
| `camp@reliefgrid.local` | Camp operator | CAMP-01 only, own requests |
| `supplier@reliefgrid.local` | Supplier | SUP-01 depot and its orders |
| `driver@reliefgrid.local` | Driver | V-01 and its assigned route |

The session is an httpOnly cookie (`rg_session`, 12 hours). Every API read and write needs it. The API filters each response to the rows the signed-in role may see, and it rejects actions outside that role. Set `COOKIE_SECURE=1` when you serve the app over HTTPS.

### Supabase sign-in and new accounts

When `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are set in `.env`, the sign-in screen uses Supabase Auth.

- The sign-in screen has two modes: **Sign in** and **Create account**.
- Sign in takes an email address or phone number plus a password. It never creates an account. A wrong password or an unknown account returns an error.
- Create account takes full name, email, phone number, password and password confirmation. It creates the account in Supabase, then sends a 6-digit OTP to the phone. New accounts get the `driver` role with no vehicle or depot, so they see no data until an admin assigns a role and org id from the **Team** screen.
- When `SENT_DM_API_KEY` is set, a new account must verify the phone before it gets a session. The API sends the code with the Sent template `verify_code_2` and accepts it at `POST /api/auth/verify-otp`. The code expires in 10 minutes and allows 5 wrong tries. Resend waits 30 seconds between codes. Existing accounts and all demo accounts sign in without a code.
- Demo accounts are copied to Supabase on API start, so they keep working. Use the demo account buttons to fill the sign-in form.
- Only the API talks to Supabase and Sent. The browser never sees those keys. If the Supabase keys are empty, sign-in and sign-up use the local database.

## Live data keys

The demo runs with seeded data and no keys. Add keys to switch on live data.

1. Copy `.env.example` to `.env`.
2. Get a free OpenWeather key at [home.openweathermap.org/api_keys](https://home.openweathermap.org/api_keys) and set `OPENWEATHER_API_KEY`.
3. Get a free Mapbox token at [account.mapbox.com/access-tokens](https://account.mapbox.com/access-tokens) and set `MAPBOX_ACCESS_TOKEN`.
4. Restart `npm run dev`.

| Key | Used for | Without the key |
| --- | --- | --- |
| `OPENWEATHER_API_KEY` | Live rain and wind for the hazard monitor | Open-Meteo, then the cached forecast |
| `MAPBOX_ACCESS_TOKEN` | Live driving distance and time for each new request | The seeded road graph |
| `SUPABASE_URL` | Supabase project URL for sign-in | Local demo accounts only |
| `SUPABASE_ANON_KEY` | Password sign-in with Supabase Auth | Local demo accounts only |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only account creation and demo account sync | Local demo accounts only |
| `SENT_DM_API_KEY` | Phone OTP for new accounts through Sent | New accounts skip the OTP step |
| `COOKIE_SECURE` | Set to `1` on HTTPS so the session cookie is Secure | Cookie works on HTTP only |

The **Live integrations** panel on the command center shows LIVE, KEY ERROR or DEMO for each provider. `GET /api/integrations` returns `key` (a key is set) and `ok` (the last call worked) per provider, and never returns a key. A bad or expired key falls back to the demo data and logs a warning in the API output; the app does not crash.

## What is included

- Dark command center with a live OpenStreetMap view, hazard polygons, closed-road overlays, supplier/camp/vehicle markers, route lines, layer controls and entity details.
- Three deterministic disaster scenarios that close roads, create flood zones, publish agent alerts and reroute at least three active vehicles.
- Weather monitor with Open-Meteo lookup and a cached simulated fallback.
- Supplier inventory search, stock reservation, partial stock handling, and reservation release when an order is held.
- Rule-based Weather, Demand, Supplier, Routing, Fleet and Coordinator agents. Their messages flow through a shared in-process publish/subscribe bus and appear in the activity feed with reasoning.
- Camp request intake, priority scores, vehicle assignment, simulated GPS progress (1× / 5× / 20×), delivery completion, coordinator approvals and overrides.
- Supplier, relief camp and driver views, low-bandwidth mode, an SQLite decision audit log, and a baseline comparison panel.
- Eight suppliers, eight camps, ten vehicles, a named road overlay and three prebuilt hazards in `backend/data/seed.json`.

All contact details are omitted; driver names are abbreviated. The map uses public OpenStreetMap tiles when a network is available. Seeded routes and the scenario simulator work without a routing service or API keys.

## Deploy

The app has two parts. Deploy the API first, then the web app.

1. **API (FastAPI).** Host `Dockerfile` or `render.yaml` on a server host, for example Render. The API needs a long-running server and a disk for `backend/reliefgrid.db`. Set the start command to `uvicorn backend.main:app --host 0.0.0.0 --port $PORT`. Add the keys from `.env` as host environment variables. Set `COOKIE_SECURE=1`, because the host serves HTTPS. For a persistent disk, mount it and set `RELIEFGRID_DB` to a path on the disk, for example `/var/data/reliefgrid.db`. Check `GET /api/health` on the public URL.
2. **Web (Next.js) on Vercel.** Import this folder as a Vercel project. Set `API_ORIGIN` to the public API URL, for example `https://reliefgrid-api.onrender.com`. The Next.js rewrite sends `/api/*` to that URL, so the browser still uses one origin and the session cookie works.
3. **Check.** Open the Vercel URL, sign in with a demo account, and create a test account with OTP.

Without a server host for the API, the Vercel web app cannot reach the API.

## Configure the region

Edit `backend/config.py` to set the region name, map center, zoom, weather coordinates and time zone. Replace `backend/data/seed.json` to customize the demo suppliers, camps, fleet, and scenarios.

## Architecture

```mermaid
flowchart LR
  UI[Next.js App Router\nReact Leaflet · Recharts] <-->|REST / polling| API[FastAPI · Pydantic]
  API --> Agents[Rule-based agent classes]
  Agents --> Bus[In-process publish / subscribe bus]
  Bus --> Feed[Activity feed + audit]
  API --> DB[(SQLite audit + request log)]
  API --> Seed[Seeded JSON + region config]
  API -. optional live lookup .-> Weather[Open-Meteo]
  UI -. public map tiles .-> OSM[OpenStreetMap]
```

## 2–3 minute demo

1. Start on the command center and point out the camp, supplier, vehicle and route layers. The KPI cards show active demand, fleet activity and a seeded comparison against the static baseline.
2. Select **River overflow** in Scenario Control and click **Inject event**. A red flood zone and road closures appear; Weather, Routing and Fleet agents explain the alert, three reroutes and updated ETAs.
3. Click **Create relief request**, choose a camp and submit a medical kit or medicine request. The Demand Agent displays its score breakdown, the Supplier Agent reserves stock, and the Coordinator flags the medical dispatch for review.
4. Expand **Why?**, approve the dispatch and use the 20× simulator speed to advance delivery progress. Watch the order status and agent feed update.
5. Switch to Supplier, Relief Camp and Driver views; open **Decision log** to inspect timestamps and human actions. Compare delivery time and demand met with the no-AI baseline.

## API highlights

`POST /api/auth/login` (accepts `identifier`, or `email` or `phone`, plus `password`), `POST /api/auth/signup` (name, email, phone, password), `POST /api/auth/verify-otp`, `POST /api/auth/logout`, `GET /api/auth/me`, `GET /api/auth/demo-accounts`, `GET /api/auth/users` and `PATCH /api/auth/users/{id}` (admin only: list accounts and set role and posting), `POST /api/auth/users` (admin only), `POST /api/suppliers/{id}/stock` (supplier own depot, coordinator or admin), `GET /api/state`, `GET /api/suppliers`, `GET /api/camps`, `GET /api/vehicles`, `GET /api/orders`, `GET /api/agents/feed`, `GET /api/agents/stream` (SSE), `GET /api/audit`, `GET /api/metrics`, `GET /api/weather`, `GET /api/integrations`, `POST /api/simulate/disaster`, `POST /api/simulate/reset`, `POST /api/simulate/tick`, `POST /api/requests`, `POST /api/orders/{id}/approve`, and `POST /api/orders/{id}/override`.

Smoke tests: `bash scripts/auth-smoke.sh` (login and write protection), `bash scripts/rbac-smoke.sh` (read filtering per role) and `bash scripts/live-smoke.sh` (live key wiring and fallback). Each one starts its own API on a spare port and stops it again.
