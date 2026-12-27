"""Physics calculations, quality checks, and dew/frost false-positive filter.

Rules enforced here:
  - Do NOT fabricate calibration curves, UV index, rainfall mm, or sensor accuracy.
  - Do NOT compute sea-level pressure unless actual sensor elevation is confirmed.
  - Do NOT compute clear-sky lux ratio without a real outdoor clear-sky reference.
  - Ambiguous rain plate readings return 'indeterminate' (판정 보류).
  - Indoor readings (or large sensor-vs-KMA gaps) are flagged NOT eligible for MOS.
"""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

from config import (
    DEW_RISK_SPREAD_C,
    FROST_RISK_TEMP_C,
    HIGH_RH_PCT,
    INDOOR_TEMP_GAP_WARNING_C,
    RAIN_PLATE_DRY_RAW,
    RAIN_PLATE_OBS_WET_HIGH,
    RAIN_PLATE_OBS_WET_LOW,
    SENSOR_STALE_SECONDS,
)


def _is_num(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def parse_iso_utc(ts: str | None) -> datetime | None:
    if not ts or not isinstance(ts, str):
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def dew_point_c(temp_c: float | None, humidity_pct: float | None) -> float | None:
    """Magnus-Tetens dew point formula (deg C). Returns None for invalid inputs."""
    if not (_is_num(temp_c) and _is_num(humidity_pct)):
        return None
    if not (0.0 < humidity_pct <= 100.0):
        return None
    a, b = 17.625, 243.04
    gamma = math.log(humidity_pct / 100.0) + (a * temp_c) / (b + temp_c)
    dp = (b * gamma) / (a - gamma)
    return round(dp, 2)


def dew_point_depression_c(temp_c: float | None, dp_c: float | None) -> float | None:
    if not (_is_num(temp_c) and _is_num(dp_c)):
        return None
    return round(temp_c - dp_c, 2)


def sea_level_pressure_hpa(
    station_pressure_hpa: float | None,
    temp_c: float | None,
    sensor_elevation_m: float | None,
) -> tuple[float | None, str]:
    """Converts station pressure to sea-level pressure using standard barometric formula.

    ONLY runs when the actual sensor elevation (NOT Open-Meteo grid elevation) is known.
    """
    if sensor_elevation_m is None or not _is_num(sensor_elevation_m):
        return None, "elevation_unconfirmed"
    if not (_is_num(station_pressure_hpa) and _is_num(temp_c)):
        return None, "sensor_missing"
    if station_pressure_hpa <= 0:
        return None, "invalid_pressure"
    denom = temp_c + 0.0065 * sensor_elevation_m + 273.15
    if denom <= 0:
        return None, "invalid_temperature"
    factor = (1.0 - (0.0065 * sensor_elevation_m) / denom) ** (-5.257)
    return round(station_pressure_hpa * factor, 2), "ok"


def pressure_tendency(
    current_pressure_hpa: float | None,
    current_time: datetime | None,
    history: list[tuple[datetime, float]],
) -> dict[str, Any]:
    """Computes 1h and 3h pressure change using real timestamped history."""
    result: dict[str, Any] = {
        "change_1h_hpa": None,
        "change_3h_hpa": None,
        "trend": "insufficient_history",
    }
    if not _is_num(current_pressure_hpa) or current_time is None or not history:
        return result

    def _find_change(target_hours: float, tolerance_minutes: float) -> float | None:
        target_sec = target_hours * 3600.0
        tol_sec = tolerance_minutes * 60.0
        best_diff = float("inf")
        best_val: float | None = None
        for ts, p in history:
            if not _is_num(p):
                continue
            age = (current_time - ts).total_seconds()
            if age <= 0:
                continue
            err = abs(age - target_sec)
            if err <= tol_sec and err < best_diff:
                best_diff = err
                best_val = p
        if best_val is None:
            return None
        return round(current_pressure_hpa - best_val, 2)

    c1 = _find_change(1.0, 15.0)
    c3 = _find_change(3.0, 30.0)
    result["change_1h_hpa"] = c1
    result["change_3h_hpa"] = c3

    if c3 is not None:
        if c3 <= -2.0:
            result["trend"] = "falling_rapidly"
        elif c3 <= -0.6:
            result["trend"] = "falling"
        elif c3 >= 2.0:
            result["trend"] = "rising_rapidly"
        elif c3 >= 0.6:
            result["trend"] = "rising"
        else:
            result["trend"] = "steady"
    elif c1 is not None:
        if c1 <= -0.7:
            result["trend"] = "falling_short_window"
        elif c1 >= 0.7:
            result["trend"] = "rising_short_window"
        else:
            result["trend"] = "steady_short_window"
    return result


def clear_sky_lux_ratio(
    measured_lux: float | None,
    reference_clear_sky_lux: float | None,
) -> tuple[float | None, str]:
    """Computes ratio vs measured clear-sky baseline. Never invents a baseline."""
    if not _is_num(measured_lux) or measured_lux < 0:
        return None, "sensor_missing"
    if reference_clear_sky_lux is None or not _is_num(reference_clear_sky_lux) or reference_clear_sky_lux <= 0:
        return None, "pending_clear_sky_reference"
    return round(measured_lux / reference_clear_sky_lux, 3), "ok"


def classify_rain_plate(
    rain_raw: int | None,
    *,
    temp_c: float | None = None,
    humidity_pct: float | None = None,
    dp_c: float | None = None,
    rain_do: int | None = None,
    kma_prev_1h_mm: float | None = None,
    is_outdoor_confirmed: bool = False,
) -> tuple[str, str]:
    """Classifies resistive rain plate state with dew/frost false-positive filtering.

    Empirical range from demo-01 (2026-12-26):
      - 4095        : dry (repeatedly observed)
      - 1758..2894  : observed wet range (drops / spread water)
      - 0           : seen when signal wire disconnected
      - other       : indeterminate (판정 보류)

    NEVER estimates rainfall amount (mm) or rain probability (%).
    """
    if rain_raw is None or not isinstance(rain_raw, int) or isinstance(rain_raw, bool):
        return "unknown", "빗물센서 값이 없어요."
    if rain_raw < 0 or rain_raw > RAIN_PLATE_DRY_RAW:
        return "unknown", "빗물센서 값이 유효 범위(0~4095)를 벗어났어요."
    if rain_raw == 0:
        return "sensor_check_disconnected", "원시값 0은 신호선 분리 시에도 나타났으므로 배선 확인이 필요해요."
    if rain_raw == RAIN_PLATE_DRY_RAW:
        return "dry", "감지판 건조 범위(4095)예요."

    in_obs_wet_range = RAIN_PLATE_OBS_WET_LOW <= rain_raw <= RAIN_PLATE_OBS_WET_HIGH
    if not in_obs_wet_range:
        return "indeterminate", "실험에서 확인한 건조/젖음 범위를 벗어난 값이라 판정 보류해요."

    if not is_outdoor_confirmed:
        return "wet_candidate", "감지판이 젖음 관측 범위에 있으나 실외 설치가 확인되지 않아 강수 판정을 보류해요."

    spread = dew_point_depression_c(temp_c, dp_c)
    dew_or_frost_risk = False
    reasons: list[str] = []
    if spread is not None and spread <= DEW_RISK_SPREAD_C:
        dew_or_frost_risk = True
        reasons.append(f"기온-이슬점 차이({spread}°C)가 작음")
    if _is_num(temp_c) and temp_c <= FROST_RISK_TEMP_C and _is_num(humidity_pct) and humidity_pct >= HIGH_RH_PCT:
        dew_or_frost_risk = True
        reasons.append("영하·고습 조건")

    no_kma_rain = kma_prev_1h_mm is None or (isinstance(kma_prev_1h_mm, (int, float)) and kma_prev_1h_mm <= 0)
    if dew_or_frost_risk and no_kma_rain:
        reason_text = ", ".join(reasons)
        return (
            "possible_dew_or_frost",
            f"젖음 관측 범위이나 {reason_text} 및 외부 강수 미확인으로 이슬/서리 오탐 가능성이 있어요(강수 판정 보류).",
        )

    if rain_do == 1:
        return "wet_candidate", "AO가 젖음 관측 범위이고 DO도 활성화됐으나, 단독 강수량/강수 여부는 추가 검증이 필요해요."
    return "wet_candidate", "감지판이 젖음 관측 범위에 있어요(강수량 추정 불가, 이슬·물방울 가능성 포함)."


def detect_anomalies(
    reading: dict[str, Any],
    *,
    now_utc: datetime | None = None,
    kma_temp_c: float | None = None,
    is_outdoor_confirmed: bool = False,
) -> list[dict[str, str]]:
    """Detects missing values, staleness, known hardware quirks, and indoor mismatch."""
    anomalies: list[dict[str, str]] = []
    ref_now = now_utc or datetime.now(timezone.utc)
    rec_dt = parse_iso_utc(reading.get("received_at"))
    if rec_dt is not None:
        age_sec = abs((ref_now - rec_dt).total_seconds())
        if age_sec > SENSOR_STALE_SECONDS:
            anomalies.append(
                {
                    "code": "stale_reading",
                    "severity": "warning",
                    "message": f"센서 수신 시각이 기준({SENSOR_STALE_SECONDS}초)보다 오래됨 ({int(age_sec)}초).",
                }
            )

    for key, label in (
        ("temperature_c", "온도(BME280)"),
        ("humidity_pct", "습도(BME280)"),
        ("pressure_hpa", "기압(BME280)"),
        ("lux", "조도(BH1750)"),
    ):
        val = reading.get(key)
        if not _is_num(val):
            anomalies.append({"code": f"missing_{key}", "severity": "warning", "message": f"{label} 값 없음/결측."})

    hum = reading.get("humidity_pct")
    if _is_num(hum) and not (0.0 <= hum <= 100.0):
        anomalies.append({"code": "humidity_out_of_range", "severity": "error", "message": f"습도 범위 이상({hum}%)."})

    lux = reading.get("lux")
    if _is_num(lux) and lux < 0:
        anomalies.append({"code": "lux_sensor_error", "severity": "error", "message": f"BH1750 오류 음수값({lux})."})

    uv_raw = reading.get("uv_raw")
    uv_mv = reading.get("uv_mv")
    if uv_raw == 0 and isinstance(uv_mv, (int, float)) and 100 <= uv_mv <= 160:
        anomalies.append(
            {
                "code": "uv_adc_floor_suspect",
                "severity": "info",
                "message": f"UV raw=0, {uv_mv}mV: ESP32 ADC 저전압 측정 하한 구간 가능성(UV 지수 변환 금지).",
            }
        )

    rain_raw = reading.get("rain_raw")
    if rain_raw == 0:
        anomalies.append(
            {
                "code": "rain_wire_check",
                "severity": "warning",
                "message": "빗물센서 raw=0: 신호선 분리 가능성(배선 확인 필요).",
            }
        )

    temp = reading.get("temperature_c")
    if _is_num(temp) and _is_num(kma_temp_c):
        gap = round(temp - kma_temp_c, 2)
        if abs(gap) >= INDOOR_TEMP_GAP_WARNING_C:
            anomalies.append(
                {
                    "code": "large_sensor_kma_gap",
                    "severity": "warning",
                    "message": f"센서 기온({temp}°C)과 기상청 실황({kma_temp_c}°C) 차이 {gap:+.1f}°C: 실내 설치 가능성(MOS 보정 금지).",
                }
            )
    elif not is_outdoor_confirmed:
        anomalies.append(
            {
                "code": "outdoor_unconfirmed",
                "severity": "info",
                "message": "실외 설치 미확인 상태: 예보 보정(MOS) 학습 제외.",
            }
        )

    return anomalies


def compare_models(
    forecast_rows: list[dict[str, Any]],
    ref_temp_c: float | None = None,
) -> dict[str, Any] | None:
    """Computes inter-model temperature & 6h precipitation spread."""
    if not forecast_rows:
        return None
    temps = [r["tempC"] for r in forecast_rows if _is_num(r.get("tempC"))]
    precips = [r["next6hMM"] for r in forecast_rows if _is_num(r.get("next6hMM"))]
    out: dict[str, Any] = {"models_count": len(forecast_rows)}
    if temps:
        mean_t = sum(temps) / len(temps)
        out["temp_min_c"] = round(min(temps), 2)
        out["temp_max_c"] = round(max(temps), 2)
        out["temp_mean_c"] = round(mean_t, 2)
        out["temp_spread_c"] = round(max(temps) - min(temps), 2)
        if _is_num(ref_temp_c):
            out["ref_minus_model_mean_c"] = round(ref_temp_c - mean_t, 2)
    if precips:
        out["next_6h_precip_min_mm"] = round(min(precips), 2)
        out["next_6h_precip_max_mm"] = round(max(precips), 2)
    return out


def compute_all_metrics(
    reading: dict[str, Any],
    *,
    now_utc: datetime | None = None,
    sensor_elevation_m: float | None = None,
    pressure_history: list[tuple[datetime, float]] | None = None,
    kma_obs: dict[str, Any] | None = None,
    forecast_rows: list[dict[str, Any]] | None = None,
    era5_stats: list[dict[str, Any]] | None = None,
    clear_sky_reference_lux: float | None = None,
    is_outdoor_confirmed: bool = False,
) -> dict[str, Any]:
    ref_now = now_utc or datetime.now(timezone.utc)
    temp = reading.get("temperature_c")
    hum = reading.get("humidity_pct")
    pres = reading.get("pressure_hpa")

    dp = dew_point_c(temp, hum)
    spread = dew_point_depression_c(temp, dp)
    slp, slp_status = sea_level_pressure_hpa(pres, temp, sensor_elevation_m)
    rec_dt = parse_iso_utc(reading.get("received_at")) or ref_now
    tendency = pressure_tendency(pres, rec_dt, pressure_history or [])
    lux_ratio, lux_status = clear_sky_lux_ratio(reading.get("lux"), clear_sky_reference_lux)

    kma_temp = kma_obs.get("temp_c") if kma_obs else None
    kma_rn1 = kma_obs.get("prev_1h_precip_mm") if kma_obs else None
    rain_state, rain_note = classify_rain_plate(
        reading.get("rain_raw"),
        temp_c=temp,
        humidity_pct=hum,
        dp_c=dp,
        rain_do=reading.get("rain_do"),
        kma_prev_1h_mm=kma_rn1,
        is_outdoor_confirmed=is_outdoor_confirmed,
    )
    anomalies = detect_anomalies(
        reading,
        now_utc=ref_now,
        kma_temp_c=kma_temp,
        is_outdoor_confirmed=is_outdoor_confirmed,
    )
    large_gap = any(a["code"] == "large_sensor_kma_gap" for a in anomalies)
    stale = any(a["code"] == "stale_reading" for a in anomalies)
    mos_eligible = bool(is_outdoor_confirmed and not large_gap and not stale and _is_num(temp))

    return {
        "computed_at": ref_now.isoformat(),
        "sensor_elevation_m": sensor_elevation_m,
        "sea_level_pressure_hpa": slp,
        "pressure_status": slp_status,
        "pressure_change_1h_hpa": tendency["change_1h_hpa"],
        "pressure_change_3h_hpa": tendency["change_3h_hpa"],
        "pressure_trend": tendency["trend"],
        "dew_point_c": dp,
        "dew_point_depression_c": spread,
        "clear_sky_lux_ratio": lux_ratio,
        "clear_sky_lux_status": lux_status,
        "rain_plate_state": rain_state,
        "rain_plate_note": rain_note,
        "mos_training_eligible": mos_eligible,
        "anomalies": anomalies,
        "model_spread": compare_models(forecast_rows or [], ref_temp_c=kma_temp),
        "era5_comparison": (
            {"spans": era5_stats, "reference_kma_temp_c": kma_temp}
            if era5_stats
            else None
        ),
    }
