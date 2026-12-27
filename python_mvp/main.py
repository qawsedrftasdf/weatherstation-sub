"""CLI entry point for the Weather Station Python MVP.

All commands use stdlib only (no pip install required).
Examples:
  python main.py init-db
  python main.py demo
  python main.py sync-supabase
  python main.py fetch-open-meteo
  python main.py compare --dry-run
  python main.py export-mos-csv --out data/mos_ready.csv
  python main.py status
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

from briefing import build_compact_briefing_input
from config import (
    DEFAULT_DB_PATH,
    DEFAULT_DEVICE_ID,
    SENSOR_ELEVATION_M,
    SENSOR_OUTDOOR_CONFIRMED,
    SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_URL,
)
from db import (
    export_mos_ready_csv,
    init_db,
    insert_derived_metrics,
    insert_era5_stats,
    insert_kma_obs,
    insert_raw_sensor_reading,
    table_counts,
)
from llm_client import compare_providers
from open_meteo import fetch_open_meteo_cached
from physics import compute_all_metrics, parse_iso_utc


def _sync_supabase_latest_readonly(device_id: str = DEFAULT_DEVICE_ID) -> list[dict]:
    """Reads ONLY the public read-only dashboard_latest RPC (publishable key)."""
    url = f"{SUPABASE_URL}/rest/v1/rpc/dashboard_latest?p_device_id={device_id}"
    req = urllib.request.Request(
        url,
        headers={"apikey": SUPABASE_PUBLISHABLE_KEY, "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data if isinstance(data, list) else []


def _load_pressure_history(conn, device_id: str) -> list[tuple[datetime, float]]:
    rows = conn.execute(
        """
        SELECT received_at, pressure_hpa FROM raw_sensor_readings
        WHERE device_id = ? AND pressure_hpa IS NOT NULL
        ORDER BY received_at DESC LIMIT 240
        """,
        (device_id,),
    ).fetchall()
    out: list[tuple[datetime, float]] = []
    for r in rows:
        dt = parse_iso_utc(r["received_at"])
        if dt is not None:
            out.append((dt, float(r["pressure_hpa"])))
    return out


def cmd_init_db(args: argparse.Namespace) -> int:
    conn = init_db(args.db)
    print(f"DB ready: {Path(args.db).resolve()}")
    print(json.dumps(table_counts(conn), ensure_ascii=False, indent=2))
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    conn = init_db(args.db)
    print(json.dumps(table_counts(conn), ensure_ascii=False, indent=2))
    return 0


def cmd_fetch_open_meteo(args: argparse.Namespace) -> int:
    conn = init_db(args.db)
    res = fetch_open_meteo_cached(conn)
    print(
        json.dumps(
            {
                "source": res["source"],
                "grid_elevation_m": res["grid_elevation_m"],
                "sensor_elevation_m": SENSOR_ELEVATION_M,
                "snapshots_inserted": res["snapshots_inserted"],
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


def cmd_sync_supabase(args: argparse.Namespace) -> int:
    conn = init_db(args.db)
    rows = _sync_supabase_latest_readonly(args.device)
    if not rows:
        print("No rows returned from Supabase dashboard_latest.")
        return 1
    row = dict(rows[0])
    row["device_id"] = args.device
    row["is_outdoor_confirmed"] = SENSOR_OUTDOOR_CONFIRMED
    row_id = insert_raw_sensor_reading(conn, row)
    derived = compute_all_metrics(
        row,
        sensor_elevation_m=SENSOR_ELEVATION_M,
        pressure_history=_load_pressure_history(conn, args.device),
        is_outdoor_confirmed=SENSOR_OUTDOOR_CONFIRMED,
    )
    derived["sensor_reading_id"] = row_id
    insert_derived_metrics(conn, derived)
    print(json.dumps({"synced_row_id": row_id, "received_at": row.get("received_at"), "derived": derived}, ensure_ascii=False, indent=2))
    return 0


def cmd_demo(args: argparse.Namespace) -> int:
    """Runs a full offline demo using realistic demo-01 2026-12-26 indoor values."""
    conn = init_db(args.db)
    now = datetime(2026, 12, 26, 15, 8, 6, tzinfo=timezone.utc)
    hist_points = [
        (now - timedelta(hours=3), 1019.05),
        (now - timedelta(hours=1), 1018.45),
    ]
    for ts, p in hist_points:
        insert_raw_sensor_reading(
            conn,
            {
                "device_id": "demo-01-demo",
                "fw_version": "0.3.1",
                "received_at": ts.isoformat(),
                "temperature_c": 26.0,
                "humidity_pct": 35.0,
                "pressure_hpa": p,
                "lux": 27.0,
                "uv_raw": 0,
                "uv_mv": 142,
                "rain_raw": 4095,
                "is_outdoor_confirmed": False,
            },
        )

    latest = {
        "device_id": "demo-01-demo",
        "fw_version": "0.3.1",
        "received_at": now.isoformat(),
        "uptime_s": 780,
        "rssi_dbm": -50,
        "temperature_c": 26.41,
        "humidity_pct": 34.69,
        "pressure_hpa": 1018.27,
        "lux": 28.33,
        "uv_raw": 0,
        "uv_mv": 142,
        "rain_raw": 4095,
        "is_outdoor_confirmed": False,
    }
    row_id = insert_raw_sensor_reading(conn, latest)

    kma = {
        "hour_kst": "2026-12-26T23",
        "fetched_at": now.isoformat(),
        "nx": 60,
        "ny": 121,
        "temp_c": -7.4,
        "humidity_pct": 43.0,
        "wind_ms": 2.2,
        "prev_1h_precip_mm": 0.0,
    }
    insert_kma_obs(conn, kma)

    forecasts = [
        {"model": "ecmwf_ifs025", "tempC": -7.2, "humidityPct": 45, "windMS": 2.0, "next6hMM": 0.0},
        {"model": "gfs_seamless", "tempC": -6.1, "humidityPct": 42, "windMS": 2.5, "next6hMM": 0.0},
        {"model": "icon_seamless", "tempC": -8.3, "humidityPct": 48, "windMS": 1.8, "next6hMM": 0.0},
    ]
    era5 = [
        {"start": 2021, "end": 2025, "days": 155, "meanLowC": -5.1, "meanHighC": 3.4, "precipSamples": 155, "daysAtLeast1mm": 22},
        {"start": 2016, "end": 2025, "days": 310, "meanLowC": -5.4, "meanHighC": 3.2, "precipSamples": 310, "daysAtLeast1mm": 45},
    ]
    insert_era5_stats(conn, "2026-12", era5, now.isoformat())

    derived = compute_all_metrics(
        latest,
        now_utc=now,
        sensor_elevation_m=None,
        pressure_history=_load_pressure_history(conn, "demo-01-demo"),
        kma_obs=kma,
        forecast_rows=forecasts,
        era5_stats=era5,
        is_outdoor_confirmed=False,
    )
    derived["sensor_reading_id"] = row_id
    insert_derived_metrics(conn, derived)

    briefing_input = build_compact_briefing_input(
        hour_kst="2026-12-27T00",
        sensor=latest,
        derived=derived,
        kma_obs=kma,
        forecast_rows=forecasts,
        era5_stats=era5,
        is_outdoor_confirmed=False,
    )
    cmp_res = compare_providers(conn, briefing_input, dry_run=True)

    print(
        json.dumps(
            {
                "db": str(Path(args.db).resolve()),
                "derived": derived,
                "comparison_dry_run": cmp_res,
                "counts": table_counts(conn),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


def cmd_compare(args: argparse.Namespace) -> int:
    conn = init_db(args.db)
    row = conn.execute("SELECT metrics_json FROM derived_metrics ORDER BY id DESC LIMIT 1").fetchone()
    if not row:
        print("No derived_metrics found. Run `python main.py demo` or `sync-supabase` first.")
        return 1
    derived = json.loads(row["metrics_json"])
    payload = build_compact_briefing_input(
        hour_kst=datetime.now(timezone(timedelta(hours=9))).strftime("%Y-%m-%dT%H"),
        sensor=None,
        derived=derived,
        is_outdoor_confirmed=SENSOR_OUTDOOR_CONFIRMED,
    )
    res = compare_providers(conn, payload, dry_run=args.dry_run, gemini_tier=args.tier)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def cmd_export_mos(args: argparse.Namespace) -> int:
    conn = init_db(args.db)
    count = export_mos_ready_csv(conn, args.out)
    print(f"Exported {count} outdoor-confirmed rows to {Path(args.out).resolve()}")
    if count == 0:
        print("Note: Indoor/unconfirmed rows are intentionally excluded from MOS training CSV.")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="ESP32 Weather Station Python MVP")
    p.add_argument("--db", default=str(DEFAULT_DB_PATH), help="SQLite DB file path")
    sub = p.add_subparsers(dest="command", required=True)

    sub.add_parser("init-db", help="Initialize SQLite schema").set_defaults(func=cmd_init_db)
    sub.add_parser("status", help="Show SQLite table row counts").set_defaults(func=cmd_status)
    sub.add_parser("demo", help="Run full offline demo with sample demo-01 data").set_defaults(func=cmd_demo)
    sub.add_parser("fetch-open-meteo", help="Fetch Open-Meteo with 20m SQLite cache").set_defaults(func=cmd_fetch_open_meteo)

    sync_p = sub.add_parser("sync-supabase", help="Read latest row from Supabase read-only RPC")
    sync_p.add_argument("--device", default=DEFAULT_DEVICE_ID)
    sync_p.set_defaults(func=cmd_sync_supabase)

    cmp_p = sub.add_parser("compare", help="Compare Gemini vs NVIDIA on the same input JSON")
    cmp_p.add_argument("--dry-run", action="store_true", help="Do not call live APIs")
    cmp_p.add_argument("--tier", choices=["routine", "deep"], default="routine")
    cmp_p.set_defaults(func=cmd_compare)

    exp_p = sub.add_parser("export-mos-csv", help="Export outdoor-confirmed rows for MOS")
    exp_p.add_argument("--out", default=str(DEFAULT_DB_PATH.parent / "mos_ready.csv"))
    exp_p.set_defaults(func=cmd_export_mos)
    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
