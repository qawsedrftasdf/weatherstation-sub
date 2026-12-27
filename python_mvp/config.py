"""Configuration for the Weather Station Python MVP.

NOTE: Never put API keys or device tokens in this file.
Keys are read only from environment variables at runtime:
  - GEMINI_API_KEY
  - NVIDIA_API_KEY
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_DB_PATH = BASE_DIR / "data" / "weather_mvp.sqlite3"

# Example read-only Supabase RPC endpoints (publishable key only).
# Same public key as dashboard/config.js; never place a secret/service_role key here.
SUPABASE_URL = "https://project.example.invalid"
SUPABASE_PUBLISHABLE_KEY = "YOUR_PUBLISHABLE_KEY"
DEFAULT_DEVICE_ID = "demo-01"

# Public example only (Suwon).
STATION_LATITUDE = 37.26
STATION_LONGITUDE = 127.03
DASHBOARD_LATITUDE = 37.26
DASHBOARD_LONGITUDE = 127.03
OPEN_METEO_GRID_ELEVATION_M = 28.0  # Reference only; NOT the sensor's actual altitude!

# Set this to a float (meters above sea level) ONLY after measuring real sensor altitude.
SENSOR_ELEVATION_M: float | None = None

# Set True ONLY after the ESP32 is physically installed outdoors.
# While False, forecast bias correction (MOS) training is blocked.
SENSOR_OUTDOOR_CONFIRMED: bool = False

# Caching & freshness rules
OPEN_METEO_CACHE_TTL_SECONDS = 20 * 60  # 20 minutes (within 15-30 min target)
SENSOR_STALE_SECONDS = 180  # Matches dashboard/api/analyze.js & app.js (3 min)
INDOOR_TEMP_GAP_WARNING_C = 8.0  # Large |T_sensor - T_kma| indicates indoor/shaded mismatch

# Empirical rain plate observations from demo-01 (2026-12-26).
# These are NOT a rainfall calibration or mm threshold.
RAIN_PLATE_DRY_RAW = 4095
RAIN_PLATE_OBS_WET_LOW = 1758
RAIN_PLATE_OBS_WET_HIGH = 2894

# Dew / frost ambiguity thresholds (heuristic filter, NOT a rain forecast)
DEW_RISK_SPREAD_C = 1.5
FROST_RISK_TEMP_C = 0.0
HIGH_RH_PCT = 85.0

# Model candidates from handoff.
# IMPORTANT: Gemini model names and quotas below are UNVERIFIED against the live account.
# You can override them via environment variables without editing code.
GEMINI_ROUTINE_CHAIN = (
    "gemini-3.5-flash-lite",  # unverified
    "gemma-4-31b-it",         # unverified
)
GEMINI_DEEP_CHAIN = (
    "gemini-4-hydrogen",      # unverified
    "gemini-helium",          # unverified
    "gemini-3.8-flash",       # unverified
)
GEMINI_DEEP_DAILY_LIMIT = 10  # Keep within 8-12/day budget
NVIDIA_DEFAULT_MODEL = "nvidia/nemotron-3.5-super-vl-120b-a12b"  # verified in production

# Deprecated / excluded models
EXCLUDED_MODELS = frozenset({"gemini-3.6-flash"})


@dataclass(frozen=True)
class OpenMeteoSettings:
    latitude: float = STATION_LATITUDE
    longitude: float = STATION_LONGITUDE
    timezone: str = "Asia/Seoul"
    forecast_days: int = 3
    cache_ttl_seconds: int = OPEN_METEO_CACHE_TTL_SECONDS
    base_url: str = "https://api.open-meteo.com/v1/forecast"
