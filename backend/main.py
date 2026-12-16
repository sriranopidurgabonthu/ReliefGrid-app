"""ReliefGrid demo API: seeded state, rule-based agents, and an in-process bus."""
from __future__ import annotations

import asyncio
import heapq
import json
import math
import urllib.parse
import urllib.request
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from . import otp, supabase_auth
from .auth import (COOKIE_SECURE, DEMO_PASSWORD, DEMO_USERS, ROLES, SESSION_COOKIE, SESSION_HOURS, LoginIn, RegisterIn,
                   SignupIn, create_session, current_user, delete_session, hash_password, login_user, public_user,
                   require_roles, seed_users, signup_user, user_by_id)
from .config import CORS_ORIGINS, OPEN_METEO_URL, REGION, SUPABASE_ENABLED
from .db import db
from .live import geocode_place, route_live, status as live_status, weather_at, weather_live

ROOT = Path(__file__).parent
SEED = json.loads((ROOT / "data" / "seed.json").read_text(encoding="utf-8"))


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Message(BaseModel):
    id: str
    at: str
    sender: str
    recipient: str
    summary: str
    why: str
    kind: str = "info"


class MessageBus:
    """Minimal publish/subscribe bus shared by the specialised rule-based agents."""
    def __init__(self) -> None:
        self.subscribers: dict[str, list[Any]] = {}

    def subscribe(self, topic: str, handler: Any) -> None:
        self.subscribers.setdefault(topic, []).append(handler)

    def publish(self, topic: str, payload: dict[str, Any]) -> None:
        for handler in self.subscribers.get(topic, []):
            handler(payload)


class Agent:
    def __init__(self, bus: MessageBus, name: str) -> None:
        self.bus, self.name = bus, name

    def say(self, recipient: str, summary: str, why: str, kind: str = "info") -> None:
        self.bus.publish("agent.message", Message(id=str(uuid4()), at=now(), sender=self.name, recipient=recipient, summary=summary, why=why, kind=kind).model_dump())


class WeatherAgent(Agent):
    def __init__(self, bus: MessageBus) -> None: super().__init__(bus, "Weather Agent")
    def alert(self, scenario: dict[str, Any]) -> None:
        self.say("Routing Agent", f"{scenario['name']} alert · {len(scenario['blocked_roads'])} roads closed", scenario["description"], "hazard")


class DemandAgent(Agent):
    def __init__(self, bus: MessageBus) -> None: super().__init__(bus, "Demand Agent")
    def score(self, camp: dict[str, Any], item: str) -> tuple[int, dict[str, int]]:
        medical = 45 if item.lower() in {"medicine", "medical kit", "medicine kits"} else 0
        vulnerable = min(30, int((camp["children"] + camp["elderly"] + camp["patients"] * 2) / 18))
        population = min(20, int(camp["population"] / 80))
        urgency = 25 if camp["status"] in {"Critical", "Urgent"} else 8
        parts = {"Medical need": medical, "Vulnerable groups": vulnerable, "Population": population, "Camp urgency": urgency}
        return min(100, sum(parts.values())), parts


class SupplierAgent(Agent):
    def __init__(self, bus: MessageBus) -> None: super().__init__(bus, "Supplier Agent")
    def match(self, item: str, quantity: int, camp: dict[str, Any]) -> tuple[dict[str, Any], int] | None:
        choices = [(s, s["stock"].get(item.title(), 0)) for s in state["suppliers"]]
        choices = [(s, available) for s, available in choices if available > 0]
        if not choices: return None
        choices.sort(key=lambda pair: (pair[1] < quantity, distance(pair[0]["lat"], pair[0]["lng"], camp["lat"], camp["lng"])))
        return choices[0]


