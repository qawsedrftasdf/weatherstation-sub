"""Open-Meteo adapter with 15-30 min SQLite caching.

Scientific safeguards:
  - Keeps Open-Meteo grid elevation (e.g. 28 m) distinct from actual sensor elevation.
  - Keeps `shortwave_radiation` (prev 1h mean, W/m^2) distinct from
    `shortwave_radiation_instant` (instantaneous, W/m^2).
  - Never converts W/m^2 solar radiation into lux.
  - Keeps `uv_index_max` in daily rows only (not available hourly).
  - Uses `best_match` default (Open-Meteo KMA updates stopped after 2026-03-31).
"""

from __future__ import annotations

import json
import sqlite3
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable

from config import OpenMeteoSettings
from db import insert_forecast_snapshots

DAILY_FIELDS = "uv_index_max,sunrise,sunset"
HOURLY_FIELDS = (
    "temperature_2m,relative_humidity_2m,dew_point_2m,"
    "precipitation_probability,precipitation,pressure_msl,"
    "surface_pressure,cloud_cover,shortwave_radiation,shortwave_radiation_instant"
)
CURRENT_FIELDS = (
    "temperature_2m,relative_humidity_2m,precipitation,"
    "cloud_cover,pressure_msl,surface_pressure"
)

JsonFetcher = Callable[[str, float], dict[str, Any]]


