"""SQLite storage layer for the Weather Station Python MVP.

Separates:
  1. raw_sensor_readings   - unmodified ESP32 readings
  2. forecast_snapshots    - external weather model forecasts (Open-Meteo, etc.)
  3. kma_obs_snapshots     - official KMA ultra-short observations (if collected)
  4. era5_monthly_stats    - 5y / 10y same-month ERA5 statistics
  5. derived_metrics       - computed physics metrics & quality flags
  6. briefing_logs         - LLM inputs, outputs, latency, errors for A/B comparison
  7. api_cache             - TTL cache for external API calls (15-30 min)
  8. provider_quota_state  - daily RPD exhaustion tracker (Pacific Time midnight)
"""

from __future__ import annotations

import csv
import json
import sqlite3
from pathlib import Path
from typing import Any

SCHEMA_SQL = """
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS raw_sensor_readings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id INTEGER,                    -- optional Supabase weather_readings.id
    device_id TEXT NOT NULL,
    fw_version TEXT,
    received_at TEXT NOT NULL,            -- ISO-8601 UTC timestamp
    uptime_s INTEGER,
    rssi_dbm INTEGER,
    temperature_c REAL,
    humidity_pct REAL,
    pressure_hpa REAL,
    lux REAL,
    uv_raw INTEGER CHECK (uv_raw IS NULL OR (uv_raw >= 0 AND uv_raw <= 4095)),
    uv_mv INTEGER CHECK (uv_mv IS NULL OR uv_mv >= 0),
    rain_raw INTEGER CHECK (rain_raw IS NULL OR (rain_raw >= 0 AND rain_raw <= 4095)),
    rain_do INTEGER CHECK (rain_do IS NULL OR rain_do IN (0, 1)),
    is_outdoor_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (is_outdoor_confirmed IN (0, 1)),
    raw_json TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE(device_id, received_at)
);

CREATE INDEX IF NOT EXISTS idx_raw_sensor_time
    ON raw_sensor_readings(device_id, received_at DESC);

CREATE TABLE IF NOT EXISTS forecast_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,               -- e.g. 'open-meteo', 'met-no'
    model TEXT NOT NULL,                  -- e.g. 'best_match', 'ecmwf_ifs025'
    fetched_at TEXT NOT NULL,             -- ISO-8601 UTC
    target_time TEXT NOT NULL,            -- ISO-8601 local/UTC forecast valid time
    granularity TEXT NOT NULL CHECK (granularity IN ('current', 'hourly', 'daily')),
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    grid_elevation_m REAL,                -- model grid height (NOT sensor height)
    temp_c REAL,
    humidity_pct REAL,
    dew_point_c REAL,
    precip_prob_pct REAL,
    precip_mm REAL,
    next_6h_precip_mm REAL,
    pressure_msl_hpa REAL,
    surface_pressure_hpa REAL,
    cloud_cover_pct REAL,
    wind_ms REAL,
    shortwave_rad_mean_wm2 REAL,          -- Open-Meteo shortwave_radiation (prev 1h mean)
    shortwave_rad_instant_wm2 REAL,       -- Open-Meteo shortwave_radiation_instant
    uv_index_max REAL,                    -- daily only
    sunrise TEXT,                         -- daily only
    sunset TEXT,                          -- daily only
    payload_json TEXT,
    UNIQUE(provider, model, granularity, fetched_at, target_time)
);

CREATE INDEX IF NOT EXISTS idx_forecast_target
    ON forecast_snapshots(provider, model, target_time DESC);

CREATE TABLE IF NOT EXISTS kma_obs_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hour_kst TEXT NOT NULL,               -- YYYY-MM-DDTHH
    fetched_at TEXT NOT NULL,
    nx INTEGER,
    ny INTEGER,
    temp_c REAL,
    humidity_pct REAL,
    wind_ms REAL,
    prev_1h_precip_mm REAL,
    raw_json TEXT,
    UNIQUE(hour_kst, nx, ny)
);

CREATE TABLE IF NOT EXISTS era5_monthly_stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    period_month TEXT NOT NULL,           -- YYYY-MM
    span_start_year INTEGER NOT NULL,
    span_end_year INTEGER NOT NULL,
    days_count INTEGER,
    mean_low_c REAL,
    mean_high_c REAL,
    precip_samples INTEGER,
    days_ge_1mm INTEGER,
    fetched_at TEXT NOT NULL,
    UNIQUE(period_month, span_start_year, span_end_year)
);

CREATE TABLE IF NOT EXISTS derived_metrics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sensor_reading_id INTEGER REFERENCES raw_sensor_readings(id) ON DELETE SET NULL,
    computed_at TEXT NOT NULL,
    sensor_elevation_m REAL,              -- NULL until confirmed
    sea_level_pressure_hpa REAL,          -- NULL if elevation unconfirmed
    pressure_status TEXT NOT NULL,
    pressure_change_1h_hpa REAL,
    pressure_change_3h_hpa REAL,
    pressure_trend TEXT,
    dew_point_c REAL,
    dew_point_depression_c REAL,
    clear_sky_lux_ratio REAL,             -- NULL until outdoor clear-sky baseline exists
    rain_plate_state TEXT NOT NULL,       -- dry / wet_candidate / possible_dew_or_frost / indeterminate / sensor_check_disconnected / unknown
    rain_plate_note TEXT,
    mos_training_eligible INTEGER NOT NULL DEFAULT 0 CHECK (mos_training_eligible IN (0, 1)),
    anomalies_json TEXT NOT NULL,
    model_spread_json TEXT,
    era5_comparison_json TEXT,
    metrics_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_derived_time
    ON derived_metrics(computed_at DESC);

CREATE TABLE IF NOT EXISTS briefing_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    comparison_group_id TEXT,             -- links same-input Gemini vs NVIDIA runs
    provider TEXT NOT NULL,               -- 'gemini' | 'nvidia' | 'dry-run'
    model TEXT NOT NULL,
    tier TEXT,                            -- 'routine' | 'deep' | 'production'
    prompt_version TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    input_json TEXT NOT NULL,
    output_text TEXT,
    status TEXT NOT NULL,                 -- 'ok' | 'error' | 'dry_run' | 'skipped_budget'
    error_kind TEXT,                      -- 'rpm_tpm_429' | 'rpd_429' | 'timeout' | 'http' | 'validation' | 'no_key'
    http_status INTEGER,
    attempts INTEGER NOT NULL DEFAULT 1,
    latency_ms INTEGER,
    quality_warnings_json TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_briefing_group
    ON briefing_logs(comparison_group_id, created_at DESC);

CREATE TABLE IF NOT EXISTS api_cache (
    cache_key TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    fetched_at_epoch REAL NOT NULL,
    expires_at_epoch REAL NOT NULL,
    response_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_quota_state (
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    pt_date TEXT NOT NULL,                -- YYYY-MM-DD in America/Los_Angeles (handles DST)
    requests_used INTEGER NOT NULL DEFAULT 0,
    rpd_exhausted INTEGER NOT NULL DEFAULT 0 CHECK (rpd_exhausted IN (0, 1)),
    last_error_kind TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (provider, model, pt_date)
);
"""