class RoutingAgent(Agent):
    def __init__(self, bus: MessageBus) -> None: super().__init__(bus, "Routing Agent")
    def route(self, vehicle: dict[str, Any], camp: dict[str, Any], reroute: bool = False) -> list[list[float]]:
        # Route on the seeded road graph and remove every edge marked closed.
        nodes = {node["id"]: node for node in state["road_nodes"]}
        start = min(nodes.values(), key=lambda n: distance(vehicle["lat"], vehicle["lng"], n["lat"], n["lng"]))
        target = min(nodes.values(), key=lambda n: distance(camp["lat"], camp["lng"], n["lat"], n["lng"]))
        graph: dict[str, list[tuple[str, float]]] = {node_id: [] for node_id in nodes}
        for road in state["roads"]:
            if road["name"] in state["blocked_roads"]: continue
            a, b = nodes[road["from"]], nodes[road["to"]]
            weight = distance(a["lat"], a["lng"], b["lat"], b["lng"])
            graph[road["from"]].append((road["to"], weight))
            graph[road["to"]].append((road["from"], weight))
        distances, previous = {start["id"]: 0.0}, {}
        queue = [(0.0, start["id"])]
        while queue:
            cost, node_id = heapq.heappop(queue)
            if node_id == target["id"]: break
            if cost > distances.get(node_id, math.inf): continue
            for neighbor, weight in graph[node_id]:
                candidate = cost + weight
                if candidate < distances.get(neighbor, math.inf):
                    distances[neighbor], previous[neighbor] = candidate, node_id
                    heapq.heappush(queue, (candidate, neighbor))
        if target["id"] not in distances:
            self.say("Coordinator Agent", f"No safe graph route for {vehicle['name']}", "Every graph path to the destination intersects a closed road. Coordinator review is required.", "approval")
            return []
        path, cursor = [target["id"]], target["id"]
        while cursor != start["id"]:
            cursor = previous[cursor]
            path.append(cursor)
        path.reverse()
        return [[vehicle["lat"], vehicle["lng"]], *[[nodes[key]["lat"], nodes[key]["lng"]] for key in path], [camp["lat"], camp["lng"]]]


class FleetAgent(Agent):
    def __init__(self, bus: MessageBus) -> None: super().__init__(bus, "Fleet Agent")
    def assign(self, quantity: int, supplier: dict[str, Any], camp: dict[str, Any]) -> dict[str, Any] | None:
        available = [v for v in state["vehicles"] if v["status"] in {"Available", "Standby"} and v["capacity"] >= quantity and v["fuel"] >= 20]
        if not available: return None
        available.sort(key=lambda v: distance(v["lat"], v["lng"], supplier["lat"], supplier["lng"]))
        return available[0]


class CoordinatorAgent(Agent):
    def __init__(self, bus: MessageBus) -> None: super().__init__(bus, "Coordinator Agent")
    def audit(self, action: str, details: dict[str, Any]) -> None:
        with db() as conn: conn.execute("INSERT INTO audit(at, actor, action, details) VALUES(?,?,?,?)", (now(), self.name, action, json.dumps(details)))


def distance(a: float, b: float, c: float, d: float) -> float:
    return math.hypot((a - c) * 111, (b - d) * 94)


state: dict[str, Any] = {}
feed: list[dict[str, Any]] = []
bus = MessageBus()


def record_message(message: dict[str, Any]) -> None:
    feed.insert(0, message)


bus.subscribe("agent.message", record_message)
weather_agent, demand_agent = WeatherAgent(bus), DemandAgent(bus)
supplier_agent, routing_agent, fleet_agent = SupplierAgent(bus), RoutingAgent(bus), FleetAgent(bus)
coordinator_agent = CoordinatorAgent(bus)


def reset_state() -> dict[str, Any]:
    global state, feed
    state = deepcopy(SEED)
    state.update({"region": REGION, "active_scenario": None, "blocked_roads": [], "flood_zones": [], "orders": [], "speed": 5,
                  "weather": {"rain": 8.4, "wind": 12, "source": "Cached forecast", "risk": "Moderate", "updated_at": now()},
                  "routes": {v["id"]: [] for v in state["vehicles"]}, "route_changes": [], "audit": []})
    feed = []
    for vehicle in state["vehicles"]:
        if vehicle["camp_id"]:
            camp = next(c for c in state["camps"] if c["id"] == vehicle["camp_id"])
            state["routes"][vehicle["id"]] = routing_agent.route(vehicle, camp)
    return state


reset_state()
seed_users()
if SUPABASE_ENABLED:
    supabase_auth.sync_demo_users(DEMO_USERS, DEMO_PASSWORD)
app = FastAPI(title="ReliefGrid API", version="1.0.0", description="Simulated emergency supply coordination demo")
app.add_middleware(CORSMiddleware, allow_origins=CORS_ORIGINS, allow_credentials=True, allow_methods=["*"], allow_headers=["*"])


class VerifyOtpIn(BaseModel):
    identifier: str = Field(min_length=3, max_length=254)
    code: str = Field(min_length=1, max_length=10)


def sign_in(user: dict[str, Any], response: Response, action: str) -> dict[str, Any]:
    token = create_session(user["id"])
    response.set_cookie(SESSION_COOKIE, token, max_age=SESSION_HOURS * 3600, httponly=True,
                        samesite="lax", secure=COOKIE_SECURE, path="/")
    actor = user["email"] or user.get("phone") or user["id"]
    coordinator_agent.audit(action, {"email": actor, "provider": "supabase" if SUPABASE_ENABLED else "local"})
    return user