def _default_fetcher(url: str, timeout: float = 15.0) -> dict[str, Any]:
    req = urllib.request.Request(url, headers={"User-Agent": "SuwonWeatherStation-MVP/0.1"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def build_open_meteo_url(settings: OpenMeteoSettings) -> str:
    params = {
        "latitude": f"{settings.latitude}",
        "longitude": f"{settings.longitude}",
        "daily": DAILY_FIELDS,
        "hourly": HOURLY_FIELDS,
        "current": CURRENT_FIELDS,
        "timezone": settings.timezone,
        "forecast_days": str(settings.forecast_days),
    }
    return f"{settings.base_url}?{urllib.parse.urlencode(params)}"


def _get_cached(conn: sqlite3.Connection, cache_key: str, now_epoch: float) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT response_json, expires_at_epoch FROM api_cache WHERE cache_key = ?",
        (cache_key,),
    ).fetchone()
    if row and float(row["expires_at_epoch"]) > now_epoch:
        return json.loads(row["response_json"])
    return None


def _set_cached(
    conn: sqlite3.Connection,
    cache_key: str,
    provider: str,
    data: dict[str, Any],
    now_epoch: float,
    ttl_seconds: int,
) -> None:
    conn.execute(
        """
        INSERT INTO api_cache (cache_key, provider, fetched_at_epoch, expires_at_epoch, response_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
            fetched_at_epoch = excluded.fetched_at_epoch,
            expires_at_epoch = excluded.expires_at_epoch,
            response_json = excluded.response_json
        """,
        (cache_key, provider, now_epoch, now_epoch + ttl_seconds, json.dumps(data, ensure_ascii=False)),
    )
    conn.commit()


def _at(series: dict[str, Any], field: str, index: int) -> Any:
    values = series.get(field)
    if not isinstance(values, list) or index >= len(values):
        return None
    return values[index]


def normalize_open_meteo_response(
    payload: dict[str, Any],
    fetched_at: str,
    model: str = "best_match",
) -> list[dict[str, Any]]:
    """Normalizes Open-Meteo response into flat snapshot rows for SQLite."""
    lat = float(payload.get("latitude", 0.0))
    lon = float(payload.get("longitude", 0.0))
    grid_elev = payload.get("elevation")
    rows: list[dict[str, Any]] = []

    current = payload.get("current")
    if isinstance(current, dict) and current.get("time"):
        rows.append(
            {
                "provider": "open-meteo",
                "model": model,
                "fetched_at": fetched_at,
                "target_time": current["time"],
                "granularity": "current",
                "latitude": lat,
                "longitude": lon,
                "grid_elevation_m": grid_elev,
                "temp_c": current.get("temperature_2m"),
                "humidity_pct": current.get("relative_humidity_2m"),
                "precip_mm": current.get("precipitation"),
                "cloud_cover_pct": current.get("cloud_cover"),
                "pressure_msl_hpa": current.get("pressure_msl"),
                "surface_pressure_hpa": current.get("surface_pressure"),
                "payload": current,
            }
        )

    hourly = payload.get("hourly")
    if isinstance(hourly, dict) and isinstance(hourly.get("time"), list):
        times = hourly["time"]
        for i, t in enumerate(times):
            rows.append(
                {
                    "provider": "open-meteo",
                    "model": model,
                    "fetched_at": fetched_at,
                    "target_time": t,
                    "granularity": "hourly",
                    "latitude": lat,
                    "longitude": lon,
                    "grid_elevation_m": grid_elev,
                    "temp_c": _at(hourly, "temperature_2m", i),
                    "humidity_pct": _at(hourly, "relative_humidity_2m", i),
                    "dew_point_c": _at(hourly, "dew_point_2m", i),
                    "precip_prob_pct": _at(hourly, "precipitation_probability", i),
                    "precip_mm": _at(hourly, "precipitation", i),
                    "pressure_msl_hpa": _at(hourly, "pressure_msl", i),
                    "surface_pressure_hpa": _at(hourly, "surface_pressure", i),
                    "cloud_cover_pct": _at(hourly, "cloud_cover", i),
                    "shortwave_rad_mean_wm2": _at(hourly, "shortwave_radiation", i),
                    "shortwave_rad_instant_wm2": _at(hourly, "shortwave_radiation_instant", i),
                    "payload": {
                        "time": t,
                        "shortwave_radiation_note": "prev_1h_mean_wm2",
                        "shortwave_radiation_instant_note": "instantaneous_wm2",
                    },
                }
            )

    daily = payload.get("daily")
    if isinstance(daily, dict) and isinstance(daily.get("time"), list):
        for i, t in enumerate(daily["time"]):
            rows.append(
                {
                    "provider": "open-meteo",
                    "model": model,
                    "fetched_at": fetched_at,
                    "target_time": t,
                    "granularity": "daily",
                    "latitude": lat,
                    "longitude": lon,
                    "grid_elevation_m": grid_elev,
                    "uv_index_max": _at(daily, "uv_index_max", i),
                    "sunrise": _at(daily, "sunrise", i),
                    "sunset": _at(daily, "sunset", i),
                    "payload": {
                        "date": t,
                        "uv_index_max": _at(daily, "uv_index_max", i),
                        "sunrise": _at(daily, "sunrise", i),
                        "sunset": _at(daily, "sunset", i),
                    },
                }
            )

    return rows


def fetch_open_meteo_cached(
    conn: sqlite3.Connection,
    settings: OpenMeteoSettings | None = None,
    *,
    fetcher: JsonFetcher | None = None,
    now_epoch: float | None = None,
    store_snapshots: bool = True,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Fetches Open-Meteo data using SQLite TTL cache (default 20 min)."""
    cfg = settings or OpenMeteoSettings()
    now_ts = time.time() if now_epoch is None else now_epoch
    url = build_open_meteo_url(cfg)
    cache_key = f"open-meteo:{cfg.latitude}:{cfg.longitude}:{cfg.forecast_days}"

    cached = _get_cached(conn, cache_key, now_ts)
    if cached is not None:
        return {
            "source": "cache",
            "url": url,
            "grid_elevation_m": cached.get("elevation"),
            "payload": cached,
            "snapshots_inserted": 0,
        }

    fn = fetcher or _default_fetcher
    payload = fn(url, timeout)
    _set_cached(conn, cache_key, "open-meteo", payload, now_ts, cfg.cache_ttl_seconds)

    inserted = 0
    if store_snapshots:
        fetched_at = datetime.fromtimestamp(now_ts, tz=timezone.utc).isoformat()
        rows = normalize_open_meteo_response(payload, fetched_at=fetched_at, model="best_match")
        inserted = insert_forecast_snapshots(conn, rows)

    return {
        "source": "live",
        "url": url,
        "grid_elevation_m": payload.get("elevation"),
        "payload": payload,
        "snapshots_inserted": inserted,
    }
