"use client";

import dynamic from "next/dynamic";
import type { FocusTarget, MapCommand } from "@/components/MapView";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

const MapView = dynamic(() => import("@/components/MapView"), { ssr: false, loading: () => <div className="map-loading"><span className="pulse-dot" /> Loading response map…</div> });
type AnyRecord = Record<string, any>;
type SessionUser = { id: string; email: string; phone?: string | null; name: string; role: string; org_id: string | null };
const initialLayers = { floods: true, roads: true, suppliers: true, camps: true, vehicles: true, routes: true };
const fallback: AnyRecord = { region: { name: "Godavari Basin · Riverbend District", center: [16.52,80.64] }, suppliers: [], camps: [], vehicles: [], scenarios: [], routes: {}, flood_zones: [], blocked_roads: [], orders: [], weather: { rain: 8.4, wind: 12, source: "Cached forecast", risk: "Moderate" }, active_scenario: null, speed: 5 };
const fmtTime = (value?: string) => value ? new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(value)) : "--:--";
const roleLabels: Record<string, string> = { admin: "Administrator", coordinator: "Coordinator", camp_operator: "Camp operator", supplier: "Supplier", driver: "Driver" };
const roleLabel = (role?: string) => role ? roleLabels[role] ?? role : "Signed in";
const landingViews: Record<string, string> = { camp_operator: "Relief Camp", supplier: "Supplier", driver: "Driver" };
const landingView = (role: string) => landingViews[role] ?? "Command Center";
const initials = (name: string) => name ? name.split(/[\s.]+/).filter(Boolean).map(part => part[0]).join("").slice(0, 2).toUpperCase() : "AC";
type MapLocation = { key: string; kind: "camp" | "supplier" | "vehicle" | "road"; glyph: string; name: string; detail: string; status: string; tone: string; lat: number; lng: number; entity: AnyRecord; };
type PlaceCheck = { id: string; name: string; full_name: string; weather: AnyRecord | null; incidents: { label: string; level: string; detail: string }[]; level: string; source: string; checked_at: string; demo_region: boolean };

async function api(path: string, init?: RequestInit) {
  const response = await fetch(`/api/${path}`, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) }, cache: "no-store" });
  if (response.status === 401 && !path.startsWith("auth/")) { await fetch("/api/auth/logout", { method: "POST" }).catch(() => {}); window.location.assign("/login"); throw new Error("Session expired. Sign in again."); }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.detail ?? `Request failed (${response.status})`);
  return body;
}