def otp_challenge_or_sign_in(user: dict[str, Any], response: Response, action: str) -> dict[str, Any]:
    """Return a fresh OTP challenge for an unverified account, else sign in."""
    if otp.ENABLED:
        try:
            open_otp = otp.pending_by_user(user["id"])
            if open_otp:
                if otp.cooldown_remaining(open_otp["identifier"]) == 0:
                    otp.issue(open_otp["identifier"], user["id"], open_otp["phone"])
                return {"otp_required": True, "phone": open_otp["phone"], "identifier": open_otp["identifier"]}
        except otp.OtpError as exc:
            raise HTTPException(exc.status, exc.detail)
    return sign_in(user, response, action)


@app.post("/api/auth/login")
def login(payload: LoginIn, response: Response) -> dict[str, Any]:
    identifier = payload.login_id()
    if not identifier:
        raise HTTPException(422, "Enter your email address or phone number")
    user = login_user(identifier, payload.password)
    return otp_challenge_or_sign_in(user, response, "user_login")


@app.post("/api/auth/signup")
def signup(payload: SignupIn, response: Response) -> dict[str, Any]:
    try:
        user, otp_phone = signup_user(payload.name, payload.email, payload.phone, payload.password)
    except (supabase_auth.AuthError, otp.OtpError) as exc:
        raise HTTPException(exc.status, exc.detail)
    if not otp_phone:
        return sign_in(user, response, "user_signup")
    key = supabase_auth.split_identifier(payload.email)[1]
    try:
        otp.issue(key, user["id"], otp_phone)
    except otp.OtpError as exc:
        if exc.status == 503:
            raise HTTPException(503, "Your account is created, but the code could not be sent. Sign in and try again.")
        raise HTTPException(exc.status, exc.detail)
    return {"otp_required": True, "phone": otp_phone, "identifier": key}


@app.post("/api/auth/verify-otp")
def verify_otp(payload: VerifyOtpIn, response: Response) -> dict[str, Any]:
    if not otp.ENABLED:
        raise HTTPException(503, "Phone verification is not set up")
    try:
        key = supabase_auth.split_identifier(payload.identifier)[1]
        user_id = otp.verify(key, payload.code)
    except supabase_auth.AuthError as exc:
        raise HTTPException(exc.status, exc.detail)
    except otp.OtpError as exc:
        raise HTTPException(exc.status, exc.detail)
    user = user_by_id(user_id)
    if user is None:
        raise HTTPException(401, "Sign in again to get a new verification code.")
    return sign_in(user, response, "user_signup")


@app.post("/api/auth/logout")
def logout(request: Request, response: Response) -> dict[str, str]:
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        delete_session(token)
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"status": "signed out"}


