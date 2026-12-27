"""Gemini & NVIDIA LLM fallback wrapper with DST-aware RPD tracking.

Security & scientific rules:
  - API keys are read ONLY from environment variables (GEMINI_API_KEY, NVIDIA_API_KEY).
  - Keys are never logged, printed, or stored in SQLite.
  - 429 RPM/TPM errors retry with bounded exponential backoff.
  - 429 RPD (daily quota) errors immediately mark the model exhausted until
    Pacific Time midnight (DST-aware) and fall back to the next model.
  - Excluded / deprecated models (e.g. gemini-3.6-flash) are rejected.
  - Decision model probabilities must NEVER be used as real rain probability.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from briefing import PROMPT_VERSION, SYSTEM_PROMPT, canonical_json_and_hash, check_briefing_quality
from config import (
    EXCLUDED_MODELS,
    GEMINI_DEEP_CHAIN,
    GEMINI_DEEP_DAILY_LIMIT,
    GEMINI_ROUTINE_CHAIN,
    NVIDIA_DEFAULT_MODEL,
)
from db import insert_briefing_log

try:
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore[assignment]
    ZoneInfoNotFoundError = Exception  # type: ignore[assignment,misc]


def _nth_weekday_of_month(year: int, month: int, weekday: int, n: int) -> int:
    """Returns day-of-month (1-31) for the nth weekday (Mon=0..Sun=6)."""
    first = datetime(year, month, 1)
    offset = (weekday - first.weekday()) % 7
    return 1 + offset + (n - 1) * 7


def pacific_offset(dt_utc: datetime) -> timedelta:
    """Exact US Pacific Time UTC offset (handles DST without requiring tzdata)."""
    if ZoneInfo is not None:
        try:
            tz = ZoneInfo("America/Los_Angeles")
            off = dt_utc.astimezone(tz).utcoffset()
            if off is not None:
                return off
        except Exception:
            pass

    # Standard US DST rule since 2007:
    # Starts 2nd Sunday in March at 02:00 PST (10:00 UTC)
    # Ends 1st Sunday in November at 02:00 PDT (09:00 UTC)
    utc = dt_utc.astimezone(timezone.utc)
    y = utc.year
    dst_start_utc = datetime(y, 3, _nth_weekday_of_month(y, 3, 6, 2), 10, 0, tzinfo=timezone.utc)
    dst_end_utc = datetime(y, 11, _nth_weekday_of_month(y, 11, 6, 1), 9, 0, tzinfo=timezone.utc)
    if dst_start_utc <= utc < dst_end_utc:
        return timedelta(hours=-7)  # PDT
    return timedelta(hours=-8)  # PST


def pacific_date_key(dt_utc: datetime | None = None) -> str:
    now = (dt_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    pt = now + pacific_offset(now)
    return pt.strftime("%Y-%m-%d")


def reject_decision_as_rain_probability(source: str, field_name: str) -> None:
    """Explicit safety guard required by project rules."""
    if field_name.lower() in {"rain_probability", "precip_prob", "precipitation_probability"} and any(
        tag in source.lower() for tag in ("decision", "decider")
    ):
        raise ValueError(
            "Decision/Decider model probabilities must NOT be used as real precipitation probability."
        )


def classify_rate_limit(http_status: int, error_body: str, retry_after_header: str | None = None) -> str:
    """Distinguishes daily quota exhaustion (RPD) from burst limits (RPM/TPM)."""
    if http_status != 429:
        return "http"
    text = (error_body or "").lower()
    rpd_hints = (
        "perday",
        "per_day",
        "per day",
        "daily",
        "rpd",
        "generatecontentrequestsperday",
        "free_tier_requests",
    )
    if any(h in text for h in rpd_hints):
        return "rpd_429"
    rpm_hints = ("perminute", "per_minute", "per minute", "rpm", "tpm", "tokens per minute", "rate limit")
    if any(h in text for h in rpm_hints):
        return "rpm_tpm_429"
    # Conservative fallback: if Retry-After is very large (> 1 hour), treat as RPD.
    if retry_after_header:
        try:
            if float(retry_after_header) >= 3600:
                return "rpd_429"
        except ValueError:
            pass
    return "rpm_tpm_429"


@dataclass
class HttpResult:
    status: int
    body: str
    headers: dict[str, str]


HttpTransport = Callable[[str, dict[str, str], dict[str, Any], float], HttpResult]


def _default_transport(url: str, headers: dict[str, str], body: dict[str, Any], timeout: float) -> HttpResult:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return HttpResult(
                status=resp.status,
                body=resp.read().decode("utf-8", errors="replace"),
                headers={k.lower(): v for k, v in resp.headers.items()},
            )
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace") if exc.fp else str(exc)
        return HttpResult(
            status=exc.code,
            body=err_body,
            headers={k.lower(): v for k, v in (exc.headers.items() if exc.headers else [])},
        )


def _is_rpd_exhausted(conn: sqlite3.Connection, provider: str, model: str, pt_date: str) -> bool:
    row = conn.execute(
        "SELECT rpd_exhausted FROM provider_quota_state WHERE provider = ? AND model = ? AND pt_date = ?",
        (provider, model, pt_date),
    ).fetchone()
    return bool(row and row["rpd_exhausted"] == 1)


def _record_quota_event(
    conn: sqlite3.Connection,
    provider: str,
    model: str,
    pt_date: str,
    *,
    increment_usage: bool = False,
    mark_rpd_exhausted: bool = False,
    error_kind: str | None = None,
) -> None:
    inc = 1 if increment_usage else 0
    ex = 1 if mark_rpd_exhausted else 0
    conn.execute(
        """
        INSERT INTO provider_quota_state (provider, model, pt_date, requests_used, rpd_exhausted, last_error_kind)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, model, pt_date) DO UPDATE SET
            requests_used = provider_quota_state.requests_used + ?,
            rpd_exhausted = CASE WHEN ? = 1 THEN 1 ELSE provider_quota_state.rpd_exhausted END,
            last_error_kind = COALESCE(?, provider_quota_state.last_error_kind),
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        """,
        (provider, model, pt_date, inc, ex, error_kind, inc, ex, error_kind),
    )
    conn.commit()


def _tier_daily_used(conn: sqlite3.Connection, models: tuple[str, ...], pt_date: str) -> int:
    if not models:
        return 0
    placeholders = ",".join("?" for _ in models)
    row = conn.execute(
        f"SELECT COALESCE(SUM(requests_used), 0) FROM provider_quota_state WHERE provider = 'gemini' AND pt_date = ? AND model IN ({placeholders})",
        (pt_date, *models),
    ).fetchone()
    return int(row[0]) if row else 0


def _call_single_model(
    provider: str,
    model: str,
    user_json: str,
    api_key: str,
    transport: HttpTransport,
    timeout: float,
) -> tuple[HttpResult, str | None]:
    if provider == "gemini":
        # Key passed in header (x-goog-api-key), NOT in query string, to avoid URL logging leaks.
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        }
        body = {
            "system_instruction": {"parts": [{"text": SYSTEM_PROMPT}]},
            "contents": [{"role": "user", "parts": [{"text": user_json}]}],
            "generationConfig": {"temperature": 0.15, "maxOutputTokens": 600},
        }
        resp = transport(url, headers, body, timeout)
        if 200 <= resp.status < 300:
            data = json.loads(resp.body)
            parts = (data.get("candidates") or [{}])[0].get("content", {}).get("parts") or []
            text = "".join(p.get("text", "") for p in parts if isinstance(p, dict)).strip()
            return resp, text or None
        return resp, None

    if provider == "nvidia":
        url = "https://integrate.api.nvidia.com/v1/chat/completions"
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        }
        body = {
            "model": model,
            "temperature": 0.15,
            "max_tokens": 800,
            "chat_template_kwargs": {"enable_thinking": False},
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_json},
            ],
        }
        resp = transport(url, headers, body, timeout)
        if 200 <= resp.status < 300:
            data = json.loads(resp.body)
            choice = (data.get("choices") or [{}])[0]
            text = (choice.get("message") or {}).get("content")
            if isinstance(text, str) and text.strip():
                return resp, text.strip()
            return resp, None
        return resp, None

    raise ValueError(f"Unsupported provider: {provider}")


def generate_briefing(
    conn: sqlite3.Connection,
    input_payload: dict[str, Any],
    *,
    provider: str,
    tier: str = "routine",
    models: tuple[str, ...] | None = None,
    comparison_group_id: str | None = None,
    dry_run: bool = False,
    max_rpm_retries: int = 2,
    base_backoff_s: float = 1.0,
    timeout: float = 25.0,
    now_utc: datetime | None = None,
    transport: HttpTransport | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """Runs a provider fallback chain and logs every attempt to SQLite."""
    user_json, input_hash = canonical_json_and_hash(input_payload)
    pt_date = pacific_date_key(now_utc)
    fn = transport or _default_transport

    if models is None:
        if provider == "gemini":
            env_override = os.getenv("GEMINI_MODELS")
            if env_override:
                models = tuple(m.strip() for m in env_override.split(",") if m.strip())
            else:
                models = GEMINI_DEEP_CHAIN if tier == "deep" else GEMINI_ROUTINE_CHAIN
        elif provider == "nvidia":
            models = (os.getenv("NVIDIA_MODEL") or NVIDIA_DEFAULT_MODEL,)
        else:
            raise ValueError(f"Unknown provider: {provider}")

    # Filter excluded/deprecated models (e.g. gemini-3.6-flash)
    active_models = tuple(m for m in models if m not in EXCLUDED_MODELS)
    if not active_models:
        raise ValueError("All configured models are excluded/deprecated.")

    if dry_run:
        fake_text = (
            f"[DRY-RUN:{provider}/{active_models[0]}] "
            f"실제 API 호출 없이 입력 구조와 폴백 체인을 점검했습니다 (input_hash={input_hash})."
        )
        warnings = check_briefing_quality(fake_text, input_payload)
        insert_briefing_log(
            conn,
            {
                "comparison_group_id": comparison_group_id,
                "provider": provider,
                "model": active_models[0],
                "tier": tier,
                "prompt_version": PROMPT_VERSION,
                "input_hash": input_hash,
                "input_json": user_json,
                "output_text": fake_text,
                "status": "dry_run",
                "attempts": 0,
                "latency_ms": 0,
                "quality_warnings": warnings,
            },
        )
        return {"status": "dry_run", "provider": provider, "model": active_models[0], "text": fake_text}

    if provider == "gemini" and tier == "deep":
        used = _tier_daily_used(conn, active_models, pt_date)
        if used >= GEMINI_DEEP_DAILY_LIMIT:
            insert_briefing_log(
                conn,
                {
                    "comparison_group_id": comparison_group_id,
                    "provider": provider,
                    "model": active_models[0],
                    "tier": tier,
                    "prompt_version": PROMPT_VERSION,
                    "input_hash": input_hash,
                    "input_json": user_json,
                    "status": "skipped_budget",
                    "error_kind": "daily_budget_guard",
                    "attempts": 0,
                },
            )
            return {"status": "skipped_budget", "provider": provider, "reason": f"deep daily cap ({GEMINI_DEEP_DAILY_LIMIT}) reached for PT {pt_date}"}

    key_env = "GEMINI_API_KEY" if provider == "gemini" else "NVIDIA_API_KEY"
    api_key = os.getenv(key_env, "").strip()
    if not api_key:
        insert_briefing_log(
            conn,
            {
                "comparison_group_id": comparison_group_id,
                "provider": provider,
                "model": active_models[0],
                "tier": tier,
                "prompt_version": PROMPT_VERSION,
                "input_hash": input_hash,
                "input_json": user_json,
                "status": "error",
                "error_kind": "no_key",
                "attempts": 0,
            },
        )
        return {"status": "error", "error_kind": "no_key", "missing_env": key_env, "provider": provider}

    last_error: dict[str, Any] = {"status": "error", "error_kind": "all_models_exhausted", "provider": provider}

    for model in active_models:
        if _is_rpd_exhausted(conn, provider, model, pt_date):
            continue

        attempts = 0
        for retry in range(max_rpm_retries + 1):
            attempts += 1
            t0 = time.monotonic()
            try:
                resp, text = _call_single_model(provider, model, user_json, api_key, fn, timeout)
            except TimeoutError:
                latency_ms = int((time.monotonic() - t0) * 1000)
                last_error = {"status": "error", "error_kind": "timeout", "provider": provider, "model": model}
                insert_briefing_log(
                    conn,
                    {
                        "comparison_group_id": comparison_group_id,
                        "provider": provider,
                        "model": model,
                        "tier": tier,
                        "prompt_version": PROMPT_VERSION,
                        "input_hash": input_hash,
                        "input_json": user_json,
                        "status": "error",
                        "error_kind": "timeout",
                        "attempts": attempts,
                        "latency_ms": latency_ms,
                    },
                )
                break
            except Exception as exc:
                latency_ms = int((time.monotonic() - t0) * 1000)
                last_error = {"status": "error", "error_kind": "exception", "provider": provider, "model": model, "detail": type(exc).__name__}
                insert_briefing_log(
                    conn,
                    {
                        "comparison_group_id": comparison_group_id,
                        "provider": provider,
                        "model": model,
                        "tier": tier,
                        "prompt_version": PROMPT_VERSION,
                        "input_hash": input_hash,
                        "input_json": user_json,
                        "status": "error",
                        "error_kind": "exception",
                        "attempts": attempts,
                        "latency_ms": latency_ms,
                    },
                )
                break

            latency_ms = int((time.monotonic() - t0) * 1000)
            if 200 <= resp.status < 300 and text:
                _record_quota_event(conn, provider, model, pt_date, increment_usage=True)
                warnings = check_briefing_quality(text, input_payload)
                insert_briefing_log(
                    conn,
                    {
                        "comparison_group_id": comparison_group_id,
                        "provider": provider,
                        "model": model,
                        "tier": tier,
                        "prompt_version": PROMPT_VERSION,
                        "input_hash": input_hash,
                        "input_json": user_json,
                        "output_text": text,
                        "status": "ok",
                        "http_status": resp.status,
                        "attempts": attempts,
                        "latency_ms": latency_ms,
                        "quality_warnings": warnings,
                    },
                )
                return {
                    "status": "ok",
                    "provider": provider,
                    "model": model,
                    "text": text,
                    "latency_ms": latency_ms,
                    "attempts": attempts,
                    "quality_warnings": warnings,
                    "input_hash": input_hash,
                }

            err_kind = classify_rate_limit(resp.status, resp.body, resp.headers.get("retry-after"))
            if err_kind == "rpd_429":
                _record_quota_event(conn, provider, model, pt_date, mark_rpd_exhausted=True, error_kind="rpd_429")
                insert_briefing_log(
                    conn,
                    {
                        "comparison_group_id": comparison_group_id,
                        "provider": provider,
                        "model": model,
                        "tier": tier,
                        "prompt_version": PROMPT_VERSION,
                        "input_hash": input_hash,
                        "input_json": user_json,
                        "status": "error",
                        "error_kind": "rpd_429",
                        "http_status": resp.status,
                        "attempts": attempts,
                        "latency_ms": latency_ms,
                    },
                )
                last_error = {"status": "error", "error_kind": "rpd_429", "provider": provider, "model": model, "http_status": 429}
                break  # Immediate fallback to next model!

            if err_kind == "rpm_tpm_429" and retry < max_rpm_retries:
                sleep_fn(base_backoff_s * (2 ** retry))
                continue

            _record_quota_event(conn, provider, model, pt_date, error_kind=err_kind)
            insert_briefing_log(
                conn,
                {
                    "comparison_group_id": comparison_group_id,
                    "provider": provider,
                    "model": model,
                    "tier": tier,
                    "prompt_version": PROMPT_VERSION,
                    "input_hash": input_hash,
                    "input_json": user_json,
                    "status": "error",
                    "error_kind": err_kind,
                    "http_status": resp.status,
                    "attempts": attempts,
                    "latency_ms": latency_ms,
                },
            )
            last_error = {"status": "error", "error_kind": err_kind, "provider": provider, "model": model, "http_status": resp.status}
            break

    return last_error


def compare_providers(
    conn: sqlite3.Connection,
    input_payload: dict[str, Any],
    *,
    dry_run: bool = False,
    gemini_tier: str = "routine",
    gemini_transport: HttpTransport | None = None,
    nvidia_transport: HttpTransport | None = None,
) -> dict[str, Any]:
    """Runs Gemini and NVIDIA on the EXACT same compact JSON and links logs."""
    group_id = f"cmp-{uuid.uuid4().hex[:10]}"
    gemini_res = generate_briefing(
        conn,
        input_payload,
        provider="gemini",
        tier=gemini_tier,
        comparison_group_id=group_id,
        dry_run=dry_run,
        transport=gemini_transport,
    )
    nvidia_res = generate_briefing(
        conn,
        input_payload,
        provider="nvidia",
        tier="production",
        comparison_group_id=group_id,
        dry_run=dry_run,
        transport=nvidia_transport,
    )
    return {"comparison_group_id": group_id, "gemini": gemini_res, "nvidia": nvidia_res}
