"""Builds compact JSON inputs for LLM weather briefings and validates outputs."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

PROMPT_VERSION = "mvp-v1"

SYSTEM_PROMPT = (
    "기상 해설자처럼 자연스러운 한국어 2~3문장으로만 설명한다. "
    "입력 JSON에 있는 관측값, 파생지표, 예보 범위, ERA5 과거 통계만 사용한다. "
    "입력에 없는 강수 확률, 예상 강수량(mm), UV 지수, 센서 정확도, 보정식, 설치 장소를 "
    "절대로 만들어내지 않는다. "
    "빗물센서가 'possible_dew_or_frost' 또는 'indeterminate' 또는 'sensor_check_disconnected'이면 "
    "단정적인 비/강수 판정을 내리지 말고 판정 보류 또는 점검 필요로 표현한다. "
    "is_outdoor_confirmed가 false이거나 large_sensor_kma_gap 경고가 있으면 "
    "센서 기온을 실외 기온이나 예보 오차로 해석하지 않는다. "
    "마크다운 없이 해설 문장만 출력한다."
)

# Simple heuristic guardrails for catching hallucinated claims during A/B evaluation.
_WARN_PATTERNS = (
    ("invented_rain_probability", re.compile(r"강수\s*확률\s*(?:은|는|이|가)?\s*\d+\s*%")),
    ("invented_uv_index", re.compile(r"(?:UV|자외선)\s*지수\s*(?:은|는|이|가)?\s*\d+")),
    ("indoor_word_leak", re.compile(r"실내\s*온도")),
)


def build_compact_briefing_input(
    *,
    hour_kst: str,
    sensor: dict[str, Any] | None,
    derived: dict[str, Any],
    kma_obs: dict[str, Any] | None = None,
    forecast_rows: list[dict[str, Any]] | None = None,
    era5_stats: list[dict[str, Any]] | None = None,
    is_outdoor_confirmed: bool = False,
) -> dict[str, Any]:
    """Produces a compact, hallucination-resistant JSON dict for LLM comparison."""
    stale = any(a.get("code") == "stale_reading" for a in derived.get("anomalies", []))
    esp_payload: dict[str, Any] | None = None
    if sensor is not None and not stale:
        esp_payload = {
            "temp_c": sensor.get("temperature_c"),
            "humidity_pct": sensor.get("humidity_pct"),
            "pressure_hpa": sensor.get("pressure_hpa"),
            "lux": sensor.get("lux"),
            "uv_raw": sensor.get("uv_raw"),
            "uv_mv": sensor.get("uv_mv"),
            "rain_raw": sensor.get("rain_raw"),
            "rain_plate_state": derived.get("rain_plate_state"),
            "is_outdoor_confirmed": bool(is_outdoor_confirmed),
        }

    compact: dict[str, Any] = {
        "hour_kst": hour_kst,
        "esp32": esp_payload,
        "derived": {
            "dew_point_c": derived.get("dew_point_c"),
            "dew_point_depression_c": derived.get("dew_point_depression_c"),
            "sea_level_pressure_hpa": derived.get("sea_level_pressure_hpa"),
            "pressure_status": derived.get("pressure_status"),
            "pressure_change_1h_hpa": derived.get("pressure_change_1h_hpa"),
            "pressure_change_3h_hpa": derived.get("pressure_change_3h_hpa"),
            "pressure_trend": derived.get("pressure_trend"),
            "rain_plate_state": derived.get("rain_plate_state"),
            "mos_training_eligible": derived.get("mos_training_eligible"),
            "anomaly_codes": [a.get("code") for a in derived.get("anomalies", [])],
        },
        "kma_obs": (
            {
                "hour_kst": kma_obs.get("hour_kst"),
                "temp_c": kma_obs.get("temp_c"),
                "humidity_pct": kma_obs.get("humidity_pct"),
                "wind_ms": kma_obs.get("wind_ms"),
                "prev_1h_precip_mm": kma_obs.get("prev_1h_precip_mm"),
            }
            if kma_obs
            else None
        ),
        "forecasts": [
            {
                "model": r.get("model"),
                "temp_c": r.get("tempC"),
                "humidity_pct": r.get("humidityPct"),
                "wind_ms": r.get("windMS"),
                "next_6h_mm": r.get("next6hMM"),
            }
            for r in (forecast_rows or [])[:3]
        ],
        "model_spread": derived.get("model_spread"),
        "era5_same_month": [
            {
                "start": h.get("start"),
                "end": h.get("end"),
                "mean_low_c": h.get("meanLowC"),
                "mean_high_c": h.get("meanHighC"),
                "days_ge_1mm": h.get("daysAtLeast1mm"),
                "precip_samples": h.get("precipSamples"),
            }
            for h in (era5_stats or [])[:2]
        ],
    }
    return compact


def canonical_json_and_hash(payload: dict[str, Any]) -> tuple[str, str]:
    text = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]
    return text, digest


def check_briefing_quality(text: str | None, input_payload: dict[str, Any]) -> list[str]:
    """Flags common hallucination risks without modifying the original output."""
    if not text or not text.strip():
        return ["empty_output"]
    warnings: list[str] = []
    has_precip_prob = any(
        r.get("precip_prob_pct") is not None for r in input_payload.get("forecasts", [])
    )
    for code, pattern in _WARN_PATTERNS:
        if code == "invented_rain_probability" and has_precip_prob:
            continue
        if pattern.search(text):
            warnings.append(code)
    return warnings
