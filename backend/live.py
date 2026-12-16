"""Live data lookups.

Each function returns None when its key is missing or the provider call fails, so the
caller can fall back to the seeded demo data. No new packages are needed.
"""
from __future__ import annotations

import json
import logging
import urllib.parse
import urllib.request
from typing import Any

from .config import (MAPBOX_DIRECTIONS_URL, MAPBOX_GEOCODE_URL, MAPBOX_TOKEN, OPENWEATHER_GEO_URL,
                     OPENWEATHER_KEY, OPENWEATHER_URL, REGION)

log = logging.getLogger("reliefgrid.live")

# Last call result per provider: None = not tried yet, True = ok, False = failed.
last_ok: dict[str, bool | None] = {"weather": None, "routing": None}


def _get_json(provider: str, url: str, params: dict[str, Any], timeout: int = 4) -> Any:
    try:
        with urllib.request.urlopen(f"{url}?{urllib.parse.urlencode(params)}", timeout=timeout) as response:
            return json.loads(response.read())
    except Exception as exc:
        log.warning("%s call failed: %s", provider, exc)
        return None


def weather_at(lat: float, lng: float) -> dict[str, Any] | None:
    """Current conditions from OpenWeather for any point. Rain is mm/h and wind is km/h."""
    if not OPENWEATHER_KEY:
        return None
    data = _get_json("OpenWeather", OPENWEATHER_URL, {"lat": lat, "lon": lng, "units": "metric", "appid": OPENWEATHER_KEY})
    if not (data and "main" in data):
        return None
    rain = float((data.get("rain") or {}).get("1h", 0) or 0)
    wind = float((data.get("wind") or {}).get("speed", 0) or 0) * 3.6
    return {
        "rain": round(rain, 1), "wind": round(wind, 1), "temp": round(float(data["main"].get("temp", 0))),
        "condition": ((data.get("weather") or [{}])[0]).get("description", "").capitalize(),
        "source": "OpenWeather live", "risk": "High" if rain > 12 else "Moderate" if rain > 4 else "Low",
    }


def weather_live() -> dict[str, Any] | None:
    """Current conditions for the demo region."""
    live = weather_at(REGION["weather_latitude"], REGION["weather_longitude"])
    last_ok["weather"] = bool(live)
    return live


def geocode_place(query: str) -> dict[str, Any] | None:
    """Find any city, state or address: Mapbox geocoding first, then OpenWeather geocoding."""
    q = query.strip()
    if len(q) < 2:
        return None
    if MAPBOX_TOKEN:
        data = _get_json("Mapbox geocoding", f"{MAPBOX_GEOCODE_URL}/{urllib.parse.quote(q, safe='')}.json",
                         {"access_token": MAPBOX_TOKEN, "limit": 1, "autocomplete": "false"}, timeout=6)
        features = (data or {}).get("features") or []
        if features:
            feature = features[0]
            lng, lat = feature["center"]
            bbox = feature.get("bbox") or []
            span = max(bbox[2] - bbox[0], bbox[3] - bbox[1]) if len(bbox) == 4 else 0
            zoom = 6 if span > 5 else 8 if span > 1 else 10 if span > 0.2 else 13
            return {"name": feature.get("text") or q, "full_name": feature.get("place_name") or q,
                    "lat": round(lat, 5), "lng": round(lng, 5), "zoom": zoom, "provider": "Mapbox geocoding"}
    if OPENWEATHER_KEY:
        data = _get_json("OpenWeather geocoding", OPENWEATHER_GEO_URL, {"q": q, "limit": 1, "appid": OPENWEATHER_KEY})
        if data:
            place = data[0]
            full = ", ".join(part for part in [place.get("name"), place.get("state"), place.get("country")] if part)
            return {"name": place.get("name") or q, "full_name": full,
                    "lat": round(float(place["lat"]), 5), "lng": round(float(place["lon"]), 5), "zoom": 10,
                    "provider": "OpenWeather geocoding"}
    return None


def route_live(origin: tuple[float, float], destination: tuple[float, float]) -> dict[str, Any] | None:
    """Driving distance and time from Mapbox Directions. Points are (lat, lng)."""
    if not MAPBOX_TOKEN:
        return None
    coords = f"{origin[1]},{origin[0]};{destination[1]},{destination[0]}"
    data = _get_json("Mapbox", f"{MAPBOX_DIRECTIONS_URL}/{coords}", {"access_token": MAPBOX_TOKEN, "overview": "false"})
    routes = (data or {}).get("routes") or []
    last_ok["routing"] = bool(routes)
    if not routes:
        return None
    return {"km": round(routes[0]["distance"] / 1000, 1), "minutes": round(routes[0]["duration"] / 60), "provider": "Mapbox"}


def status() -> dict[str, Any]:
    """Key presence and last call result per provider. Never returns a key."""
    return {
        "weather": {"provider": "OpenWeather", "key": bool(OPENWEATHER_KEY), "ok": last_ok["weather"]},
        "routing": {"provider": "Mapbox", "key": bool(MAPBOX_TOKEN), "ok": last_ok["routing"]},
    }