def connect(db_path: str | Path) -> sqlite3.Connection:
    path = Path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db(db_path: str | Path) -> sqlite3.Connection:
    conn = connect(db_path)
    conn.executescript(SCHEMA_SQL)
    conn.commit()
    return conn


def insert_raw_sensor_reading(conn: sqlite3.Connection, row: dict[str, Any]) -> int:
    """Inserts a raw ESP32 reading (idempotent on device_id + received_at). Returns row id."""
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO raw_sensor_readings (
            source_id, device_id, fw_version, received_at, uptime_s, rssi_dbm,
            temperature_c, humidity_pct, pressure_hpa, lux,
            uv_raw, uv_mv, rain_raw, rain_do, is_outdoor_confirmed, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            row.get("source_id"),
            row["device_id"],
            row.get("fw_version") or row.get("fw"),
            row["received_at"],
            row.get("uptime_s"),
            row.get("rssi_dbm"),
            row.get("temperature_c"),
            row.get("humidity_pct"),
            row.get("pressure_hpa"),
            row.get("lux"),
            row.get("uv_raw"),
            row.get("uv_mv"),
            row.get("rain_raw"),
            row.get("rain_do"),
            1 if row.get("is_outdoor_confirmed") else 0,
            json.dumps(row, ensure_ascii=False),
        ),
    )
    conn.commit()
    if cur.lastrowid and cur.rowcount > 0:
        return int(cur.lastrowid)
    existing = conn.execute(
        "SELECT id FROM raw_sensor_readings WHERE device_id = ? AND received_at = ?",
        (row["device_id"], row["received_at"]),
    ).fetchone()
    return int(existing["id"]) if existing else 0