export default function Home() {
  const [data, setData] = useState<AnyRecord>(fallback);
  const [metrics, setMetrics] = useState<AnyRecord>({});
  const [feed, setFeed] = useState<AnyRecord[]>([]);
  const [audit, setAudit] = useState<AnyRecord[]>([]);
  const [layers, setLayers] = useState<Record<string, boolean>>(initialLayers);
  const [role, setRole] = useState("Command Center");
  const [isRunning, setIsRunning] = useState(true);
  const [speed, setSpeed] = useState(5);
  const [selected, setSelected] = useState<AnyRecord | null>(null);
  const [selectedKind, setSelectedKind] = useState("");
  const [whyId, setWhyId] = useState<string | null>(null);
  const [showRequest, setShowRequest] = useState(false);
  const [showAudit, setShowAudit] = useState(false);
  const [showTeam, setShowTeam] = useState(false);
  const [stockEdit, setStockEdit] = useState<{ supplier: string; item: string; quantity: string } | null>(null);
  const [scenario, setScenario] = useState("");
  const [supplierQuery, setSupplierQuery] = useState("");
  const [mapQuery, setMapQuery] = useState("");
  const [mapSearchOpen, setMapSearchOpen] = useState(false);
  const [mapFocus, setMapFocus] = useState<FocusTarget | null>(null);
  const [mapCommand, setMapCommand] = useState<MapCommand | null>(null);
  const [placeLoading, setPlaceLoading] = useState(false);
  const [placeError, setPlaceError] = useState("");
  const mapSearchRef = useRef<HTMLInputElement>(null);
  const [supplierItem, setSupplierItem] = useState("All supplies");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [online, setOnline] = useState(true);
  const [lowBandwidth, setLowBandwidth] = useState(false);
  const [request, setRequest] = useState({ camp_id: "CAMP-01", item: "Medicine", quantity: "24", note: "" });
  const [weather, setWeather] = useState<AnyRecord>(fallback.weather);
  const [me, setMe] = useState<SessionUser | null>(null);
  const [integrations, setIntegrations] = useState<AnyRecord>({});
  const canCommand = me?.role === "coordinator" || me?.role === "admin";
  const canRequest = canCommand || me?.role === "camp_operator";

  const refresh = useCallback(async (tick = false) => {
    // Only command roles may advance the simulation. Every other role reads the snapshot.
    const advance = tick && canCommand;
    try {
      const [snapshot, nextFeed, nextMetrics] = await Promise.all([api(advance ? "simulate/tick" : "state", advance ? { method: "POST" } : undefined), api("agents/feed"), api("metrics")]);
      setData(snapshot); setFeed(nextFeed); setMetrics(nextMetrics); setSpeed(snapshot.speed ?? 5); setOnline(true); setError("");
    } catch (e) { setOnline(false); setError(e instanceof Error ? e.message : "API unavailable. Start the app with npm run dev."); }
  }, [canCommand]);

  useEffect(() => { void refresh(); const id = window.setInterval(() => void refresh(isRunning), 2200); return () => window.clearInterval(id); }, [isRunning, refresh]);
  useEffect(() => {
    const stream = new EventSource("/api/agents/stream");
    stream.onmessage = event => {
      try { const update = JSON.parse(event.data); setData(update.state); setFeed(update.feed); setOnline(true); }
      catch { /* Ignore a malformed update and keep the latest good snapshot. */ }
    };
    stream.onerror = () => setOnline(false);
    return () => stream.close();
  }, []);
  useEffect(() => { const load = () => { void api("weather").then(setWeather).catch(() => setWeather(fallback.weather)); void api("integrations").then(setIntegrations).catch(() => {}); }; load(); const id = window.setInterval(load, 60000); return () => window.clearInterval(id); }, []);
  useEffect(() => { void api("auth/me").then((user: SessionUser) => { setMe(user); setRole(landingView(user.role)); if (user.role === "camp_operator" && user.org_id) setRequest(current => ({ ...current, camp_id: user.org_id as string })); }).catch(() => void signOut()); }, []);
  useEffect(() => { if (!notice) return; const id = window.setTimeout(() => setNotice(""), 3800); return () => window.clearTimeout(id); }, [notice]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        mapSearchRef.current?.focus();
        setMapSearchOpen(true);
      }
      if (event.key === "Escape") {
        setShowRequest(false);
        setShowAudit(false);
        setShowTeam(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const camps = data.camps ?? [], suppliers = data.suppliers ?? [], vehicles = data.vehicles ?? [], orders = data.orders ?? [], scenarios = data.scenarios ?? [];
  const pending = orders.filter((order: AnyRecord) => order.requires_approval || order.status === "Reserved");
  const driverVehicles = vehicles.filter((v: AnyRecord) => v.status === "En route" || (me?.role === "driver" && v.id === me.org_id));
  const activeHazards = data.flood_zones?.length ?? 0;
  const filteredSuppliers = suppliers.filter((s: AnyRecord) => {
    const q = supplierQuery.toLowerCase();
    return (!q || s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)) && (supplierItem === "All supplies" || (s.stock?.[supplierItem] ?? 0) > 0);
  });
  const mapLocations = useMemo<MapLocation[]>(() => {
    const nodes = data.road_nodes ?? [], roads = data.roads ?? [], blocked: string[] = data.blocked_roads ?? [];
    const list: MapLocation[] = [];
    for (const c of camps) list.push({ key: `camp-${c.id}`, kind: "camp", glyph: "⌂", name: c.name, detail: `Camp · ${c.population?.toLocaleString()} people · ${c.patients} patients`, status: c.status ?? "Camp", tone: c.status === "Critical" ? "tone-bad" : c.status === "Urgent" ? "tone-warn" : "", lat: c.lat, lng: c.lng, entity: c });
    for (const s of suppliers) list.push({ key: `supplier-${s.id}`, kind: "supplier", glyph: "▣", name: s.name, detail: `${s.kind} · Open ${s.open}`, status: s.open ? "Open" : "Depot", tone: "", lat: s.lat, lng: s.lng, entity: s });
    for (const v of vehicles) list.push({ key: `vehicle-${v.id}`, kind: "vehicle", glyph: "↗", name: v.name, detail: `${v.type} · ${v.driver} · Fuel ${v.fuel}%`, status: v.status ?? "Vehicle", tone: v.status === "En route" ? "tone-move" : v.status === "Awaiting approval" ? "tone-warn" : "", lat: v.lat, lng: v.lng, entity: v });
    for (const road of roads) {
      const from = nodes.find((n: AnyRecord) => n.id === road.from), to = nodes.find((n: AnyRecord) => n.id === road.to);
      if (!from || !to) continue;
      const closed = blocked.includes(road.name);
      const status = closed ? "Closed" : road.risk === "risky" ? "Risky" : "Safe";
      const tone = closed ? "tone-bad" : road.risk === "risky" ? "tone-warn" : "";
      list.push({ key: `road-${road.name}`, kind: "road", glyph: "═", name: road.name, detail: `${from.name} → ${to.name}`, status, tone, lat: (from.lat + to.lat) / 2, lng: (from.lng + to.lng) / 2, entity: { id: road.name, name: road.name, status, detail: `${from.name} → ${to.name}` } });
    }
    return list;
  }, [camps, suppliers, vehicles, data.road_nodes, data.roads, data.blocked_roads]);
  const mapResults = useMemo(() => {
    const q = mapQuery.trim().toLowerCase();
    if (!q) return mapLocations;
    return mapLocations.filter(item => `${item.name} ${item.detail} ${item.status}`.toLowerCase().includes(q));
  }, [mapQuery, mapLocations]);
  function closeMapSearch() {
    setMapSearchOpen(false);
    mapSearchRef.current?.blur();
  }
  function pickMapLocation(item: MapLocation) {
    setMapFocus({ lat: item.lat, lng: item.lng });
    setSelected(item.entity);
    setSelectedKind(item.kind);
    closeMapSearch();
  }
  async function checkPlace(query: string) {
    const q = query.trim();
    if (q.length < 2 || placeLoading) return;
    setPlaceLoading(true);
    setPlaceError("");
    try {
      const result = await api(`location-check?q=${encodeURIComponent(q)}`);
      const place = result.place;
      setMapFocus({ lat: place.lat, lng: place.lng, zoom: place.zoom });
      const check: PlaceCheck = { id: "LIVE CHECK", name: place.name, full_name: place.full_name, weather: result.weather, incidents: result.incidents ?? [], level: result.level, source: result.source, checked_at: result.checked_at, demo_region: result.demo_region };
      setSelected(check);
      setSelectedKind("place");
      closeMapSearch();
    } catch (e) {
      setPlaceError(e instanceof Error ? e.message : "Location check failed. Try again.");
    } finally {
      setPlaceLoading(false);
    }
  }

  async function action(path: string, init?: RequestInit, success = "Updated") {
        try { await api(path, init); await refresh(); void api("integrations").then(setIntegrations).catch(() => {}); setNotice(success); return true; }
    catch (e) { setError(e instanceof Error ? e.message : "Action failed"); return false; }
  }
  async function signOut() {
    try { await api("auth/logout", { method: "POST" }); } catch { /* The cookie may already be gone; leave for the login screen anyway. */ }
    window.location.assign("/login");
  }
  async function injectScenario() {
    const selectedScenario = scenario || scenarios[0]?.id;
    if (!selectedScenario) return;
    if (await action("simulate/disaster", { method: "POST", body: JSON.stringify({ scenario_id: selectedScenario }) }, "Disaster scenario injected · routes recalculated")) setScenario(selectedScenario);
  }
  async function submitRequest(event: FormEvent) {
    event.preventDefault();
    const ok = await action("requests", { method: "POST", body: JSON.stringify({ ...request, quantity: Number(request.quantity) }) }, "Request matched · approval decision is ready");
    if (ok) setShowRequest(false);
  }
  async function setDemoSpeed(value: number) { setSpeed(value); await action(`simulate/speed/${value}`, { method: "POST" }, `Simulation speed set to ${value}×`); }
  async function openAudit() { try { setAudit(await api("audit")); setShowAudit(true); } catch { setError("Audit log is unavailable."); } }
  async function decide(order: AnyRecord, approve: boolean) {
    const endpoint = `orders/${order.id}/${approve ? "approve" : "override"}`;
    if (await action(endpoint, { method: "POST", body: JSON.stringify({ note: approve ? "Approved by command coordinator" : "Held by command coordinator" }) }, approve ? `${order.id} approved for dispatch` : `${order.id} held · reservation released`)) setSelected(null);
  }
  async function saveStock(event: FormEvent, supplier: AnyRecord) {
    event.preventDefault();
    if (!stockEdit) return;
    const ok = await action(`suppliers/${supplier.id}/stock`, { method: "POST", body: JSON.stringify({ item: stockEdit.item, quantity: Number(stockEdit.quantity) }) }, `${supplier.name} stock updated`);
    if (ok) setStockEdit(null);
  }

  const chartData = useMemo(() => [
    { time: "06:00", coordinated: 18, baseline: 14 }, { time: "08:00", coordinated: 34, baseline: 25 }, { time: "10:00", coordinated: 52, baseline: 38 },
    { time: "12:00", coordinated: 69, baseline: 49 }, { time: "14:00", coordinated: metrics.demand_met ?? 76, baseline: metrics.baseline_demand_met ?? 56 },
  ], [metrics]);

  return <main className={`app-shell ${lowBandwidth ? "low-bandwidth" : ""}`}>
    <header className="topbar">
      <div className="brand"><div className="brand-mark"><span>R</span></div><div><div className="brand-name">relief<span>grid</span></div><div className="brand-sub">RESPONSE NETWORK <i>●</i> LIVE</div></div></div>
      <div className="top-region"><span className="pin-small">⌖</span><span>{data.region?.name ?? fallback.region.name}</span><span className="chevron">⌄</span></div>
      <div className="top-right"><span className={`connection ${online ? "connected" : "disconnected"}`}><i />{online ? "SYSTEMS ONLINE" : "API OFFLINE"}</span><button className="icon-button" title="Low bandwidth mode" aria-label="Toggle low bandwidth mode" aria-pressed={lowBandwidth} onClick={() => setLowBandwidth(!lowBandwidth)}>◉</button>{me && <span className="user-chip"><b>{me.name}</b><small>{roleLabel(me.role)}</small></span>}<button className="avatar" title={me ? `${me.name} · ${me.email || me.phone || ""}` : "Signed in"} aria-label={me ? `Signed in as ${me.name}` : "Signed in"}>{initials(me?.name ?? "")}</button>{me?.role === "admin" && <button className="logout-button" onClick={() => setShowTeam(true)}>Team</button>}<button className="logout-button" onClick={() => void signOut()}>Sign out</button></div>
    </header>
    <div className="demo-strip"><span className="shield">◆</span><b>DEMO ENVIRONMENT</b><span>Simulated data · Not for real emergency decisions</span><span className="strip-right"><i className="live-dot" /> ALL SYSTEMS NOMINAL</span></div>

    <nav className="view-tabs">{["Command Center", "Relief Camp", "Supplier", "Driver"].map((item, i) => <button key={item} className={`view-tab ${role === item ? "active" : ""}`} onClick={() => setRole(item)}><span className="tab-icon">{["◫", "⌂", "▣", "↗"][i]}</span>{item}{item === "Command Center" && pending.length > 0 && <b className="tab-count">{pending.length}</b>}</button>)}<div className="tab-actions"><span className="current-time">{new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date())} IST</span><button className="audit-link" onClick={openAudit}>◷ &nbsp;Decision log</button></div></nav>

    {error && <div className="error-banner" role="alert"><span>Connection issue · {error}</span><button onClick={() => void refresh()}>Retry ↻</button></div>}
    {notice && <div className="toast" role="status"><span>✓</span>{notice}<button onClick={() => setNotice("")}>×</button></div>}

    <section className="metrics-row">
      <Metric label="ACTIVE HAZARDS" value={String(activeHazards).padStart(2,"0")} detail={activeHazards ? "Flood zone · 3 roads closed" : "No active hazard zones"} icon="⌁" tone={activeHazards ? "red" : "green"} />
      <Metric label="OPEN REQUESTS" value={String(camps.filter((c: AnyRecord) => c.needs && Object.keys(c.needs).length > 0).length).padStart(2,"0")} detail="Across 8 relief camps" icon="⌂" tone="amber" />
      <Metric label="VEHICLES EN ROUTE" value={String(vehicles.filter((v: AnyRecord) => v.status === "En route").length).padStart(2,"0")} detail={`${vehicles.filter((v: AnyRecord) => v.status === "Available").length} ready to dispatch`} icon="↗" tone="blue" />
      <Metric label="DEMAND MET" value={`${metrics.demand_met ?? 76}%`} detail={`+${(metrics.demand_met ?? 76) - (metrics.baseline_demand_met ?? 52)}% vs static baseline`} icon="◒" tone="purple" progress={metrics.demand_met ?? 76} />
    </section>

    {role === "Command Center" && <div className="main-grid">
      <section className="map-card panel">
        <div className="panel-head map-head"><div><div className="eyebrow">OPERATIONS MAP <span className="live-label"><i />LIVE</span></div><div className="map-subtitle">Situational overview <span>·</span> Updated just now</div></div><div className="map-head-actions"><button className={`small-control ${isRunning ? "selected" : ""}`} disabled={!canCommand} title={canCommand ? "Pause or resume live updates" : "Needs the coordinator or admin role"} onClick={() => setIsRunning(!isRunning)}>{isRunning ? "Ⅱ" : "▶"} {isRunning ? "Pause" : "Resume"}</button><button className="small-control" disabled={!canCommand} title={canCommand ? "Restore the baseline scenario" : "Needs the coordinator or admin role"} onClick={() => void action("simulate/reset", { method: "POST" }, "Baseline scenario restored")}>↺ Reset</button><button className="more-button" onClick={() => void openAudit()} aria-label="Open decision audit log">···</button></div></div>
        <div className="map-wrap"><MapView center={(data.region?.center ?? fallback.region.center) as [number,number]} focus={mapFocus} command={mapCommand} camps={camps} suppliers={suppliers} vehicles={vehicles} routes={data.routes ?? {}} routeChanges={data.route_changes ?? []} floodZones={data.flood_zones ?? []} blockedRoads={data.blocked_roads ?? []} roadNodes={data.road_nodes ?? []} roads={data.roads ?? []} layers={layers} onSelect={(entity, kind) => { setSelected(entity); setSelectedKind(kind); }} />
          <div className="map-search" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setMapSearchOpen(false); }}><span>⌕</span><input ref={mapSearchRef} value={mapQuery} placeholder="Search or check any address…" aria-label="Search locations or check any address" onFocus={() => setMapSearchOpen(true)} onChange={e => { setMapQuery(e.target.value); setPlaceError(""); setMapSearchOpen(true); }} onKeyDown={e => { if (e.key === "Escape") { setMapSearchOpen(false); e.currentTarget.blur(); } if (e.key === "Enter" && mapQuery.trim().length >= 2) { const exact = mapResults.length === 1 ? mapResults[0] : null; if (exact) pickMapLocation(exact); else void checkPlace(mapQuery); } }} /><kbd>⌘ K</kbd>{mapSearchOpen && <div className="map-results" role="listbox" aria-label="Locations">{mapResults.map(item => <button key={item.key} type="button" className="map-result" role="option" aria-selected={false} onClick={() => pickMapLocation(item)}><span className={`map-result-icon kind-${item.kind}`}>{item.glyph}</span><span className="map-result-main"><b>{item.name}</b><small>{item.detail}</small></span><span className={`map-result-status ${item.tone}`}>{item.status}</span></button>)}{mapResults.length === 0 && <div className="map-result-empty">No saved location matches “{mapQuery}”.</div>}{mapQuery.trim().length >= 2 && <button type="button" className="map-result map-result-check" role="option" aria-selected={false} disabled={placeLoading} onClick={() => void checkPlace(mapQuery)}><span className="map-result-icon kind-place">{placeLoading ? "…" : "⌖"}</span><span className="map-result-main"><b>{placeLoading ? "Checking live conditions…" : `Check “${mapQuery.trim()}”`}</b><small>Any city, state or address · live weather and incidents</small></span><span className="map-result-status tone-move">CHECK</span></button>}{placeError && <div className="map-result-empty map-result-error">{placeError}</div>}</div>}</div>
          <div className="map-live-badge"><i /> LIVE TRACKING <b>{vehicles.filter((v: AnyRecord) => v.status === "En route").length} UNITS</b></div>
          {(data.route_changes?.length ?? 0) > 0 && <div className="route-diff"><div className="route-diff-title"><i/> ROUTE COMPARISON <b>{data.route_changes.length} REROUTED</b></div>{data.route_changes.slice(0,3).map((change: AnyRecord) => <div className="route-diff-row" key={change.vehicle_id}><b>{change.vehicle_name}</b><span>{change.old_km} → {change.new_km} km <i>·</i> +{change.eta_change_minutes}m</span></div>)}<small>Faded line = original · purple = safe detour · flood corridor avoided</small></div>}
          <div className="map-zoom"><button title="Zoom in" aria-label="Zoom in" onClick={() => setMapCommand({ type: "in" })}>+</button><button title="Zoom out" aria-label="Zoom out" onClick={() => setMapCommand({ type: "out" })}>−</button><button title="Back to demo region" aria-label="Back to demo region" onClick={() => { setSelected(null); setSelectedKind(""); setMapCommand({ type: "region" }); }}>⌖</button></div>
          <div className="map-credit">© OpenStreetMap contributors</div>
          <div className="map-legend"><div className="legend-title">MAP KEY</div><span><i className="dot green" />Supplier</span><span><i className="dot coral" />Relief camp</span><span><i className="dot blue" />Vehicle</span><span><i className="line green-line" />Safe road</span><span><i className="line red-line" />Blocked road</span></div>
          {selected && <div className={`entity-pop ${selectedKind === "place" ? "place-pop" : ""}`}><button className="close-pop" onClick={() => setSelected(null)}>×</button><div className="eyebrow">{selectedKind.toUpperCase()} · {selected.id}</div><b>{selected.name}</b>{selectedKind === "camp" && <p>{selected.population?.toLocaleString()} residents · {selected.status}<br/>Patients {selected.patients} · Children {selected.children}</p>}{selectedKind === "supplier" && <p>Water {selected.stock?.Water} · Food {selected.stock?.Food}<br/>Medicine {selected.stock?.Medicine} · {selected.open}</p>}{selectedKind === "vehicle" && <p>{selected.driver} · {selected.fuel}% fuel<br/>{selected.status} · {Math.round(selected.progress)}% complete</p>}{selectedKind === "road" && <p>{selected.status} road<br/>{selected.detail}</p>}{selectedKind === "place" && <div className="place-detail"><p className="place-address">{selected.full_name}</p>{selected.weather ? <div className="place-weather"><span><b>{selected.weather.temp}°C</b>Temp</span><span><b>{selected.weather.rain}</b>mm/h rain</span><span><b>{selected.weather.wind}</b>km/h wind</span></div> : <p>Live weather is off. Add OPENWEATHER_API_KEY in .env to see weather hazards.</p>}<div className={`place-level level-${selected.level}`}>{selected.level === "ok" ? "✓ No active hazards found" : selected.level === "bad" ? "⚠ Incident risk found" : "• Watch conditions"}</div>{selected.incidents.length > 0 && <ul className="place-incidents">{selected.incidents.map((incident: PlaceCheck["incidents"][number], index: number) => <li key={index} className={`incident-${incident.level}`}><b>{incident.label}</b><small>{incident.detail}</small></li>)}</ul>}<p className="place-note">{selected.demo_region ? "Includes demo scenario incidents near the demo region. " : ""}Live weather from OpenWeather. This is not an official emergency alert.</p><p className="place-source">{selected.source} · {fmtTime(selected.checked_at)}</p></div>}</div>}
        </div>
        <div className="map-footer"><div className="layer-toggles"><span className="footer-label">LAYERS</span>{[["floods","Flood zones"],["roads","Roads"],["suppliers","Suppliers"],["camps","Camps"],["vehicles","Vehicles"],["routes","Routes"]].map(([key,label]) => <button key={key} className={`layer-toggle ${layers[key] ? "on" : ""}`} onClick={() => setLayers({ ...layers, [key]: !layers[key] })}><i />{label}</button>)}</div><div className="map-scale"><span className="scale-line" />2 km</div></div>
      </section>
      <aside className="right-column">
        <section className="panel simulator"><div className="panel-head"><div><div className="eyebrow">SCENARIO CONTROL</div><div className="panel-title">Disaster simulator</div></div><span className="sim-icon">⌁</span></div><p>Inject an event to test the network response.</p><div className="sim-row"><select value={scenario} disabled={!canCommand} onChange={e => setScenario(e.target.value)}><option value="">Choose a scenario…</option>{scenarios.map((s: AnyRecord) => <option key={s.id} value={s.id}>{s.name}</option>)}</select><button className="simulate-button" disabled={!canCommand} title={canCommand ? "Inject the selected scenario" : "Needs the coordinator or admin role"} onClick={() => void injectScenario()}>Inject event <span>↗</span></button></div><div className="sim-scenarios">{scenarios.map((s: AnyRecord) => <button key={s.id} disabled={!canCommand} className={data.active_scenario === s.id ? "scenario-active" : ""} onClick={() => setScenario(s.id)}><span className="scenario-dot" />{s.name}</button>)}</div><div className="sim-note"><span>ⓘ</span>{data.active_scenario ? `${data.blocked_roads?.length ?? 0} road closures · ${data.flood_zones?.length ?? 0} flood zone active` : "Simulation runs entirely offline with seeded data"}</div></section>
        <section className="panel weather-panel"><div className="panel-head"><div><div className="eyebrow">HAZARD MONITOR <span className="live-label"><i />SYNCED</span></div><div className="panel-title">Weather conditions</div></div><span className="weather-icon">☁</span></div><div className="weather-values"><div><b>{weather.rain ?? 8.4}<small> mm</small></b><span>Rainfall / hr</span></div><div><b>{weather.wind ?? 12}<small> km/h</small></b><span>Wind speed</span></div><div><b className={weather.risk === "High" ? "risk-high" : ""}>{weather.risk ?? "Moderate"}</b><span>Flood risk</span></div></div><div className="weather-source"><span className="weather-check">✓</span>{weather.source ?? "Cached forecast · simulated"}<span>{fmtTime(weather.updated_at)}</span></div></section>
        <SourcesPanel integrations={integrations} />
        <section className="panel approvals-panel"><div className="panel-head"><div><div className="eyebrow">HUMAN IN THE LOOP <span className="approval-count">{pending.length} PENDING</span></div><div className="panel-title">Needs your review</div></div><button className="text-link" onClick={() => setRole("Command Center")}>View all <span>→</span></button></div>{pending.length === 0 ? <div className="empty-approval"><span>✓</span><div><b>All caught up</b><small>No decisions need review.</small></div></div> : pending.slice(0,2).map((o: AnyRecord) => <div className="approval-item" key={o.id}><div className="approval-top"><span className="priority-pill">{o.item === "Medicine" ? "MEDICAL PRIORITY" : `PRIORITY ${o.score}`}</span><button className="why-inline" onClick={() => setWhyId(whyId === o.id ? null : o.id)}>Why? ⓘ</button></div><b>{o.item} · {o.quantity} units</b><span className="approval-dest">{o.camp_name} <i>←</i> {o.supplier_name}</span>{whyId === o.id && <div className="why-box">Priority score {o.score}/100 · {Object.entries(o.score_breakdown ?? {}).map(([k,v]) => `${k} +${v}`).join(" · ")}. Human approval is required for medical or high-risk dispatches.</div>}<div className="approval-actions"><button className="approve-button" disabled={!canCommand} title={canCommand ? "Approve this dispatch" : "Needs the coordinator or admin role"} onClick={() => void decide(o,true)}>✓ Approve dispatch</button><button className="hold-button" disabled={!canCommand} title={canCommand ? "Hold this dispatch" : "Needs the coordinator or admin role"} onClick={() => void decide(o,false)}>Hold</button></div></div>)}<button className="new-request-button" disabled={!canRequest} title={canRequest ? "Raise a supply request" : "Needs the camp operator, coordinator or admin role"} onClick={() => setShowRequest(true)}><span>＋</span> Create relief request</button></section>
      </aside>
      <section className="panel feed-panel"><div className="panel-head"><div><div className="eyebrow">NETWORK ACTIVITY <span className="live-label"><i />STREAMING</span></div><div className="panel-title">Agent activity <span className="feed-total">{feed.length} events</span></div></div><button className="text-link" onClick={openAudit}>Audit trail <span>→</span></button></div><div className="agent-feed">{feed.slice(0,5).map((msg: AnyRecord) => <article className={`feed-item kind-${msg.kind}`} key={msg.id}><div className="feed-marker">{msg.kind === "hazard" ? "⌁" : msg.kind === "reroute" ? "↗" : msg.kind === "approval" ? "◇" : msg.kind === "success" ? "✓" : "·"}</div><div className="feed-message"><div className="feed-meta"><b>{msg.sender}</b><span>→</span><b>{msg.recipient}</b><time>{fmtTime(msg.at)}</time></div><div className="feed-summary">{msg.summary}</div>{whyId === msg.id && <div className="feed-why">{msg.why}</div>}</div><button className="why-button" onClick={() => setWhyId(whyId === msg.id ? null : msg.id)}>Why?</button></article>)}{feed.length === 0 && <div className="feed-empty">Agent network is standing by. Inject a scenario or submit a camp request to see the response.</div>}</div></section>
      <section className="panel orders-panel"><div className="panel-head"><div><div className="eyebrow">RELIEF PIPELINE</div><div className="panel-title">Active deliveries</div></div><span className="order-count">{orders.filter((o: AnyRecord) => o.status !== "Delivered" && o.status !== "Failed").length} ACTIVE</span></div><div className="order-list">{orders.length === 0 ? <div className="order-empty">No new orders yet.<br/>{canRequest && <button onClick={() => setShowRequest(true)}>Create a request →</button>}</div> : orders.slice(0,5).map((order: AnyRecord) => <div className="order-item" key={order.id}><div className="order-symbol">{order.item === "Medicine" ? "✚" : "▤"}</div><div className="order-info"><b>{order.item} <span>×{order.quantity}</span></b><small>{order.camp_name} · {order.vehicle_name}{order.live_route ? ` · ${order.live_route.km} km / ${order.live_route.minutes} min` : ""}</small></div><span className={`status-pill status-${order.status.toLowerCase().replaceAll(" ","-")}`}>{order.status}</span></div>)}</div><div className="speed-control"><span>SIM SPEED</span>{[1,5,20].map(n => <button key={n} disabled={!canCommand} className={speed === n ? "speed-active" : ""} onClick={() => void setDemoSpeed(n)}>{n}×</button>)}</div></section>
      <section className="panel metrics-panel"><div className="panel-head"><div><div className="eyebrow">RESPONSE PERFORMANCE</div><div className="panel-title">Coordinated vs. baseline</div></div><span className="period">TODAY ⌄</span></div><div className="chart-legend"><span><i className="chart-key aqua" />ReliefGrid AI</span><span><i className="chart-key gray" />Static baseline</span><b>+{metrics.time_saved_minutes ?? 24} min saved</b></div><div className="chart-wrap"><ResponsiveContainer width="100%" height="100%"><AreaChart data={chartData} margin={{ top: 7, right: 4, left: -25, bottom: 0 }}><defs><linearGradient id="aiFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#4C6E50" stopOpacity={.18}/><stop offset="100%" stopColor="#4C6E50" stopOpacity={0}/></linearGradient></defs><CartesianGrid stroke="#ECE5D8" strokeDasharray="3 4" vertical={false}/><XAxis dataKey="time" axisLine={false} tickLine={false} tick={{ fill:"#8C8577", fontSize:9 }}/><YAxis domain={[0,100]} axisLine={false} tickLine={false} tick={{ fill:"#8C8577", fontSize:9 }}/><Tooltip contentStyle={{ background:"#FFFFFF", border:"1px solid #E6DFD2", borderRadius:8, color:"#1C1A16", fontSize:11 }}/><Area type="monotone" dataKey="coordinated" name="ReliefGrid AI" stroke="#4C6E50" strokeWidth={2} fill="url(#aiFill)"/><Area type="monotone" dataKey="baseline" name="Static baseline" stroke="#C2BAAA" strokeWidth={1.5} strokeDasharray="4 4" fill="transparent"/></AreaChart></ResponsiveContainer></div><div className="metrics-foot"><span>DELIVERY TIME <b>{metrics.delivery_minutes ?? 34} min</b></span><span>FUEL USED <b>{metrics.fuel_used ?? 128} L</b></span><span>DEMAND MET <b>{metrics.demand_met ?? 76}%</b></span></div></section>
    </div>}

    {role === "Relief Camp" && <Portal title="Relief camp request desk" intro="Report urgent needs and track the deliveries serving your camp."><div className="portal-grid"><div className="panel portal-form"><div className="eyebrow">NEW SUPPLY REQUEST</div><h2>What does your camp need?</h2><p>Requests are prioritized against medical needs and vulnerable residents.</p><form onSubmit={submitRequest}><label>Relief camp<select value={request.camp_id} onChange={e => setRequest({...request,camp_id:e.target.value})}>{camps.map((c: AnyRecord) => <option key={c.id} value={c.id}>{c.name} · {c.population} residents</option>)}</select></label><label>Supply type<select value={request.item} onChange={e => setRequest({...request,item:e.target.value})}>{["Water","Food","Medicine","Blankets","Fuel"].map(x => <option key={x}>{x}</option>)}</select></label><label>Quantity needed<input type="number" min="1" max="5000" value={request.quantity} onChange={e => setRequest({...request,quantity:e.target.value})}/></label><label>Notes for response team<textarea maxLength={240} placeholder="Optional details for the coordinator…" value={request.note} onChange={e => setRequest({...request,note:e.target.value})}/></label><button className="primary-wide">Submit supply request <span>→</span></button></form><div className="sms-box"><span>◌</span><div><b>Mock SMS / WhatsApp intake</b><p>“CAMP-01 needs 40 water and 12 medicine”</p><small>Connect a camp desk to simulate an incoming message.</small></div><button onClick={() => {setRequest({...request,camp_id:"CAMP-01",item:"Water",quantity:"40",note:"Mock SMS: CAMP-01 needs 40 water and 12 medicine"});setNotice("Mock message loaded into request form");window.scrollTo({top:0,behavior:"smooth"});}}>Try it</button></div></div><div className="panel portal-list"><div className="panel-head"><div><div className="eyebrow">CAMP STATUS</div><div className="panel-title">Your response overview</div></div></div><div className="camp-list">{camps.map((c: AnyRecord) => <div className="camp-row" key={c.id}><span className={`camp-status-dot ${c.status.toLowerCase()}`}/><div><b>{c.name}</b><small>{c.population.toLocaleString()} residents · {c.patients} patients</small></div><span>{Object.entries(c.needs ?? {}).map(([k,v]) => `${k} ${v}`).join(" · ") || "Needs met"}</span></div>)}</div><h3>Recent deliveries</h3><OrderList orders={orders}/></div></div></Portal>}

    {role === "Supplier" && <Portal title="Supplier inventory & dispatch" intro="Review available stocks and the incoming relief orders matched to your depot."><div className="supplier-toolbar"><div className="search-input">⌕ <input placeholder="Find a supplier…" value={supplierQuery} onChange={e => setSupplierQuery(e.target.value)}/></div><select value={supplierItem} onChange={e => setSupplierItem(e.target.value)}>{["All supplies","Water","Food","Medicine","Blankets","Fuel"].map(x => <option key={x}>{x}</option>)}</select></div><div className="supplier-grid">{filteredSuppliers.map((s: AnyRecord) => <div className="panel supplier-card" key={s.id}><div className="supplier-top"><span className="supplier-badge">▣</span><span className="supplier-open">● Open · {s.open}</span></div><div className="eyebrow">{s.kind} · {s.id}</div><h3>{s.name}</h3><div className="stock-grid">{Object.entries(s.stock).map(([name,amount]) => <div className="stock-cell" key={name}><span>{name}</span><b className={(amount as number) < 90 ? "stock-low" : ""}>{amount as number}<small> units</small></b><i><em style={{width:`${Math.min(100,(amount as number)/8)}%`}}/></i></div>)}</div>{(canCommand || me?.role === "supplier") && <button className="text-link" onClick={() => { if (stockEdit?.supplier === s.id) { setStockEdit(null); return; } const item = Object.keys(s.stock ?? {})[0] ?? "Water"; setStockEdit({ supplier: s.id, item, quantity: String(s.stock?.[item] ?? 0) }); }}>{stockEdit?.supplier === s.id ? "Close stock editor" : "Update stock"} <span>↗</span></button>}{stockEdit?.supplier === s.id && <form className="stock-edit" onSubmit={e => void saveStock(e, s)}><label>Supply<select value={stockEdit?.item ?? ""} onChange={e => setStockEdit(current => current ? { ...current, item: e.target.value, quantity: String(s.stock?.[e.target.value] ?? 0) } : current)}>{Object.keys(s.stock ?? {}).map(name => <option key={name}>{name}</option>)}</select></label><label>Units<input type="number" min="0" max="100000" value={stockEdit?.quantity ?? ""} onChange={e => setStockEdit(current => current ? { ...current, quantity: e.target.value } : current)}/></label><button className="primary-wide">Save stock</button></form>}</div>)}</div><div className="panel supplier-orders"><div className="eyebrow">INCOMING ORDERS</div><div className="panel-title">Orders matched to network suppliers</div><OrderList orders={orders}/></div></Portal>}

    {role === "Driver" && <Portal title="Driver route & delivery" intro="A simplified, low bandwidth view for drivers on active assignments."><div className="driver-layout"><div className="panel driver-map"><div className="eyebrow">YOUR ROUTE <span className="live-label"><i/>GPS LIVE</span></div><div className="panel-title">Assigned delivery</div><div className="driver-map-inner"><MapView center={(data.region?.center ?? fallback.region.center) as [number,number]} camps={camps} suppliers={[]} vehicles={driverVehicles} routes={data.routes ?? {}} routeChanges={data.route_changes ?? []} floodZones={data.flood_zones ?? []} blockedRoads={data.blocked_roads ?? []} roadNodes={data.road_nodes ?? []} roads={data.roads ?? []} layers={{...initialLayers,suppliers:false,camps:false}} onSelect={(v) => setSelected(v)}/></div></div><div className="driver-assignments">{driverVehicles.map((v: AnyRecord) => {const camp=camps.find((c: AnyRecord)=>c.id===v.camp_id);const live=orders.find((o: AnyRecord)=>o.vehicle_id===v.id&&o.live_route)?.live_route;return <div className="panel driver-card" key={v.id}><div className="driver-card-top"><span className="driver-vehicle">↗</span><span className={`status-pill status-${v.status.toLowerCase().replaceAll(" ", "-")}`}>{v.status.toUpperCase()}</span></div><h2>{v.name}</h2><div className="driver-destination">DESTINATION <b>{camp?.name ?? "Relief camp"}</b></div>{live&&<div className="driver-destination">LIVE ROUTE <b>{live.km} km · {live.minutes} min</b></div>}<div className="driver-progress"><div><span>DELIVERY PROGRESS</span><b>{Math.round(v.progress)}%</b></div><i><em style={{width:`${v.progress}%`}}/></i></div><div className="driver-details"><span>DRIVER <b>{v.driver}</b></span><span>FUEL <b>{v.fuel}%</b></span><span>VEHICLE <b>{v.type}</b></span></div>{data.blocked_roads?.length > 0 && <div className="reroute-alert">⚠ Safe reroute active · {data.blocked_roads[0]} closed</div>}<p>Route follows verified safe roads. Pull over in a safe location before using the device.</p></div>})}{driverVehicles.length === 0 && <div className="panel driver-empty">{me?.role === "driver" && !me.org_id ? "Your account is active. An admin must assign your role and vehicle before deliveries appear here." : "No active assignments right now. Dispatch a delivery from Command Center."}</div>}</div></div></Portal>}

    <footer className="app-footer"><span>RELIEFGRID <i>·</i> RESPONSE NETWORK</span><span>Simulated demo data · Not for real emergency decisions</span><button onClick={openAudit}>View audit log →</button></footer>

    {showRequest && <div className="modal-backdrop" onMouseDown={e => { if(e.target===e.currentTarget)setShowRequest(false); }}><section className="modal"><div className="modal-top"><div><div className="eyebrow">CAMP INTAKE</div><h2>Create relief request</h2></div><button className="close-modal" onClick={() => setShowRequest(false)}>×</button></div><p>We’ll prioritize the need, reserve the nearest stock, and assign a vehicle.</p><form onSubmit={submitRequest}><label>Relief camp<select value={request.camp_id} onChange={e => setRequest({...request,camp_id:e.target.value})}>{camps.map((c: AnyRecord)=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label><div className="form-row"><label>Supply<select value={request.item} onChange={e => setRequest({...request,item:e.target.value})}>{["Water","Food","Medicine","Blankets","Fuel"].map(x=><option key={x}>{x}</option>)}</select></label><label>Quantity<input type="number" min="1" max="5000" value={request.quantity} onChange={e=>setRequest({...request,quantity:e.target.value})}/></label></div><label>Notes <textarea value={request.note} onChange={e=>setRequest({...request,note:e.target.value})} placeholder="Optional context for the coordinator" maxLength={240}/></label><button className="primary-wide">Match and submit request →</button></form></section></div>}
    {showAudit && <div className="modal-backdrop" onMouseDown={e => {if(e.target===e.currentTarget)setShowAudit(false);}}><section className="modal audit-modal"><div className="modal-top"><div><div className="eyebrow">TRACEABILITY</div><h2>Decision audit log</h2></div><button className="close-modal" onClick={() => setShowAudit(false)}>×</button></div><p>Agent actions, approvals, and overrides with timestamps.</p><div className="audit-list">{audit.length === 0 ? <div className="feed-empty">Loading decision history…</div> : audit.map((row: AnyRecord,i:number)=><div className="audit-row" key={i}><time>{fmtTime(row.at)}</time><div><b>{row.action.replaceAll("_"," ")}</b><small>{row.actor} · {JSON.stringify(row.details)}</small></div></div>)}</div></section></div>}
    {showTeam && <TeamModal meId={me?.id ?? ""} camps={camps} suppliers={suppliers} vehicles={vehicles} onClose={() => setShowTeam(false)} onSaved={() => void refresh()} />}
  </main>;
}

function TeamModal({ meId, camps, suppliers, vehicles, onClose, onSaved }: { meId: string; camps: AnyRecord[]; suppliers: AnyRecord[]; vehicles: AnyRecord[]; onClose: () => void; onSaved: () => void }) {
  const [users, setUsers] = useState<AnyRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState("");
  const load = useCallback(async () => {
    setLoading(true);
    try { setUsers(await api("auth/users")); setError(""); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not load accounts."); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const postings = (role: string) => role === "camp_operator" ? camps.map(c => ({ id: c.id as string, label: `${c.id} · ${c.name}` })) : role === "supplier" ? suppliers.map(s => ({ id: s.id as string, label: `${s.id} · ${s.name}` })) : role === "driver" ? vehicles.map(v => ({ id: v.id as string, label: `${v.id} · ${v.name}` })) : [];
  function update(userId: string, patch: AnyRecord) { setUsers(current => current.map(u => u.id === userId ? { ...u, ...patch } : u)); }
  async function save(user: AnyRecord) {
    setSaving(user.id);
    setError("");
    try {
      await api(`auth/users/${user.id}`, { method: "PATCH", body: JSON.stringify({ role: user.role, org_id: user.org_id || null }) });
      onSaved();
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save the role."); }
    finally { setSaving(""); }
  }
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section className="modal team-modal" role="dialog" aria-label="Team access">
      <div className="modal-top"><div><div className="eyebrow">ADMIN</div><h2>Team access</h2></div><button className="close-modal" onClick={onClose} aria-label="Close team access">×</button></div>
      <p>Set the role and posting for each account. New sign-ups start as a driver with no vehicle.</p>
      {error && <div className="login-error" role="alert">{error}</div>}
      {loading ? <div className="feed-empty">Loading accounts…</div> : <div className="team-list">{users.map(user => { const locked = user.id === meId; const options = postings(user.role); return <div className="team-row" key={user.id}>
        <div className="team-who"><b>{user.name}</b><small>{user.email || user.phone || user.id}</small></div>
        {locked ? <span className="team-scope">{roleLabel(user.role)} (you)</span> : <select aria-label={`Role for ${user.name}`} value={user.role} onChange={e => { const role = e.target.value; update(user.id, { role, org_id: postings(role)[0]?.id ?? null }); }}>{Object.entries(roleLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>}
        {locked ? <span className="team-scope">{user.org_id || "Whole network"}</span> : options.length > 0 ? <select aria-label={`Posting for ${user.name}`} value={user.org_id ?? ""} onChange={e => update(user.id, { org_id: e.target.value })}><option value="">Choose…</option>{options.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select> : <span className="team-scope">Whole network</span>}
        {locked ? <span /> : <button className="small-control" disabled={saving === user.id || (options.length > 0 && !user.org_id)} onClick={() => void save(user)}>{saving === user.id ? "Saving…" : "Save"}</button>}
      </div>; })}</div>}
    </section>
  </div>;
}
function Metric({label,value,detail,icon,tone,progress}: {label:string;value:string;detail:string;icon:string;tone:string;progress?:number}) { return <div className="metric-card panel"><div className="metric-main"><div><span className="metric-label">{label}</span><b className="metric-value">{value}</b></div><span className={`metric-icon tone-${tone}`}>{icon}</span></div><div className="metric-detail">{progress !== undefined && <span className="mini-progress"><i style={{width:`${progress}%`}}/></span>}{detail}</div></div>; }
function Portal({title,intro,children}: {title:string;intro:string;children:React.ReactNode}) { return <section className="portal"><div className="portal-heading"><div className="eyebrow">FIELD OPERATIONS</div><h1>{title}</h1><p>{intro}</p></div>{children}</section>; }
function SourcesPanel({integrations}: {integrations:AnyRecord}) {
  const rows = [["weather","Weather"],["routing","Routing"]].map(([key,label]) => {
    const item = integrations[key] ?? {};
    const state = !item.key ? {text:"DEMO",cls:"source-demo"} : item.ok === false ? {text:"KEY ERROR",cls:"source-error"} : {text:"LIVE",cls:"source-live"};
    return {key, label, provider: item.provider ?? "—", ...state};
  });
  const allLive = rows.every(row => row.text === "LIVE");
  const anyError = rows.some(row => row.text === "KEY ERROR");
  return <section className="panel sources-panel"><div className="panel-head"><div><div className="eyebrow">DATA SOURCES</div><div className="panel-title">Live integrations</div></div><span className="sim-icon">⇄</span></div><div className="source-list">{rows.map(row => <div className="source-row" key={row.key}><span>{row.label} · {row.provider}</span><b className={row.cls}>{row.text}</b></div>)}</div><p className="source-hint">{allLive ? "Both live keys are active." : anyError ? "A provider rejected its key. The app uses fallback data for it." : <>Add keys in <code>.env</code> to switch on live data. The demo keeps working without them.</>}</p></section>;
}
function OrderList({orders}: {orders:AnyRecord[]}) { return <div className="order-list">{orders.length===0?<div className="order-empty">No orders have been created.</div>:orders.slice(0,8).map((o:AnyRecord)=><div className="order-item" key={o.id}><div className="order-symbol">{o.item==="Medicine"?"✚":"▤"}</div><div className="order-info"><b>{o.item} <span>×{o.quantity}</span></b><small>{o.camp_name} · {o.supplier_name}</small></div><span className={`status-pill status-${o.status.toLowerCase().replaceAll(" ","-")}`}>{o.status}</span></div>)}</div>; }
