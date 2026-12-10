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

`GET /api/state`, `GET /api/suppliers`, `GET /api/camps`, `GET /api/vehicles`, `GET /api/orders`, `GET /api/agents/feed`, `GET /api/agents/stream` (SSE), `GET /api/audit`, `GET /api/metrics`, `GET /api/weather`, `POST /api/simulate/disaster`, `POST /api/simulate/reset`, `POST /api/simulate/tick`, `POST /api/requests`, `POST /api/orders/{id}/approve`, and `POST /api/orders/{id}/override`.