@app.get("/api/auth/me")
def me(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    return user


@app.get("/api/auth/demo-accounts")
def demo_accounts() -> list[dict[str, str]]:
    return [{"email": user["email"], "name": user["name"], "role": user["role"]} for user in DEMO_USERS]


class UserUpdateIn(BaseModel):
    role: str = Field(min_length=2, max_length=30)
    org_id: str | None = Field(default=None, max_length=40)


@app.get("/api/auth/users")
def list_users(admin: dict[str, Any] = Depends(require_roles("admin"))) -> list[dict[str, Any]]:
    with db() as conn:
        rows = conn.execute("SELECT * FROM users ORDER BY created_at, email").fetchall()
    return [public_user(row) for row in rows]


@app.patch("/api/auth/users/{user_id}")
def update_user(user_id: str, payload: UserUpdateIn, admin: dict[str, Any] = Depends(require_roles("admin"))) -> dict[str, Any]:
    if payload.role not in ROLES:
        raise HTTPException(422, f"Role must be one of: {', '.join(ROLES)}")
    org_id = (payload.org_id or "").strip() or None
    postings = {"camp_operator": state["camps"], "supplier": state["suppliers"], "driver": state["vehicles"]}
    if payload.role in postings:
        ids = {item["id"] for item in postings[payload.role]}
        if org_id not in ids:
            raise HTTPException(422, f"Choose a valid {payload.role.replace('_', ' ')} posting")
    else:
        org_id = None
    with db() as conn:
        if conn.execute("SELECT 1 FROM users WHERE id = ?", (user_id,)).fetchone() is None:
            raise HTTPException(404, "User not found")
        conn.execute("UPDATE users SET role = ?, org_id = ? WHERE id = ?", (payload.role, org_id, user_id))
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    actor = updated["email"] or updated["phone"] or user_id
    coordinator_agent.audit("user_access_updated", {"user_id": user_id, "email": actor, "role": payload.role, "org_id": org_id, "by": admin["email"] or admin.get("phone")})
    return public_user(updated)


@app.post("/api/auth/users", status_code=201)
def create_user(payload: RegisterIn, admin: dict[str, Any] = Depends(require_roles("admin"))) -> dict[str, Any]:
    if payload.role not in ROLES:
        raise HTTPException(422, f"Role must be one of: {', '.join(ROLES)}")
    email = payload.email.strip().lower()
    with db() as conn:
        if conn.execute("SELECT 1 FROM users WHERE lower(email) = ?", (email,)).fetchone():
            raise HTTPException(409, "An account with this email already exists")
    auth_id = None
    if SUPABASE_ENABLED:
        try:
            auth_id = supabase_auth.create_email_user(email, payload.password, payload.name).get("id")
        except supabase_auth.AuthError as exc:
            raise HTTPException(exc.status, exc.detail)
    with db() as conn:
        user_id = f"USR-{uuid4().hex[:8].upper()}"
        conn.execute(
            "INSERT INTO users(id, email, name, role, org_id, password_hash, created_at, auth_id) VALUES(?,?,?,?,?,?,?,?)",
            (user_id, email, payload.name, payload.role, payload.org_id, hash_password(payload.password), now(), auth_id),
        )
    coordinator_agent.audit("user_created", {"email": email, "role": payload.role, "by": admin["email"]})
    return {"id": user_id, "email": email, "name": payload.name, "role": payload.role, "org_id": payload.org_id}


class StockIn(BaseModel):
    item: str = Field(min_length=2, max_length=30)
    quantity: int = Field(ge=0, le=100000)


class RequestIn(BaseModel):
    camp_id: str
    item: str = Field(min_length=2, max_length=30)
    quantity: int = Field(gt=0, le=5000)
    note: str = Field(default="", max_length=240)


class DecisionIn(BaseModel):
    note: str = Field(default="Coordinator review", max_length=240)


class ScenarioIn(BaseModel):
    scenario_id: str


COMMAND_ROLES = {"coordinator", "admin"}


def scoped_view(user: dict[str, Any]) -> dict[str, Any]:
    """Return only the rows this account may read.

    Coordinators and admins see the whole network. A camp operator sees its own camp,
    a supplier sees its own depot, and a driver sees its own vehicle. Hazard data stays
    visible because every view draws the same map.
    """
    role, org = user["role"], user.get("org_id")
    view = deepcopy(state)
    if role in COMMAND_ROLES:
        return view
    if role == "camp_operator":
        camps = [c for c in view["camps"] if c["id"] == org]
        orders = [o for o in view["orders"] if o["camp_id"] == org]
        vehicles = [v for v in view["vehicles"] if v.get("camp_id") == org]
        suppliers = view["suppliers"]
    elif role == "supplier":
        orders = [o for o in view["orders"] if o["supplier_id"] == org]
        camps = [c for c in view["camps"] if c["id"] in {o["camp_id"] for o in orders}]
        vehicles = [v for v in view["vehicles"] if v["id"] in {o["vehicle_id"] for o in orders}]
        suppliers = [s for s in view["suppliers"] if s["id"] == org]
    elif role == "driver":
        orders = [o for o in view["orders"] if o["vehicle_id"] == org]
        vehicles = [v for v in view["vehicles"] if v["id"] == org]
        camps = [c for c in view["camps"] if c["id"] in {o["camp_id"] for o in orders} | {v.get("camp_id") for v in vehicles}]
        suppliers = []
    else:
        orders, camps, vehicles, suppliers = [], [], [], []
    vehicle_ids = {v["id"] for v in vehicles}
    view.update({
        "camps": camps, "suppliers": suppliers, "vehicles": vehicles, "orders": orders,
        "routes": {vid: path for vid, path in view["routes"].items() if vid in vehicle_ids},
        "route_changes": [change for change in view["route_changes"] if change["vehicle_id"] in vehicle_ids],
    })
    return view


def scoped_feed(user: dict[str, Any]) -> list[dict[str, Any]]:
    """Agent messages about the entities this account can see."""
    if user["role"] in COMMAND_ROLES:
        return feed[:60]
    view = scoped_view(user)
    names = {item.get(key) for group in (view["camps"], view["suppliers"], view["vehicles"], view["orders"]) for item in group for key in ("id", "name")}
    names = {name for name in names if name}
    if not names:
        return []
    return [message for message in feed[:60] if any(name in f"{message['summary']} {message['why']}" for name in names)]


def scoped_audit(user: dict[str, Any]) -> list[dict[str, Any]]:
    """The full decision log for command roles, the account's own actions for everyone else."""
    with db() as conn:
        rows = conn.execute("SELECT at, actor, action, details FROM audit ORDER BY id DESC LIMIT 100").fetchall()
    entries = [{"at": at, "actor": actor, "action": action, "details": json.loads(details)} for at, actor, action, details in rows]
    if user["role"] in COMMAND_ROLES:
        return entries
    own = {value for value in (user.get("email"), user.get("phone")) if value}
    return [entry for entry in entries if own & {entry["details"].get("by"), entry["details"].get("email")}]


def get_state() -> dict[str, Any]:
    """Full snapshot for command-only write endpoints and the simulator."""
    return deepcopy(state)


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {"status": "ok", "region": REGION["name"], "providers": {"supabase": SUPABASE_ENABLED, "otp": otp.ENABLED}}


@app.get("/api/state")
def read_state(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]: return scoped_view(user)


@app.get("/api/suppliers")
def get_suppliers(user: dict[str, Any] = Depends(current_user)) -> list[dict[str, Any]]: return scoped_view(user)["suppliers"]


@app.post("/api/suppliers/{supplier_id}/stock")
def update_stock(supplier_id: str, payload: StockIn, user: dict[str, Any] = Depends(require_roles("supplier", "coordinator", "admin"))) -> dict[str, Any]:
    if user["role"] == "supplier" and user.get("org_id") != supplier_id:
        raise HTTPException(403, "Suppliers can only update their own depot")
    supplier = next((item for item in state["suppliers"] if item["id"] == supplier_id), None)
    if supplier is None:
        raise HTTPException(404, "Supplier not found")
    item = next((name for name in supplier["stock"] if name.lower() == payload.item.strip().lower()), None)
    if item is None:
        raise HTTPException(422, "Choose water, food, medicine, blankets, or fuel")
    previous = supplier["stock"][item]
    supplier["stock"][item] = payload.quantity
    supplier_agent.say("Coordinator Agent", f"{supplier['name']} stock updated · {item} {payload.quantity} units",
                       f"{user['name']} set {item} stock from {previous} to {payload.quantity} units.", "success")
    coordinator_agent.audit("stock_updated", {"supplier_id": supplier_id, "item": item, "from": previous, "to": payload.quantity,
                                               "by": user["email"] or user.get("phone")})
    return {"supplier_id": supplier_id, "item": item, "quantity": payload.quantity}


@app.get("/api/camps")
def get_camps(user: dict[str, Any] = Depends(current_user)) -> list[dict[str, Any]]: return scoped_view(user)["camps"]


@app.get("/api/vehicles")
def get_vehicles(user: dict[str, Any] = Depends(current_user)) -> list[dict[str, Any]]: return scoped_view(user)["vehicles"]


@app.get("/api/orders")
def get_orders(user: dict[str, Any] = Depends(current_user)) -> list[dict[str, Any]]: return scoped_view(user)["orders"]


@app.get("/api/agents/feed")
def get_feed(user: dict[str, Any] = Depends(current_user)) -> list[dict[str, Any]]: return scoped_feed(user)


@app.get("/api/agents/stream")
async def stream_updates(user: dict[str, Any] = Depends(current_user)) -> StreamingResponse:
    async def events():
        while True:
            # Push the complete demo snapshot so feed, GPS markers and hazards stay in sync.
            snapshot = scoped_view(user)
            yield f"data: {json.dumps({'state': snapshot, 'feed': scoped_feed(user)[:40]})}\n\n"
            await asyncio.sleep(1)
    return StreamingResponse(events(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/api/audit")
def get_audit(user: dict[str, Any] = Depends(current_user)) -> list[dict[str, Any]]:
    return scoped_audit(user)


@app.get("/api/integrations")
def get_integrations(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    """Key presence and last call result per provider. Never returns a key."""
    return live_status()


@app.get("/api/weather")
async def get_weather(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    live = await asyncio.to_thread(weather_live)
    if live:
        state["weather"] = {**live, "updated_at": now()}
        return state["weather"]
    params = urllib.parse.urlencode({"latitude": REGION["weather_latitude"], "longitude": REGION["weather_longitude"], "current": "precipitation,wind_speed_10m", "timezone": REGION["timezone"]})
    try:
        def fetch() -> dict[str, Any]:
            with urllib.request.urlopen(f"{OPEN_METEO_URL}?{params}", timeout=2) as response: return json.loads(response.read())
        current = (await asyncio.to_thread(fetch))["current"]
        rain, wind = float(current.get("precipitation", 0)), float(current.get("wind_speed_10m", 0))
        state["weather"] = {"rain": rain, "wind": wind, "source": "Open-Meteo live", "risk": "High" if rain > 12 else "Moderate" if rain > 4 else "Low", "updated_at": now()}
    except Exception:
        state["weather"]["source"] = "Cached fallback · simulated"
    return state["weather"]


@app.get("/api/location-check")
async def location_check(q: str = "", user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    """Check any city, state or address for live weather hazards and nearby demo incidents."""
    query = q.strip()
    if len(query) < 2:
        raise HTTPException(400, "Type a city, state or address to check.")
    place = await asyncio.to_thread(geocode_place, query)
    if not place:
        raise HTTPException(404, f"No place found for \u201c{query}\u201d. Try a city, state or full address.")
    live = await asyncio.to_thread(weather_at, place["lat"], place["lng"])
    incidents: list[dict[str, str]] = []
    center = REGION["center"]
    near_region = distance(place["lat"], place["lng"], center[0], center[1]) <= 60
    if near_region:
        if state.get("flood_zones"):
            incidents.append({"label": "Active flood zone (demo scenario)", "level": "bad", "detail": "This place is inside the current demo flood corridor."})
        for road_name in state.get("blocked_roads") or []:
            incidents.append({"label": f"{road_name} closed (demo scenario)", "level": "bad", "detail": "Blocked road in the demo region."})
        risky = [road["name"] for road in state.get("roads") or [] if road.get("risk") == "risky"]
        if risky:
            incidents.append({"label": f"{len(risky)} risky roads (demo scenario)", "level": "warn", "detail": ", ".join(risky[:3]) + ("\u2026" if len(risky) > 3 else "")})
    if live:
        rain, wind, temp = live["rain"], live["wind"], live["temp"]
        condition = (live.get("condition") or "").lower()
        if rain > 12:
            incidents.append({"label": f"Heavy rainfall \u00b7 {rain} mm/h", "level": "bad", "detail": "High flood risk. Avoid low-lying roads."})
        elif rain > 4:
            incidents.append({"label": f"Moderate rainfall \u00b7 {rain} mm/h", "level": "warn", "detail": "Waterlogging is possible on low roads."})
        if wind > 40:
            incidents.append({"label": f"High wind \u00b7 {wind} km/h", "level": "bad", "detail": "Secure shelters and avoid exposed routes."})
        elif wind > 25:
            incidents.append({"label": f"Strong wind \u00b7 {wind} km/h", "level": "warn", "detail": "Take care on bridges and open roads."})
        for word, label, level in (("thunder", "Thunderstorm", "bad"), ("storm", "Storm", "warn"), ("fog", "Low visibility \u00b7 fog", "warn"), ("mist", "Low visibility \u00b7 mist", "warn"), ("smoke", "Smoke in the air", "warn"), ("haze", "Haze", "warn"), ("dust", "Dust in the air", "warn"), ("sand", "Sand in the air", "warn")):
            if word in condition:
                incidents.append({"label": label, "level": level, "detail": f"Reported condition: {live['condition']}."})
                break
        if temp >= 40:
            incidents.append({"label": f"High heat \u00b7 {temp}\u00b0C", "level": "warn", "detail": "High heat risk for field teams."})
    level = "bad" if any(item["level"] == "bad" for item in incidents) else "warn" if incidents else "ok"
    providers = [place["provider"]] + (["OpenWeather live"] if live else [])
    return {"query": query, "place": place, "weather": live, "incidents": incidents, "level": level,
            "demo_region": near_region, "source": " \u00b7 ".join(providers), "checked_at": now()}


@app.post("/api/simulate/disaster")
def simulate_disaster(payload: ScenarioIn, user: dict[str, Any] = Depends(require_roles("coordinator", "admin"))) -> dict[str, Any]:
    scenario = next((item for item in state["scenarios"] if item["id"] == payload.scenario_id), None)
    if scenario is None: raise HTTPException(404, "Unknown scenario")
    state["active_scenario"] = scenario["id"]
    state["blocked_roads"] = scenario["blocked_roads"]
    state["flood_zones"] = [scenario["zone"]]
    state["route_changes"] = []
    weather_agent.alert(scenario)
    affected = [v for v in state["vehicles"] if v["status"] == "En route"][:3]
    for vehicle in affected:
        camp = next(c for c in state["camps"] if c["id"] == vehicle["camp_id"])
        previous = state["routes"].get(vehicle["id"], [])
        recalculated = routing_agent.route(vehicle, camp, True)
        state["routes"][vehicle["id"]] = recalculated
        km = lambda points: round(sum(distance(a[0], a[1], b[0], b[1]) for a, b in zip(points, points[1:])), 1)
        delay = 12 + vehicle["progress"] % 17
        state["route_changes"].append({"vehicle_id": vehicle["id"], "vehicle_name": vehicle["name"], "old_route": previous, "new_route": recalculated,
                                        "old_km": km(previous), "new_km": km(recalculated), "eta_change_minutes": delay,
                                        "risk_avoided": "Flood corridor → Safe roads"})
        routing_agent.say("Fleet Agent", f"{vehicle['name']} rerouted · safe detour now active", f"Closed roads {', '.join(state['blocked_roads'])} intersect the original corridor. New route avoids the flood polygon.", "reroute")
        fleet_agent.say("Coordinator Agent", f"{vehicle['name']} ETA updated · +{delay} min", "Detour distance and current road conditions added to travel time.", "warning")
        for order in state["orders"]:
            if order.get("vehicle_id") == vehicle["id"]: order["status"] = "Rerouted"
        coordinator_agent.audit("route_rerouted", {"vehicle_id": vehicle["id"], "old_route": previous, "new_route": state["routes"][vehicle["id"]], "roads": state["blocked_roads"]})
    coordinator_agent.say("Coordinator Agent", f"Human review recommended · {len(affected)} active deliveries rerouted", "Flood alerts automatically recalculate routes. Review medical priority or risky-zone decisions before dispatch.", "approval")
    return get_state()


@app.post("/api/simulate/reset")
def reset_simulation(user: dict[str, Any] = Depends(require_roles("coordinator", "admin"))) -> dict[str, Any]:
    snapshot = reset_state()
    coordinator_agent.audit("simulation_reset", {"scenario": "baseline"})
    coordinator_agent.say("Coordinator Agent", "Baseline scenario restored", "The coordinator reset simulated roads, orders, inventory and vehicle state.", "success")
    return snapshot


@app.post("/api/simulate/tick")
def tick(user: dict[str, Any] = Depends(require_roles("coordinator", "admin"))) -> dict[str, Any]:
    for vehicle in state["vehicles"]:
        if vehicle["status"] != "En route": continue
        vehicle["progress"] = min(100, vehicle["progress"] + state["speed"] * 0.65)
        if vehicle["progress"] >= 100:
            vehicle["status"] = "Available"
            camp = next((c for c in state["camps"] if c["id"] == vehicle.get("camp_id")), None)
            for order in state["orders"]:
                if order.get("vehicle_id") == vehicle["id"] and order["status"] in {"Dispatched", "In transit", "Rerouted"}:
                    order["status"] = "Delivered"
                    if camp:
                        camp["status"] = "Stable"
                        remaining = camp.get("needs", {}).get(order["item"])
                        if remaining is not None:
                            camp["needs"][order["item"]] = max(0, remaining - order["quantity"])
                            if camp["needs"][order["item"]] == 0: del camp["needs"][order["item"]]
                    coordinator_agent.say("Coordinator Agent", f"{vehicle['name']} delivery completed", "GPS progress reached the destination and the camp need was marked fulfilled.", "success")
    return get_state()


@app.post("/api/simulate/speed/{speed}")
def set_speed(speed: int, user: dict[str, Any] = Depends(require_roles("coordinator", "admin"))) -> dict[str, int]:
    if speed not in {1, 5, 20}: raise HTTPException(400, "Speed must be 1x, 5x, or 20x")
    state["speed"] = speed
    return {"speed": speed}


@app.post("/api/requests")
def create_request(payload: RequestIn, user: dict[str, Any] = Depends(require_roles("camp_operator", "coordinator", "admin"))) -> dict[str, Any]:
    if user["role"] == "camp_operator" and user.get("org_id") and user["org_id"] != payload.camp_id:
        raise HTTPException(403, "Camp operators can only request supplies for their own camp")
    camp = next((c for c in state["camps"] if c["id"] == payload.camp_id), None)
    if not camp: raise HTTPException(404, "Camp not found")
    if payload.item.title() not in {"Water", "Food", "Medicine", "Blankets", "Fuel"}: raise HTTPException(422, "Choose water, food, medicine, blankets, or fuel")
    score, breakdown = demand_agent.score(camp, payload.item)
    demand_agent.say("Supplier Agent", f"{camp['name']} request prioritized · score {score}", f"Priority = medical need {breakdown['Medical need']} + vulnerable groups {breakdown['Vulnerable groups']} + population {breakdown['Population']} + camp urgency {breakdown['Camp urgency']}.", "priority")
    match = supplier_agent.match(payload.item, payload.quantity, camp)
    if not match: raise HTTPException(409, "No supplier has this item in stock")
    supplier, available = match
    quantity = min(payload.quantity, available)
    if available < payload.quantity:
        supplier_agent.say("Coordinator Agent", f"Partial stock available · {quantity} of {payload.quantity} units", f"Nearest stocked supplier has {available} units; remaining demand needs an alternative supplier.", "warning")
    supplier["stock"][payload.item.title()] -= quantity
    supplier_agent.say("Fleet Agent", f"{supplier['name']} reserved {quantity} {payload.item.lower()} units", f"This supplier is the nearest one with available stock for {camp['name']}.", "success")
    vehicle = fleet_agent.assign(quantity, supplier, camp)
    if not vehicle:
        supplier["stock"][payload.item.title()] += quantity
        raise HTTPException(409, "No available vehicle has enough capacity and fuel")
    needs_approval = score >= 70 or payload.item.title() == "Medicine" or bool(state["blocked_roads"])
    route = routing_agent.route(vehicle, camp)
    live_route = route_live((supplier["lat"], supplier["lng"]), (camp["lat"], camp["lng"]))
    vehicle.update({"status": "Awaiting approval" if needs_approval else "En route", "camp_id": camp["id"], "progress": 0})
    state["routes"][vehicle["id"]] = route
    order = {"id": f"RG-{uuid4().hex[:6].upper()}", "camp_id": camp["id"], "camp_name": camp["name"], "item": payload.item.title(), "quantity": quantity,
             "supplier_id": supplier["id"], "supplier_name": supplier["name"], "vehicle_id": vehicle["id"], "vehicle_name": vehicle["name"],
             "status": "Reserved" if needs_approval else "In transit", "score": score, "score_breakdown": breakdown, "requires_approval": needs_approval,
             "route": route, "live_route": live_route, "created_at": now(), "note": payload.note}
    state["orders"].insert(0, order)
    coordinator_agent.say("Coordinator Agent", f"{order['id']} {('awaiting approval' if needs_approval else 'dispatched')} · {vehicle['name']} → {camp['name']}", "Medical priority or elevated risk requires coordinator approval before dispatch." if needs_approval else "Supplier stock reserved, suitable vehicle assigned, and safe route calculated.", "approval" if needs_approval else "success")
    with db() as conn:
        conn.execute("INSERT INTO requests(id, at, camp_id, item, quantity) VALUES(?,?,?,?,?)", (order["id"], order["created_at"], camp["id"], order["item"], quantity))
    coordinator_agent.audit("request_created", {"order_id": order["id"], "camp_id": camp["id"], "item": order["item"], "quantity": quantity, "score": score, "by": user["email"]})
    return order


def decision(order_id: str, approved: bool, note: str, actor: str = "Coordinator Agent") -> dict[str, Any]:
    order = next((o for o in state["orders"] if o["id"] == order_id), None)
    if not order: raise HTTPException(404, "Order not found")
    if order["status"] not in {"Reserved", "Awaiting approval"}: raise HTTPException(409, "This order is no longer awaiting review")
    order["status"] = "Dispatched" if approved else "Failed"
    order["requires_approval"] = False
    vehicle = next(v for v in state["vehicles"] if v["id"] == order["vehicle_id"])
    if approved:
        vehicle["status"] = "En route"
        coordinator_agent.say("Coordinator Agent", f"{order_id} approved · {vehicle['name']} dispatched", note, "success")
    else:
        vehicle["status"], vehicle["camp_id"], vehicle["progress"] = "Available", None, 0
        supplier = next(s for s in state["suppliers"] if s["id"] == order["supplier_id"])
        supplier["stock"][order["item"]] += order["quantity"]
        coordinator_agent.say("Coordinator Agent", f"{order_id} held · stock reservation released", note, "warning")
    coordinator_agent.audit("order_approved" if approved else "order_overridden", {"order_id": order_id, "note": note, "by": actor})
    return order


@app.post("/api/orders/{order_id}/approve")
def approve(order_id: str, payload: DecisionIn, user: dict[str, Any] = Depends(require_roles("coordinator", "admin"))) -> dict[str, Any]:
    return decision(order_id, True, payload.note, user["email"])


@app.post("/api/orders/{order_id}/override")
def override(order_id: str, payload: DecisionIn, user: dict[str, Any] = Depends(require_roles("coordinator", "admin"))) -> dict[str, Any]:
    return decision(order_id, False, payload.note, user["email"])


@app.get("/api/metrics")
def metrics(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
    delivered = len([o for o in state["orders"] if o["status"] == "Delivered"])
    total = len(state["orders"])
    in_use = len([v for v in state["vehicles"] if v["status"] == "En route"])
    met = min(100, 62 + delivered * 9 + len([o for o in state["orders"] if o["status"] in {"Reserved", "Dispatched", "In transit", "Rerouted"}]) * 3)
    return {"vehicles_used": in_use, "delivery_minutes": 46 if state["active_scenario"] else 34, "fuel_used": 128 + len(state["orders"]) * 18,
            "demand_met": met, "baseline_demand_met": max(30, met - 24), "baseline_minutes": 71 if state["active_scenario"] else 58,
            "time_saved_minutes": (71 if state["active_scenario"] else 58) - (46 if state["active_scenario"] else 34),
            "delivered": delivered, "open_requests": len([c for c in state["camps"] if c["needs"]])}