def insert_forecast_snapshots(conn: sqlite3.Connection, rows: list[dict[str, Any]]) -> int:
    if not rows:
        return 0
    inserted = 0
    for r in rows:
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO forecast_snapshots (
                provider, model, fetched_at, target_time, granularity,
                latitude, longitude, grid_elevation_m,
                temp_c, humidity_pct, dew_point_c, precip_prob_pct, precip_mm,
                next_6h_precip_mm, pressure_msl_hpa, surface_pressure_hpa,
                cloud_cover_pct, wind_ms, shortwave_rad_mean_wm2,
                shortwave_rad_instant_wm2, uv_index_max, sunrise, sunset, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                r["provider"],
                r["model"],
                r["fetched_at"],
                r["target_time"],
                r["granularity"],
                r["latitude"],
                r["longitude"],
                r.get("grid_elevation_m"),
                r.get("temp_c"),
                r.get("humidity_pct"),
                r.get("dew_point_c"),
                r.get("precip_prob_pct"),
                r.get("precip_mm"),
                r.get("next_6h_precip_mm"),
                r.get("pressure_msl_hpa"),
                r.get("surface_pressure_hpa"),
                r.get("cloud_cover_pct"),
                r.get("wind_ms"),
                r.get("shortwave_rad_mean_wm2"),
                r.get("shortwave_rad_instant_wm2"),
                r.get("uv_index_max"),
                r.get("sunrise"),
                r.get("sunset"),
                json.dumps(r.get("payload", r), ensure_ascii=False),
            ),
        )
        inserted += cur.rowcount
    conn.commit()
    return inserted


def insert_kma_obs(conn: sqlite3.Connection, obs: dict[str, Any]) -> int:
    cur = conn.execute(
        """
        INSERT OR IGNORE INTO kma_obs_snapshots (
            hour_kst, fetched_at, nx, ny, temp_c, humidity_pct, wind_ms, prev_1h_precip_mm, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            obs["hour_kst"],
            obs["fetched_at"],
            obs.get("nx", 60),
            obs.get("ny", 121),
            obs.get("temp_c"),
            obs.get("humidity_pct"),
            obs.get("wind_ms"),
            obs.get("prev_1h_precip_mm"),
            json.dumps(obs, ensure_ascii=False),
        ),
    )
    conn.commit()
    return cur.rowcount


def insert_era5_stats(conn: sqlite3.Connection, period_month: str, stats: list[dict[str, Any]], fetched_at: str) -> int:
    inserted = 0
    for s in stats:
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO era5_monthly_stats (
                period_month, span_start_year, span_end_year, days_count,
                mean_low_c, mean_high_c, precip_samples, days_ge_1mm, fetched_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                period_month,
                s["start"],
                s["end"],
                s.get("days"),
                s.get("meanLowC"),
                s.get("meanHighC"),
                s.get("precipSamples"),
                s.get("daysAtLeast1mm"),
                fetched_at,
            ),
        )
        inserted += cur.rowcount
    conn.commit()
    return inserted


def insert_derived_metrics(conn: sqlite3.Connection, row: dict[str, Any]) -> int:
    cur = conn.execute(
        """
        INSERT INTO derived_metrics (
            sensor_reading_id, computed_at, sensor_elevation_m,
            sea_level_pressure_hpa, pressure_status,
            pressure_change_1h_hpa, pressure_change_3h_hpa, pressure_trend,
            dew_point_c, dew_point_depression_c, clear_sky_lux_ratio,
            rain_plate_state, rain_plate_note, mos_training_eligible,
            anomalies_json, model_spread_json, era5_comparison_json, metrics_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            row.get("sensor_reading_id"),
            row["computed_at"],
            row.get("sensor_elevation_m"),
            row.get("sea_level_pressure_hpa"),
            row["pressure_status"],
            row.get("pressure_change_1h_hpa"),
            row.get("pressure_change_3h_hpa"),
            row.get("pressure_trend"),
            row.get("dew_point_c"),
            row.get("dew_point_depression_c"),
            row.get("clear_sky_lux_ratio"),
            row["rain_plate_state"],
            row.get("rain_plate_note"),
            1 if row.get("mos_training_eligible") else 0,
            json.dumps(row.get("anomalies", []), ensure_ascii=False),
            json.dumps(row.get("model_spread"), ensure_ascii=False) if row.get("model_spread") is not None else None,
            json.dumps(row.get("era5_comparison"), ensure_ascii=False) if row.get("era5_comparison") is not None else None,
            json.dumps(row, ensure_ascii=False),
        ),
    )
    conn.commit()
    return int(cur.lastrowid)


