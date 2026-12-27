"""Unit tests for the Weather Station Python MVP (stdlib unittest only)."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

MVP_DIR = Path(__file__).resolve().parents[1]
if str(MVP_DIR) not in sys.path:
    sys.path.insert(0, str(MVP_DIR))

from briefing import build_compact_briefing_input, check_briefing_quality
from db import export_mos_ready_csv, init_db, insert_raw_sensor_reading, table_counts
from llm_client import (
    HttpResult,
    classify_rate_limit,
    compare_providers,
    generate_briefing,
    pacific_date_key,
    reject_decision_as_rain_probability,
)
from open_meteo import build_open_meteo_url, fetch_open_meteo_cached
from physics import (
    classify_rain_plate,
    clear_sky_lux_ratio,
    compute_all_metrics,
    dew_point_c,
    pressure_tendency,
    sea_level_pressure_hpa,
)


class WeatherMvpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "test.sqlite3"
        self.conn = init_db(self.db_path)

    def tearDown(self) -> None:
        self.conn.close()
        self.tmp.cleanup()

    def test_dew_point_and_invalid(self) -> None:
        dp = dew_point_c(26.41, 34.69)
        self.assertIsNotNone(dp)
        self.assertTrue(8.0 < dp < 11.0, f"Unexpected dew point: {dp}")
        self.assertIsNone(dew_point_c(20.0, 0.0))
        self.assertIsNone(dew_point_c(None, 50.0))

    def test_sea_level_pressure_requires_elevation(self) -> None:
        val, status = sea_level_pressure_hpa(1018.27, 26.41, None)
        self.assertIsNone(val)
        self.assertEqual(status, "elevation_unconfirmed")

        slp, status = sea_level_pressure_hpa(1013.0, 15.0, 50.0)
        self.assertEqual(status, "ok")
        self.assertIsNotNone(slp)
        self.assertGreater(slp, 1013.0)

    def test_pressure_tendency(self) -> None:
        now = datetime(2026, 12, 26, 15, 0, tzinfo=timezone.utc)
        history = [
            (now - timedelta(hours=3), 1020.0),
            (now - timedelta(hours=1), 1018.5),
        ]
        t = pressure_tendency(1017.5, now, history)
        self.assertEqual(t["change_1h_hpa"], -1.0)
        self.assertEqual(t["change_3h_hpa"], -2.5)
        self.assertEqual(t["trend"], "falling_rapidly")

    def test_clear_sky_lux_ratio_never_invents_baseline(self) -> None:
        ratio, status = clear_sky_lux_ratio(300.0, None)
        self.assertIsNone(ratio)
        self.assertEqual(status, "pending_clear_sky_reference")
        ratio, status = clear_sky_lux_ratio(300.0, 600.0)
        self.assertEqual((ratio, status), (0.5, "ok"))

    def test_rain_plate_dew_frost_filter(self) -> None:
        self.assertEqual(classify_rain_plate(0)[0], "sensor_check_disconnected")
        self.assertEqual(classify_rain_plate(4095)[0], "dry")
        self.assertEqual(classify_rain_plate(3500)[0], "indeterminate")

        # Wet range outdoors with tiny dew-point spread & no KMA rain -> possible dew/frost
        state, _ = classify_rain_plate(
            2200,
            temp_c=1.0,
            humidity_pct=96.0,
            dp_c=0.4,
            kma_prev_1h_mm=0.0,
            is_outdoor_confirmed=True,
        )
        self.assertEqual(state, "possible_dew_or_frost")

        # Indoor unconfirmed -> never reports rain
        state_in, _ = classify_rain_plate(2200, is_outdoor_confirmed=False)
        self.assertEqual(state_in, "wet_candidate")

    def test_indoor_gap_blocks_mos_training(self) -> None:
        now = datetime(2026, 12, 26, 15, 8, tzinfo=timezone.utc)
        reading = {
            "received_at": now.isoformat(),
            "temperature_c": 26.41,
            "humidity_pct": 34.69,
            "pressure_hpa": 1018.27,
            "lux": 28.33,
            "uv_raw": 0,
            "uv_mv": 142,
            "rain_raw": 4095,
        }
        derived = compute_all_metrics(
            reading,
            now_utc=now,
            kma_obs={"temp_c": -7.4, "prev_1h_precip_mm": 0.0},
            is_outdoor_confirmed=True,
        )
        codes = {a["code"] for a in derived["anomalies"]}
        self.assertIn("uv_adc_floor_suspect", codes)
        self.assertIn("large_sensor_kma_gap", codes)
        self.assertFalse(derived["mos_training_eligible"])

    def test_open_meteo_cache_and_daily_uv_separation(self) -> None:
        calls = 0

        def fake_fetcher(url: str, timeout: float) -> dict:
            nonlocal calls
            calls += 1
            return {
                "latitude": 37.26,
                "longitude": 127.03,
                "elevation": 28.0,
                "current": {
                    "time": "2026-12-27T00:00",
                    "temperature_2m": -7.1,
                    "relative_humidity_2m": 44,
                    "precipitation": 0.0,
                    "cloud_cover": 10,
                    "pressure_msl": 1021.0,
                    "surface_pressure": 1017.5,
                },
                "hourly": {
                    "time": ["2026-12-27T00:00", "2026-12-27T01:00"],
                    "temperature_2m": [-7.1, -7.5],
                    "relative_humidity_2m": [44, 46],
                    "dew_point_2m": [-17.0, -17.2],
                    "precipitation_probability": [0, 0],
                    "precipitation": [0.0, 0.0],
                    "pressure_msl": [1021.0, 1021.2],
                    "surface_pressure": [1017.5, 1017.7],
                    "cloud_cover": [10, 15],
                    "shortwave_radiation": [0.0, 0.0],
                    "shortwave_radiation_instant": [0.0, 0.0],
                },
                "daily": {
                    "time": ["2026-12-27"],
                    "uv_index_max": [2.8],
                    "sunrise": ["2026-12-27T07:45"],
                    "sunset": ["2026-12-27T17:24"],
                },
            }

        url = build_open_meteo_url(__import__("config").OpenMeteoSettings())
        self.assertIn("uv_index_max", url)
        self.assertIn("shortwave_radiation_instant", url)

        first = fetch_open_meteo_cached(self.conn, fetcher=fake_fetcher, now_epoch=1000.0)
        second = fetch_open_meteo_cached(self.conn, fetcher=fake_fetcher, now_epoch=1500.0)
        third = fetch_open_meteo_cached(self.conn, fetcher=fake_fetcher, now_epoch=3000.0)

        self.assertEqual(first["source"], "live")
        self.assertEqual(second["source"], "cache")
        self.assertEqual(third["source"], "live")
        self.assertEqual(calls, 2)

        daily_uv = self.conn.execute(
            "SELECT uv_index_max FROM forecast_snapshots WHERE granularity = 'daily'"
        ).fetchone()
        self.assertAlmostEqual(daily_uv["uv_index_max"], 2.8)
        hourly_uv = self.conn.execute(
            "SELECT COUNT(*) FROM forecast_snapshots WHERE granularity = 'hourly' AND uv_index_max IS NOT NULL"
        ).fetchone()[0]
        self.assertEqual(hourly_uv, 0)

    def test_pacific_date_dst(self) -> None:
        # 2026-07-01 07:30 UTC == 2026-07-01 00:30 PDT (UTC-7)
        self.assertEqual(pacific_date_key(datetime(2026, 7, 1, 7, 30, tzinfo=timezone.utc)), "2026-07-01")
        # 2026-12-27 07:30 UTC == 2026-12-26 23:30 PST (UTC-8)
        self.assertEqual(pacific_date_key(datetime(2026, 12, 27, 7, 30, tzinfo=timezone.utc)), "2026-12-26")

    def test_rate_limit_classification_and_fallback(self) -> None:
        self.assertEqual(classify_rate_limit(429, "Quota exceeded: requests per day"), "rpd_429")
        self.assertEqual(classify_rate_limit(429, "Rate limit: requests per minute"), "rpm_tpm_429")

        seen_models: list[str] = []

        def fake_gemini_transport(url: str, headers: dict, body: dict, timeout: float) -> HttpResult:
            self.assertNotIn("key=", url)  # key must stay in header, not URL
            if "gemini-3.5-flash-lite" in url:
                seen_models.append("gemini-3.5-flash-lite")
                return HttpResult(429, '{"error":{"message":"Quota exceeded per day"}}', {})
            seen_models.append("gemma-4-31b-it")
            return HttpResult(
                200,
                json.dumps({"candidates": [{"content": {"parts": [{"text": "예보 범위는 -8도에서 -6도입니다."}]}}]}),
                {},
            )

        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-dummy-not-real"}):
            res = generate_briefing(
                self.conn,
                {"hour_kst": "2026-12-27T00", "forecasts": []},
                provider="gemini",
                tier="routine",
                transport=fake_gemini_transport,
                now_utc=datetime(2026, 12, 26, 15, 0, tzinfo=timezone.utc),
            )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["model"], "gemma-4-31b-it")
        self.assertEqual(seen_models, ["gemini-3.5-flash-lite", "gemma-4-31b-it"])

        # Second call skips already RPD-exhausted model without calling it again
        seen_models.clear()
        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-dummy-not-real"}):
            res2 = generate_briefing(
                self.conn,
                {"hour_kst": "2026-12-27T01", "forecasts": []},
                provider="gemini",
                tier="routine",
                transport=fake_gemini_transport,
                now_utc=datetime(2026, 12, 26, 15, 10, tzinfo=timezone.utc),
            )
        self.assertEqual(res2["status"], "ok")
        self.assertEqual(seen_models, ["gemma-4-31b-it"])

    def test_rpm_retry_and_decision_guard(self) -> None:
        attempts = 0
        sleeps: list[float] = []

        def fake_nvidia(url: str, headers: dict, body: dict, timeout: float) -> HttpResult:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                return HttpResult(429, "Rate limit exceeded: requests per minute", {})
            return HttpResult(
                200,
                json.dumps({"choices": [{"finish_reason": "stop", "message": {"content": "실황과 예보 범위가 일치합니다."}}]}),
                {},
            )

        with patch.dict(os.environ, {"NVIDIA_API_KEY": "test-dummy-not-real"}):
            res = generate_briefing(
                self.conn,
                {"hour_kst": "2026-12-27T00", "forecasts": []},
                provider="nvidia",
                transport=fake_nvidia,
                sleep_fn=sleeps.append,
            )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(attempts, 2)
        self.assertEqual(sleeps, [1.0])

        with self.assertRaises(ValueError):
            reject_decision_as_rain_probability("Nemotron 3.5 Decision 8B", "rain_probability")

    def test_briefing_quality_warnings_and_mos_csv_export(self) -> None:
        warnings = check_briefing_quality(
            "강수 확률은 70%이며 실내 온도와 UV 지수 5입니다.",
            {"forecasts": [{"model": "ecmwf_ifs025"}]},
        )
        self.assertIn("invented_rain_probability", warnings)
        self.assertIn("invented_uv_index", warnings)
        self.assertIn("indoor_word_leak", warnings)

        insert_raw_sensor_reading(
            self.conn,
            {"device_id": "demo-01", "received_at": "2026-12-26T15:00:00+00:00", "temperature_c": 26.0, "is_outdoor_confirmed": False},
        )
        insert_raw_sensor_reading(
            self.conn,
            {"device_id": "demo-01", "received_at": "2026-12-26T15:01:00+00:00", "temperature_c": -6.8, "is_outdoor_confirmed": True},
        )
        out_csv = Path(self.tmp.name) / "mos.csv"
        exported = export_mos_ready_csv(self.conn, out_csv)
        self.assertEqual(exported, 1)  # only outdoor-confirmed row!

        payload = build_compact_briefing_input(
            hour_kst="2026-12-27T00",
            sensor=None,
            derived={"anomalies": [], "rain_plate_state": "dry"},
        )
        cmp_res = compare_providers(self.conn, payload, dry_run=True)
        self.assertEqual(cmp_res["gemini"]["status"], "dry_run")
        self.assertEqual(cmp_res["nvidia"]["status"], "dry_run")
        self.assertEqual(table_counts(self.conn)["briefing_logs"], 2)


if __name__ == "__main__":
    unittest.main()
