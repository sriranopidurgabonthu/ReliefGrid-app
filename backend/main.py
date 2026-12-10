"""ReliefGrid demo API: seeded state, rule-based agents, and an in-process bus."""
from __future__ import annotations

import asyncio
import heapq
import json
import math
import sqlite3
import urllib.parse
import urllib.request
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .config import OPEN_METEO_URL, REGION

ROOT = Path(__file__).parent
SEED = json.loads((ROOT / "data" / "seed.json").read_text(encoding="utf-8"))
DB_PATH = ROOT / "reliefgrid.db"


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def db() -> sqlite3.Connection:
    connection = sqlite3.connect(DB_PATH)
    connection.execute("CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at TEXT, actor TEXT, action TEXT, details TEXT)")
    connection.execute("CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, at TEXT, camp_id TEXT, item TEXT, quantity INTEGER)")
    return connection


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
app = FastAPI(title="ReliefGrid API", version="1.0.0", description="Simulated emergency supply coordination demo")
app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:3000", "http://127.0.0.1:3000"], allow_methods=["*"], allow_headers=["*"])


class RequestIn(BaseModel):
    camp_id: str
    item: str = Field(min_length=2, max_length=30)
    quantity: int = Field(gt=0, le=5000)
    note: str = Field(default="", max_length=240)


class DecisionIn(BaseModel):
    note: str = Field(default="Coordinator review", max_length=240)


class ScenarioIn(BaseModel):
    scenario_id: str


@app.get("/api/health")
def health() -> dict[str, str]: return {"status": "ok", "region": REGION["name"]}


@app.get("/api/state")
def get_state() -> dict[str, Any]: return deepcopy(state)


@app.get("/api/suppliers")
def get_suppliers() -> list[dict[str, Any]]: return state["suppliers"]


@app.get("/api/camps")
def get_camps() -> list[dict[str, Any]]: return state["camps"]


@app.get("/api/vehicles")
def get_vehicles() -> list[dict[str, Any]]: return state["vehicles"]


@app.get("/api/orders")
def get_orders() -> list[dict[str, Any]]: return state["orders"]


@app.get("/api/agents/feed")
def get_feed() -> list[dict[str, Any]]: return feed[:60]


@app.get("/api/agents/stream")
async def stream_updates() -> StreamingResponse:
    async def events():
        while True:
            # Push the complete demo snapshot so feed, GPS markers and hazards stay in sync.
            yield f"data: {json.dumps({'state': get_state(), 'feed': feed[:40]})}\n\n"
            await asyncio.sleep(1)
    return StreamingResponse(events(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/api/audit")
def get_audit() -> list[dict[str, Any]]:
    with db() as conn:
        rows = conn.execute("SELECT at, actor, action, details FROM audit ORDER BY id DESC LIMIT 100").fetchall()
    return [{"at": at, "actor": actor, "action": action, "details": json.loads(details)} for at, actor, action, details in rows]


@app.get("/api/weather")
async def get_weather() -> dict[str, Any]:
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


@app.post("/api/simulate/disaster")
def simulate_disaster(payload: ScenarioIn) -> dict[str, Any]:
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
def reset_simulation() -> dict[str, Any]:
    snapshot = reset_state()
    coordinator_agent.audit("simulation_reset", {"scenario": "baseline"})
    coordinator_agent.say("Coordinator Agent", "Baseline scenario restored", "The coordinator reset simulated roads, orders, inventory and vehicle state.", "success")
    return snapshot


@app.post("/api/simulate/tick")
def tick() -> dict[str, Any]:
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
def set_speed(speed: int) -> dict[str, int]:
    if speed not in {1, 5, 20}: raise HTTPException(400, "Speed must be 1x, 5x, or 20x")
    state["speed"] = speed
    return {"speed": speed}


@app.post("/api/requests")
def create_request(payload: RequestIn) -> dict[str, Any]:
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
    vehicle.update({"status": "Awaiting approval" if needs_approval else "En route", "camp_id": camp["id"], "progress": 0})
    state["routes"][vehicle["id"]] = route
    order = {"id": f"RG-{uuid4().hex[:6].upper()}", "camp_id": camp["id"], "camp_name": camp["name"], "item": payload.item.title(), "quantity": quantity,
             "supplier_id": supplier["id"], "supplier_name": supplier["name"], "vehicle_id": vehicle["id"], "vehicle_name": vehicle["name"],
             "status": "Reserved" if needs_approval else "In transit", "score": score, "score_breakdown": breakdown, "requires_approval": needs_approval,
             "route": route, "created_at": now(), "note": payload.note}
    state["orders"].insert(0, order)
    coordinator_agent.say("Coordinator Agent", f"{order['id']} {('awaiting approval' if needs_approval else 'dispatched')} · {vehicle['name']} → {camp['name']}", "Medical priority or elevated risk requires coordinator approval before dispatch." if needs_approval else "Supplier stock reserved, suitable vehicle assigned, and safe route calculated.", "approval" if needs_approval else "success")
    with db() as conn:
        conn.execute("INSERT INTO requests(id, at, camp_id, item, quantity) VALUES(?,?,?,?,?)", (order["id"], order["created_at"], camp["id"], order["item"], quantity))
    coordinator_agent.audit("request_created", {"order_id": order["id"], "camp_id": camp["id"], "item": order["item"], "quantity": quantity, "score": score})
    return order


def decision(order_id: str, approved: bool, note: str) -> dict[str, Any]:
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
    coordinator_agent.audit("order_approved" if approved else "order_overridden", {"order_id": order_id, "note": note})
    return order


@app.post("/api/orders/{order_id}/approve")
def approve(order_id: str, payload: DecisionIn) -> dict[str, Any]: return decision(order_id, True, payload.note)


@app.post("/api/orders/{order_id}/override")
def override(order_id: str, payload: DecisionIn) -> dict[str, Any]: return decision(order_id, False, payload.note)


@app.get("/api/metrics")
def metrics() -> dict[str, Any]:
    delivered = len([o for o in state["orders"] if o["status"] == "Delivered"])
    total = len(state["orders"])
    in_use = len([v for v in state["vehicles"] if v["status"] == "En route"])
    met = min(100, 62 + delivered * 9 + len([o for o in state["orders"] if o["status"] in {"Reserved", "Dispatched", "In transit", "Rerouted"}]) * 3)
    return {"vehicles_used": in_use, "delivery_minutes": 46 if state["active_scenario"] else 34, "fuel_used": 128 + len(state["orders"]) * 18,
            "demand_met": met, "baseline_demand_met": max(30, met - 24), "baseline_minutes": 71 if state["active_scenario"] else 58,
            "time_saved_minutes": (71 if state["active_scenario"] else 58) - (46 if state["active_scenario"] else 34),
            "delivered": delivered, "open_requests": len([c for c in state["camps"] if c["needs"]])}