def insert_briefing_log(conn: sqlite3.Connection, log: dict[str, Any]) -> int:
    cur = conn.execute(
        """
        INSERT INTO briefing_logs (
            comparison_group_id, provider, model, tier, prompt_version,
            input_hash, input_json, output_text, status, error_kind,
            http_status, attempts, latency_ms, quality_warnings_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            log.get("comparison_group_id"),
            log["provider"],
            log["model"],
            log.get("tier"),
            log["prompt_version"],
            log["input_hash"],
            log["input_json"],
            log.get("output_text"),
            log["status"],
            log.get("error_kind"),
            log.get("http_status"),
            int(log.get("attempts", 1)),
            log.get("latency_ms"),
            json.dumps(log.get("quality_warnings", []), ensure_ascii=False),
        ),
    )
    conn.commit()
    return int(cur.lastrowid)


def export_mos_ready_csv(conn: sqlite3.Connection, output_path: str | Path) -> int:
    """Exports ONLY outdoor-confirmed readings joined with derived metrics.

    Intentionally excludes indoor rows so bias-correction experiments stay clean.
    """
    rows = conn.execute(
        """
        SELECT
            r.received_at,
            r.device_id,
            r.temperature_c,
            r.humidity_pct,
            r.pressure_hpa,
            r.lux,
            r.uv_raw,
            r.uv_mv,
            r.rain_raw,
            r.rain_do,
            d.sea_level_pressure_hpa,
            d.dew_point_c,
            d.dew_point_depression_c,
            d.pressure_change_1h_hpa,
            d.pressure_change_3h_hpa,
            d.rain_plate_state
        FROM raw_sensor_readings r
        LEFT JOIN derived_metrics d ON d.sensor_reading_id = r.id
        WHERE r.is_outdoor_confirmed = 1
        ORDER BY r.received_at ASC
        """
    ).fetchall()
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = [
        "received_at", "device_id", "temperature_c", "humidity_pct",
        "pressure_hpa", "lux", "uv_raw", "uv_mv", "rain_raw", "rain_do",
        "sea_level_pressure_hpa", "dew_point_c", "dew_point_depression_c",
        "pressure_change_1h_hpa", "pressure_change_3h_hpa", "rain_plate_state",
    ]
    with out.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for row in rows:
            writer.writerow(dict(row))
    return len(rows)


def table_counts(conn: sqlite3.Connection) -> dict[str, int]:
    tables = (
        "raw_sensor_readings",
        "forecast_snapshots",
        "kma_obs_snapshots",
        "era5_monthly_stats",
        "derived_metrics",
        "briefing_logs",
        "api_cache",
        "provider_quota_state",
    )
    return {
        t: int(conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0])
        for t in tables
    }
