"use client";

import { useEffect, useMemo } from "react";
import L from "leaflet";
import { MapContainer, Marker, Polygon, Polyline, Popup, TileLayer, Tooltip, useMap } from "react-leaflet";

type Entity = { id: string; name: string; lat: number; lng: number; [key: string]: any };
type Props = { center: [number, number]; camps: Entity[]; suppliers: Entity[]; vehicles: Entity[]; routes: Record<string, [number, number][]>; routeChanges: Entity[]; floodZones: [number, number][][]; blockedRoads: string[]; roadNodes: Entity[]; roads: Entity[]; layers: Record<string, boolean>; onSelect: (entity: Entity, kind: string) => void };

function icon(color: string, glyph: string, size = 28) {
  return L.divIcon({ className: "map-icon-wrap", html: `<span class="map-pin" style="--pin:${color};--size:${size}px">${glyph}</span>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
}

function Recenter({ center }: { center: [number, number] }) {
  const map = useMap();
  useEffect(() => { map.setView(center, 12); }, [center, map]);
  return null;
}

export default function MapView({ center, camps, suppliers, vehicles, routes, routeChanges, floodZones, blockedRoads, roadNodes, roads, layers, onSelect }: Props) {
  const campIcon = useMemo(() => icon("#fb7185", "⌂", 27), []);
  const supplierIcon = useMemo(() => icon("#4ade80", "▣", 26), []);
  const vehicleIcon = useMemo(() => icon("#60a5fa", "↗", 25), []);
  return <MapContainer center={center} zoom={12} className="leaflet-map" zoomControl={false} scrollWheelZoom>
    <Recenter center={center} />
    <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
    {layers.roads && roads.map(road => {
      const from = roadNodes.find(node => node.id === road.from), to = roadNodes.find(node => node.id === road.to);
      if (!from || !to) return null;
      const closed = blockedRoads.includes(road.name);
      const color = closed ? "#fb4545" : road.risk === "risky" ? "#fbbf24" : "#4ade80";
      return <Polyline key={road.name} positions={[[from.lat,from.lng],[to.lat,to.lng]]} pathOptions={{ color, weight: closed ? 4 : 2.5, dashArray: closed ? "7 7" : "", opacity: .8 }}><Tooltip>{road.name} · {closed ? "CLOSED" : road.risk.toUpperCase()}</Tooltip></Polyline>;
    })}
    {layers.floods && floodZones.map((zone, index) => <Polygon key={index} positions={zone} pathOptions={{ color: "#f43f5e", fillColor: "#e11d48", fillOpacity: .3, weight: 2, dashArray: "5 5" }}><Tooltip>Active flood zone · high risk</Tooltip></Polygon>)}
    {layers.routes && routeChanges.map(change => change.old_route?.length > 1 && <Polyline key={`old-${change.vehicle_id}`} positions={change.old_route} pathOptions={{ color: "#b8c2c2", weight: 3, opacity: .35, dashArray: "3 8" }}><Tooltip>{change.vehicle_name} · original route</Tooltip></Polyline>)}
    {layers.routes && Object.entries(routes).map(([id, points]) => points?.length > 1 && <Polyline key={id} positions={points} pathOptions={{ color: blockedRoads.length ? "#a78bfa" : "#38bdf8", weight: 3, opacity: .7, dashArray: "8 6" }} />)}
    {layers.suppliers && suppliers.map(s => <Marker key={s.id} position={[s.lat,s.lng]} icon={supplierIcon} eventHandlers={{ click: () => onSelect(s, "supplier") }}><Popup><b>{s.name}</b><br />{s.kind}<br />Water {s.stock?.Water ?? 0} · Food {s.stock?.Food ?? 0}<br />Open {s.open}</Popup></Marker>)}
    {layers.camps && camps.map(c => <Marker key={c.id} position={[c.lat,c.lng]} icon={campIcon} eventHandlers={{ click: () => onSelect(c, "camp") }}><Popup><b>{c.name}</b><br />{c.population.toLocaleString()} people · {c.status}<br />Patients {c.patients} · Needs {Object.keys(c.needs ?? {}).join(", ")}</Popup></Marker>)}
    {layers.vehicles && vehicles.map(v => <Marker key={v.id} position={[v.lat,v.lng]} icon={vehicleIcon} eventHandlers={{ click: () => onSelect(v, "vehicle") }}><Popup><b>{v.name}</b> · {v.status}<br />Driver {v.driver} · Fuel {v.fuel}%<br />Progress {Math.round(v.progress)}%</Popup></Marker>)}
  </MapContainer>;
}
