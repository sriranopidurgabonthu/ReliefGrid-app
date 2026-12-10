"use client";

import dynamic from "next/dynamic";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

const MapView = dynamic(() => import("@/components/MapView"), { ssr: false, loading: () => <div className="map-loading"><span className="pulse-dot" /> Loading response map…</div> });
type AnyRecord = Record<string, any>;
const initialLayers = { floods: true, roads: true, suppliers: true, camps: true, vehicles: true, routes: true };
const fallback: AnyRecord = { region: { name: "Godavari Basin · Riverbend District", center: [16.52,80.64] }, suppliers: [], camps: [], vehicles: [], scenarios: [], routes: {}, flood_zones: [], blocked_roads: [], orders: [], weather: { rain: 8.4, wind: 12, source: "Cached forecast", risk: "Moderate" }, active_scenario: null, speed: 5 };
const fmtTime = (value?: string) => value ? new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(value)) : "--:--";

async function api(path: string, init?: RequestInit) {
  const response = await fetch(`/api/${path}`, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) }, cache: "no-store" });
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
  const [scenario, setScenario] = useState("");
  const [supplierQuery, setSupplierQuery] = useState("");
  const [supplierItem, setSupplierItem] = useState("All supplies");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [online, setOnline] = useState(true);
  const [lowBandwidth, setLowBandwidth] = useState(false);
  const [request, setRequest] = useState({ camp_id: "CAMP-01", item: "Medicine", quantity: "24", note: "" });
  const [weather, setWeather] = useState<AnyRecord>(fallback.weather);

  const refresh = useCallback(async (tick = false) => {
    try {
      const [snapshot, nextFeed, nextMetrics] = await Promise.all([api(tick ? "simulate/tick" : "state", tick ? { method: "POST" } : undefined), api("agents/feed"), api("metrics")]);
      setData(snapshot); setFeed(nextFeed); setMetrics(nextMetrics); setSpeed(snapshot.speed ?? 5); setOnline(true); setError("");
    } catch (e) { setOnline(false); setError(e instanceof Error ? e.message : "API unavailable. Start the app with npm run dev."); }
  }, []);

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
  useEffect(() => { void api("weather").then(setWeather).catch(() => setWeather(fallback.weather)); const id = window.setInterval(() => void api("weather").then(setWeather).catch(() => {}), 60000); return () => window.clearInterval(id); }, []);
  useEffect(() => { if (!notice) return; const id = window.setTimeout(() => setNotice(""), 3800); return () => window.clearTimeout(id); }, [notice]);

  const camps = data.camps ?? [], suppliers = data.suppliers ?? [], vehicles = data.vehicles ?? [], orders = data.orders ?? [], scenarios = data.scenarios ?? [];
  const pending = orders.filter((order: AnyRecord) => order.requires_approval || order.status === "Reserved");
  const activeHazards = data.flood_zones?.length ?? 0;
  const filteredSuppliers = suppliers.filter((s: AnyRecord) => {
    const q = supplierQuery.toLowerCase();
    return (!q || s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)) && (supplierItem === "All supplies" || (s.stock?.[supplierItem] ?? 0) > 0);
  });

  async function action(path: string, init?: RequestInit, success = "Updated") {
    try { await api(path, init); await refresh(); setNotice(success); return true; }
    catch (e) { setError(e instanceof Error ? e.message : "Action failed"); return false; }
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

  const chartData = useMemo(() => [
    { time: "06:00", coordinated: 18, baseline: 14 }, { time: "08:00", coordinated: 34, baseline: 25 }, { time: "10:00", coordinated: 52, baseline: 38 },
    { time: "12:00", coordinated: 69, baseline: 49 }, { time: "14:00", coordinated: metrics.demand_met ?? 76, baseline: metrics.baseline_demand_met ?? 56 },
  ], [metrics]);

  return <main className={`app-shell ${lowBandwidth ? "low-bandwidth" : ""}`}>
    <header className="topbar">
      <div className="brand"><div className="brand-mark"><span>R</span></div><div><div className="brand-name">relief<span>grid</span></div><div className="brand-sub">RESPONSE NETWORK <i>●</i> LIVE</div></div></div>
      <div className="top-region"><span className="pin-small">⌖</span><span>{data.region?.name ?? fallback.region.name}</span><span className="chevron">⌄</span></div>
      <div className="top-right"><span className={`connection ${online ? "connected" : "disconnected"}`}><i />{online ? "SYSTEMS ONLINE" : "API OFFLINE"}</span><button className="icon-button" title="Low bandwidth mode" onClick={() => setLowBandwidth(!lowBandwidth)}>◉</button><button className="avatar" title="Coordinator account">AC</button></div>
    </header>
    <div className="demo-strip"><span className="shield">◆</span><b>DEMO ENVIRONMENT</b><span>Simulated data · Not for real emergency decisions</span><span className="strip-right"><i className="live-dot" /> ALL SYSTEMS NOMINAL</span></div>

    <nav className="view-tabs">{["Command Center", "Relief Camp", "Supplier", "Driver"].map((item, i) => <button key={item} className={`view-tab ${role === item ? "active" : ""}`} onClick={() => setRole(item)}><span className="tab-icon">{["◫", "⌂", "▣", "↗"][i]}</span>{item}{item === "Command Center" && pending.length > 0 && <b className="tab-count">{pending.length}</b>}</button>)}<div className="tab-actions"><span className="current-time">{new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date())} IST</span><button className="audit-link" onClick={openAudit}>◷ &nbsp;Decision log</button></div></nav>

    {error && <div className="error-banner"><span>Connection issue · {error}</span><button onClick={() => void refresh()}>Retry ↻</button></div>}
    {notice && <div className="toast"><span>✓</span>{notice}<button onClick={() => setNotice("")}>×</button></div>}

    <section className="metrics-row">
      <Metric label="ACTIVE HAZARDS" value={String(activeHazards).padStart(2,"0")} detail={activeHazards ? "Flood zone · 3 roads closed" : "No active hazard zones"} icon="⌁" tone={activeHazards ? "red" : "green"} />
      <Metric label="OPEN REQUESTS" value={String(camps.filter((c: AnyRecord) => c.needs && Object.keys(c.needs).length > 0).length).padStart(2,"0")} detail="Across 8 relief camps" icon="⌂" tone="amber" />
      <Metric label="VEHICLES EN ROUTE" value={String(vehicles.filter((v: AnyRecord) => v.status === "En route").length).padStart(2,"0")} detail={`${vehicles.filter((v: AnyRecord) => v.status === "Available").length} ready to dispatch`} icon="↗" tone="blue" />
      <Metric label="DEMAND MET" value={`${metrics.demand_met ?? 76}%`} detail={`+${(metrics.demand_met ?? 76) - (metrics.baseline_demand_met ?? 52)}% vs static baseline`} icon="◒" tone="purple" progress={metrics.demand_met ?? 76} />
    </section>

    {role === "Command Center" && <div className="main-grid">
      <section className="map-card panel">
        <div className="panel-head map-head"><div><div className="eyebrow">OPERATIONS MAP <span className="live-label"><i />LIVE</span></div><div className="map-subtitle">Situational overview <span>·</span> Updated just now</div></div><div className="map-head-actions"><button className={`small-control ${isRunning ? "selected" : ""}`} onClick={() => setIsRunning(!isRunning)}>{isRunning ? "Ⅱ" : "▶"} {isRunning ? "Pause" : "Resume"}</button><button className="small-control" onClick={() => void action("simulate/reset", { method: "POST" }, "Baseline scenario restored")}>↺ Reset</button><button className="more-button" onClick={() => setShowAudit(true)}>···</button></div></div>
        <div className="map-wrap"><MapView center={(data.region?.center ?? fallback.region.center) as [number,number]} camps={camps} suppliers={suppliers} vehicles={vehicles} routes={data.routes ?? {}} routeChanges={data.route_changes ?? []} floodZones={data.flood_zones ?? []} blockedRoads={data.blocked_roads ?? []} roadNodes={data.road_nodes ?? []} roads={data.roads ?? []} layers={layers} onSelect={(entity, kind) => { setSelected(entity); setSelectedKind(kind); }} />
          <div className="map-search"><span>⌕</span><input placeholder="Search locations, roads…" onChange={e => setSupplierQuery(e.target.value)} /><kbd>⌘ K</kbd></div>
          <div className="map-live-badge"><i /> LIVE TRACKING <b>{vehicles.filter((v: AnyRecord) => v.status === "En route").length} UNITS</b></div>
          {(data.route_changes?.length ?? 0) > 0 && <div className="route-diff"><div className="route-diff-title"><i/> ROUTE COMPARISON <b>{data.route_changes.length} REROUTED</b></div>{data.route_changes.slice(0,3).map((change: AnyRecord) => <div className="route-diff-row" key={change.vehicle_id}><b>{change.vehicle_name}</b><span>{change.old_km} → {change.new_km} km <i>·</i> +{change.eta_change_minutes}m</span></div>)}<small>Faded line = original · purple = safe detour · flood corridor avoided</small></div>}
          <div className="map-zoom"><button title="Zoom in">+</button><button title="Zoom out">−</button><button title="Locate region">⌖</button></div>
          <div className="map-credit">© OpenStreetMap contributors</div>
          <div className="map-legend"><div className="legend-title">MAP KEY</div><span><i className="dot green" />Supplier</span><span><i className="dot coral" />Relief camp</span><span><i className="dot blue" />Vehicle</span><span><i className="line green-line" />Safe road</span><span><i className="line red-line" />Blocked road</span></div>
          {selected && <div className="entity-pop"><button className="close-pop" onClick={() => setSelected(null)}>×</button><div className="eyebrow">{selectedKind.toUpperCase()} · {selected.id}</div><b>{selected.name}</b>{selectedKind === "camp" && <p>{selected.population?.toLocaleString()} residents · {selected.status}<br/>Patients {selected.patients} · Children {selected.children}</p>}{selectedKind === "supplier" && <p>Water {selected.stock?.Water} · Food {selected.stock?.Food}<br/>Medicine {selected.stock?.Medicine} · {selected.open}</p>}{selectedKind === "vehicle" && <p>{selected.driver} · {selected.fuel}% fuel<br/>{selected.status} · {Math.round(selected.progress)}% complete</p>}</div>}
        </div>
        <div className="map-footer"><div className="layer-toggles"><span className="footer-label">LAYERS</span>{[["floods","Flood zones"],["roads","Roads"],["suppliers","Suppliers"],["camps","Camps"],["vehicles","Vehicles"],["routes","Routes"]].map(([key,label]) => <button key={key} className={`layer-toggle ${layers[key] ? "on" : ""}`} onClick={() => setLayers({ ...layers, [key]: !layers[key] })}><i />{label}</button>)}</div><div className="map-scale"><span className="scale-line" />2 km</div></div>
      </section>
      <aside className="right-column">
        <section className="panel simulator"><div className="panel-head"><div><div className="eyebrow">SCENARIO CONTROL</div><div className="panel-title">Disaster simulator</div></div><span className="sim-icon">⌁</span></div><p>Inject an event to test the network response.</p><div className="sim-row"><select value={scenario} onChange={e => setScenario(e.target.value)}><option value="">Choose a scenario…</option>{scenarios.map((s: AnyRecord) => <option key={s.id} value={s.id}>{s.name}</option>)}</select><button className="simulate-button" onClick={() => void injectScenario()}>Inject event <span>↗</span></button></div><div className="sim-scenarios">{scenarios.map((s: AnyRecord) => <button key={s.id} className={data.active_scenario === s.id ? "scenario-active" : ""} onClick={() => setScenario(s.id)}><span className="scenario-dot" />{s.name}</button>)}</div><div className="sim-note"><span>ⓘ</span>{data.active_scenario ? `${data.blocked_roads?.length ?? 0} road closures · ${data.flood_zones?.length ?? 0} flood zone active` : "Simulation runs entirely offline with seeded data"}</div></section>
        <section className="panel weather-panel"><div className="panel-head"><div><div className="eyebrow">HAZARD MONITOR <span className="live-label"><i />SYNCED</span></div><div className="panel-title">Weather conditions</div></div><span className="weather-icon">☁</span></div><div className="weather-values"><div><b>{weather.rain ?? 8.4}<small> mm</small></b><span>Rainfall / hr</span></div><div><b>{weather.wind ?? 12}<small> km/h</small></b><span>Wind speed</span></div><div><b className={weather.risk === "High" ? "risk-high" : ""}>{weather.risk ?? "Moderate"}</b><span>Flood risk</span></div></div><div className="weather-source"><span className="weather-check">✓</span>{weather.source ?? "Cached forecast · simulated"}<span>{fmtTime(weather.updated_at)}</span></div></section>
        <section className="panel approvals-panel"><div className="panel-head"><div><div className="eyebrow">HUMAN IN THE LOOP <span className="approval-count">{pending.length} PENDING</span></div><div className="panel-title">Needs your review</div></div><button className="text-link" onClick={() => setRole("Command Center")}>View all <span>→</span></button></div>{pending.length === 0 ? <div className="empty-approval"><span>✓</span><div><b>All caught up</b><small>No decisions need review.</small></div></div> : pending.slice(0,2).map((o: AnyRecord) => <div className="approval-item" key={o.id}><div className="approval-top"><span className="priority-pill">{o.item === "Medicine" ? "MEDICAL PRIORITY" : `PRIORITY ${o.score}`}</span><button className="why-inline" onClick={() => setWhyId(whyId === o.id ? null : o.id)}>Why? ⓘ</button></div><b>{o.item} · {o.quantity} units</b><span className="approval-dest">{o.camp_name} <i>←</i> {o.supplier_name}</span>{whyId === o.id && <div className="why-box">Priority score {o.score}/100 · {Object.entries(o.score_breakdown ?? {}).map(([k,v]) => `${k} +${v}`).join(" · ")}. Human approval is required for medical or high-risk dispatches.</div>}<div className="approval-actions"><button className="approve-button" onClick={() => void decide(o,true)}>✓ Approve dispatch</button><button className="hold-button" onClick={() => void decide(o,false)}>Hold</button></div></div>)}<button className="new-request-button" onClick={() => setShowRequest(true)}><span>＋</span> Create relief request</button></section>
      </aside>
      <section className="panel feed-panel"><div className="panel-head"><div><div className="eyebrow">NETWORK ACTIVITY <span className="live-label"><i />STREAMING</span></div><div className="panel-title">Agent activity <span className="feed-total">{feed.length} events</span></div></div><button className="text-link" onClick={openAudit}>Audit trail <span>→</span></button></div><div className="agent-feed">{feed.slice(0,5).map((msg: AnyRecord) => <article className={`feed-item kind-${msg.kind}`} key={msg.id}><div className="feed-marker">{msg.kind === "hazard" ? "⌁" : msg.kind === "reroute" ? "↗" : msg.kind === "approval" ? "◇" : msg.kind === "success" ? "✓" : "·"}</div><div className="feed-message"><div className="feed-meta"><b>{msg.sender}</b><span>→</span><b>{msg.recipient}</b><time>{fmtTime(msg.at)}</time></div><div className="feed-summary">{msg.summary}</div>{whyId === msg.id && <div className="feed-why">{msg.why}</div>}</div><button className="why-button" onClick={() => setWhyId(whyId === msg.id ? null : msg.id)}>Why?</button></article>)}{feed.length === 0 && <div className="feed-empty">Agent network is standing by. Inject a scenario or submit a camp request to see the response.</div>}</div></section>
      <section className="panel orders-panel"><div className="panel-head"><div><div className="eyebrow">RELIEF PIPELINE</div><div className="panel-title">Active deliveries</div></div><span className="order-count">{orders.filter((o: AnyRecord) => o.status !== "Delivered" && o.status !== "Failed").length} ACTIVE</span></div><div className="order-list">{orders.length === 0 ? <div className="order-empty">No new orders yet.<br/><button onClick={() => setShowRequest(true)}>Create a request →</button></div> : orders.slice(0,5).map((order: AnyRecord) => <div className="order-item" key={order.id}><div className="order-symbol">{order.item === "Medicine" ? "✚" : "▤"}</div><div className="order-info"><b>{order.item} <span>×{order.quantity}</span></b><small>{order.camp_name} · {order.vehicle_name}</small></div><span className={`status-pill status-${order.status.toLowerCase().replaceAll(" ","-")}`}>{order.status}</span></div>)}</div><div className="speed-control"><span>SIM SPEED</span>{[1,5,20].map(n => <button key={n} className={speed === n ? "speed-active" : ""} onClick={() => void setDemoSpeed(n)}>{n}×</button>)}</div></section>
      <section className="panel metrics-panel"><div className="panel-head"><div><div className="eyebrow">RESPONSE PERFORMANCE</div><div className="panel-title">Coordinated vs. baseline</div></div><span className="period">TODAY ⌄</span></div><div className="chart-legend"><span><i className="chart-key aqua" />ReliefGrid AI</span><span><i className="chart-key gray" />Static baseline</span><b>+{metrics.time_saved_minutes ?? 24} min saved</b></div><div className="chart-wrap"><ResponsiveContainer width="100%" height="100%"><AreaChart data={chartData} margin={{ top: 7, right: 4, left: -25, bottom: 0 }}><defs><linearGradient id="aiFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#26d8c5" stopOpacity={.23}/><stop offset="100%" stopColor="#26d8c5" stopOpacity={0}/></linearGradient></defs><CartesianGrid stroke="#26333b" strokeDasharray="3 4" vertical={false}/><XAxis dataKey="time" axisLine={false} tickLine={false} tick={{ fill:"#65737d", fontSize:9 }}/><YAxis domain={[0,100]} axisLine={false} tickLine={false} tick={{ fill:"#65737d", fontSize:9 }}/><Tooltip contentStyle={{ background:"#101a20", border:"1px solid #263941", borderRadius:8, color:"#edf5f5", fontSize:11 }}/><Area type="monotone" dataKey="coordinated" name="ReliefGrid AI" stroke="#26d8c5" strokeWidth={2} fill="url(#aiFill)"/><Area type="monotone" dataKey="baseline" name="Static baseline" stroke="#61717b" strokeWidth={1.5} strokeDasharray="4 4" fill="transparent"/></AreaChart></ResponsiveContainer></div><div className="metrics-foot"><span>DELIVERY TIME <b>{metrics.delivery_minutes ?? 34} min</b></span><span>FUEL USED <b>{metrics.fuel_used ?? 128} L</b></span><span>DEMAND MET <b>{metrics.demand_met ?? 76}%</b></span></div></section>
    </div>}

    {role === "Relief Camp" && <Portal title="Relief camp request desk" intro="Report urgent needs and track the deliveries serving your camp."><div className="portal-grid"><div className="panel portal-form"><div className="eyebrow">NEW SUPPLY REQUEST</div><h2>What does your camp need?</h2><p>Requests are prioritized against medical needs and vulnerable residents.</p><form onSubmit={submitRequest}><label>Relief camp<select value={request.camp_id} onChange={e => setRequest({...request,camp_id:e.target.value})}>{camps.map((c: AnyRecord) => <option key={c.id} value={c.id}>{c.name} · {c.population} residents</option>)}</select></label><label>Supply type<select value={request.item} onChange={e => setRequest({...request,item:e.target.value})}>{["Water","Food","Medicine","Blankets","Fuel"].map(x => <option key={x}>{x}</option>)}</select></label><label>Quantity needed<input type="number" min="1" max="5000" value={request.quantity} onChange={e => setRequest({...request,quantity:e.target.value})}/></label><label>Notes for response team<textarea maxLength={240} placeholder="Optional details for the coordinator…" value={request.note} onChange={e => setRequest({...request,note:e.target.value})}/></label><button className="primary-wide">Submit supply request <span>→</span></button></form><div className="sms-box"><span>◌</span><div><b>Mock SMS / WhatsApp intake</b><p>“CAMP-01 needs 40 water and 12 medicine”</p><small>Connect a camp desk to simulate an incoming message.</small></div><button onClick={() => {setRequest({...request,camp_id:"CAMP-01",item:"Water",quantity:"40",note:"Mock SMS: CAMP-01 needs 40 water and 12 medicine"});setNotice("Mock message loaded into request form");window.scrollTo({top:0,behavior:"smooth"});}}>Try it</button></div></div><div className="panel portal-list"><div className="panel-head"><div><div className="eyebrow">CAMP STATUS</div><div className="panel-title">Your response overview</div></div></div><div className="camp-list">{camps.map((c: AnyRecord) => <div className="camp-row" key={c.id}><span className={`camp-status-dot ${c.status.toLowerCase()}`}/><div><b>{c.name}</b><small>{c.population.toLocaleString()} residents · {c.patients} patients</small></div><span>{Object.entries(c.needs ?? {}).map(([k,v]) => `${k} ${v}`).join(" · ") || "Needs met"}</span></div>)}</div><h3>Recent deliveries</h3><OrderList orders={orders}/></div></div></Portal>}

    {role === "Supplier" && <Portal title="Supplier inventory & dispatch" intro="Review available stocks and the incoming relief orders matched to your depot."><div className="supplier-toolbar"><div className="search-input">⌕ <input placeholder="Find a supplier…" value={supplierQuery} onChange={e => setSupplierQuery(e.target.value)}/></div><select value={supplierItem} onChange={e => setSupplierItem(e.target.value)}>{["All supplies","Water","Food","Medicine","Blankets","Fuel"].map(x => <option key={x}>{x}</option>)}</select></div><div className="supplier-grid">{filteredSuppliers.map((s: AnyRecord) => <div className="panel supplier-card" key={s.id}><div className="supplier-top"><span className="supplier-badge">▣</span><span className="supplier-open">● Open · {s.open}</span></div><div className="eyebrow">{s.kind} · {s.id}</div><h3>{s.name}</h3><div className="stock-grid">{Object.entries(s.stock).map(([name,amount]) => <div className="stock-cell" key={name}><span>{name}</span><b className={(amount as number) < 90 ? "stock-low" : ""}>{amount as number}<small> units</small></b><i><em style={{width:`${Math.min(100,(amount as number)/8)}%`}}/></i></div>)}</div><button className="text-link" onClick={() => setNotice(`${s.name} inventory is current`)}>Update stock <span>↗</span></button></div>)}</div><div className="panel supplier-orders"><div className="eyebrow">INCOMING ORDERS</div><div className="panel-title">Orders matched to network suppliers</div><OrderList orders={orders}/></div></Portal>}

    {role === "Driver" && <Portal title="Driver route & delivery" intro="A simplified, low bandwidth view for drivers on active assignments."><div className="driver-layout"><div className="panel driver-map"><div className="eyebrow">YOUR ROUTE <span className="live-label"><i/>GPS LIVE</span></div><div className="panel-title">Assigned delivery</div><div className="driver-map-inner"><MapView center={(data.region?.center ?? fallback.region.center) as [number,number]} camps={camps} suppliers={[]} vehicles={vehicles.filter((v: AnyRecord) => v.status === "En route")} routes={data.routes ?? {}} routeChanges={data.route_changes ?? []} floodZones={data.flood_zones ?? []} blockedRoads={data.blocked_roads ?? []} roadNodes={data.road_nodes ?? []} roads={data.roads ?? []} layers={{...initialLayers,suppliers:false,camps:false}} onSelect={(v) => setSelected(v)}/></div></div><div className="driver-assignments">{vehicles.filter((v: AnyRecord) => v.status === "En route").map((v: AnyRecord) => {const camp=camps.find((c: AnyRecord)=>c.id===v.camp_id);return <div className="panel driver-card" key={v.id}><div className="driver-card-top"><span className="driver-vehicle">↗</span><span className="status-pill status-in-transit">IN TRANSIT</span></div><h2>{v.name}</h2><div className="driver-destination">DESTINATION <b>{camp?.name ?? "Relief camp"}</b></div><div className="driver-progress"><div><span>DELIVERY PROGRESS</span><b>{Math.round(v.progress)}%</b></div><i><em style={{width:`${v.progress}%`}}/></i></div><div className="driver-details"><span>DRIVER <b>{v.driver}</b></span><span>FUEL <b>{v.fuel}%</b></span><span>VEHICLE <b>{v.type}</b></span></div>{data.blocked_roads?.length > 0 && <div className="reroute-alert">⚠ Safe reroute active · {data.blocked_roads[0]} closed</div>}<p>Route follows verified safe roads. Pull over in a safe location before using the device.</p></div>})}{vehicles.every((v: AnyRecord)=>v.status!=="En route") && <div className="panel driver-empty">No active assignments right now.<br/>Dispatch a delivery from Command Center.</div>}</div></div></Portal>}

    <footer className="app-footer"><span>RELIEFGRID <i>·</i> RESPONSE NETWORK</span><span>Simulated demo data · Not for real emergency decisions</span><button onClick={openAudit}>View audit log →</button></footer>

    {showRequest && <div className="modal-backdrop" onMouseDown={e => { if(e.target===e.currentTarget)setShowRequest(false); }}><section className="modal"><div className="modal-top"><div><div className="eyebrow">CAMP INTAKE</div><h2>Create relief request</h2></div><button className="close-modal" onClick={() => setShowRequest(false)}>×</button></div><p>We’ll prioritize the need, reserve the nearest stock, and assign a vehicle.</p><form onSubmit={submitRequest}><label>Relief camp<select value={request.camp_id} onChange={e => setRequest({...request,camp_id:e.target.value})}>{camps.map((c: AnyRecord)=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label><div className="form-row"><label>Supply<select value={request.item} onChange={e => setRequest({...request,item:e.target.value})}>{["Water","Food","Medicine","Blankets","Fuel"].map(x=><option key={x}>{x}</option>)}</select></label><label>Quantity<input type="number" min="1" max="5000" value={request.quantity} onChange={e=>setRequest({...request,quantity:e.target.value})}/></label></div><label>Notes <textarea value={request.note} onChange={e=>setRequest({...request,note:e.target.value})} placeholder="Optional context for the coordinator" maxLength={240}/></label><button className="primary-wide">Match and submit request →</button></form></section></div>}
    {showAudit && <div className="modal-backdrop" onMouseDown={e => {if(e.target===e.currentTarget)setShowAudit(false);}}><section className="modal audit-modal"><div className="modal-top"><div><div className="eyebrow">TRACEABILITY</div><h2>Decision audit log</h2></div><button className="close-modal" onClick={() => setShowAudit(false)}>×</button></div><p>Agent actions, approvals, and overrides with timestamps.</p><div className="audit-list">{audit.length === 0 ? <div className="feed-empty">Loading decision history…</div> : audit.map((row: AnyRecord,i:number)=><div className="audit-row" key={i}><time>{fmtTime(row.at)}</time><div><b>{row.action.replaceAll("_"," ")}</b><small>{row.actor} · {JSON.stringify(row.details)}</small></div></div>)}</div></section></div>}
  </main>;
}

function Metric({label,value,detail,icon,tone,progress}: {label:string;value:string;detail:string;icon:string;tone:string;progress?:number}) { return <div className="metric-card panel"><div className="metric-main"><div><span className="metric-label">{label}</span><b className="metric-value">{value}</b></div><span className={`metric-icon tone-${tone}`}>{icon}</span></div><div className="metric-detail">{progress !== undefined && <span className="mini-progress"><i style={{width:`${progress}%`}}/></span>}{detail}</div></div>; }
function Portal({title,intro,children}: {title:string;intro:string;children:React.ReactNode}) { return <section className="portal"><div className="portal-heading"><div className="eyebrow">FIELD OPERATIONS</div><h1>{title}</h1><p>{intro}</p></div>{children}</section>; }
function OrderList({orders}: {orders:AnyRecord[]}) { return <div className="order-list">{orders.length===0?<div className="order-empty">No orders have been created.</div>:orders.slice(0,8).map((o:AnyRecord)=><div className="order-item" key={o.id}><div className="order-symbol">{o.item==="Medicine"?"✚":"▤"}</div><div className="order-info"><b>{o.item} <span>×{o.quantity}</span></b><small>{o.camp_name} · {o.supplier_name}</small></div><span className={`status-pill status-${o.status.toLowerCase().replaceAll(" ","-")}`}>{o.status}</span></div>)}</div>; }
