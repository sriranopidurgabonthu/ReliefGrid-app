"""Single source of truth for the demo region and external service settings."""
from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load_env(path: Path | None = None) -> None:
    """Read KEY=VALUE lines from .env. A real environment variable wins over the file."""
    env_file = path or ROOT / ".env"
    if not env_file.exists():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if key and value and key not in os.environ:
            os.environ[key] = value


load_env()

REGION = {
    "name": "Godavari Basin · Riverbend District",
    "center": [16.52, 80.64],
    "zoom": 12,
    "weather_latitude": 16.52,
    "weather_longitude": 80.64,
    "timezone": "Asia/Kolkata",
}
OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
OPENWEATHER_URL = "https://api.openweathermap.org/data/2.5/weather"
MAPBOX_DIRECTIONS_URL = "https://api.mapbox.com/directions/v5/mapbox/driving"
MAPBOX_GEOCODE_URL = "https://api.mapbox.com/geocoding/v5/mapbox.places"
OPENWEATHER_GEO_URL = "https://api.openweathermap.org/geo/1.0/direct"

# Live providers. Leave the key empty to keep the seeded demo data.
OPENWEATHER_KEY = os.getenv("OPENWEATHER_API_KEY", "").strip()
MAPBOX_TOKEN = os.getenv("MAPBOX_ACCESS_TOKEN", "").strip()

# Supabase Auth. Leave empty to use the local demo accounts only.
SUPABASE_URL = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
SUPABASE_ANON_KEY = os.getenv("SUPABASE_ANON_KEY", "").strip()
SUPABASE_SERVICE_ROLE_KEY = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip()
SUPABASE_ENABLED = bool(SUPABASE_URL and SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY)

# Sent (SentDm) for the phone OTP on new accounts. Leave empty to skip the OTP step.
SENT_DM_API_KEY = os.getenv("SENT_DM_API_KEY", "").strip()

# Browser origins allowed to call the API directly. The app normally calls the API
# through the Next.js /api rewrite (same origin), so this matters only for direct calls.
CORS_ORIGINS = [origin.strip().rstrip("/") for origin in os.getenv("CORS_ORIGINS", "").split(",") if origin.strip()] or [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
]
