-- Read-only API for the dashboard.
--
-- The dashboard calls these through the Supabase REST API with the publishable key
-- (safe to ship in a web page):
--   GET /rest/v1/rpc/dashboard_latest?p_device_id=demo-01
--   GET /rest/v1/rpc/dashboard_series?p_hours=24&p_device_id=demo-01
--
-- The tables stay closed to anon. These functions return only what the dashboard
-- shows: the latest row, or time-bucketed averages capped at about 300 points per
-- range (so one request stays small no matter how much data piles up).
-- Buckets with no readings are simply absent: the dashboard draws them as gaps.

create or replace function public.dashboard_latest(p_device_id text default 'demo-01')
returns table (
  received_at   timestamptz,
  fw            text,
  uptime_s      bigint,
  rssi_dbm      smallint,
  temperature_c real,
  humidity_pct  real,
  pressure_hpa  real,
  lux           real,
  uv_raw        smallint,
  uv_mv         smallint,
  rain_raw      smallint
)
language sql
stable
security definer
set search_path = ''
as $$
  select r.received_at, r.fw, r.uptime_s, r.rssi_dbm,
         r.temperature_c, r.humidity_pct, r.pressure_hpa, r.lux,
         r.uv_raw, r.uv_mv, r.rain_raw
  from public.weather_readings r
  where r.device_id = p_device_id
  order by r.received_at desc
  limit 1;
$$;

create or replace function public.dashboard_series(p_hours integer default 24, p_device_id text default 'demo-01')
returns table (
  bucket_start   timestamptz,
  bucket_seconds integer,
  n              integer,
  temperature_c  real,
  humidity_pct   real,
  pressure_hpa   real,
  lux            real,
  uv_mv          real,
  rain_raw_min   smallint,
  rssi_dbm       real
)
language sql
stable
security definer
set search_path = ''
as $$
  with p as (
    -- 1 hour .. 31 days
    select greatest(1, least(coalesce(p_hours, 24), 24 * 31)) as hours
  ), w as (
    -- bucket width: whole minutes, at least 1 minute, at most ~300 buckets per range
    select hours, (greatest(1, ceil(hours * 3600.0 / 300 / 60)) * 60)::integer as width_s
    from p
  )
  select
    to_timestamp((floor(extract(epoch from r.received_at) / w.width_s) * w.width_s)::double precision),
    w.width_s,
    count(*)::integer,
    avg(r.temperature_c)::real,
    avg(r.humidity_pct)::real,
    avg(r.pressure_hpa)::real,
    avg(r.lux)::real,
    avg(r.uv_mv)::real,
    min(r.rain_raw),          -- wettest moment in the bucket (lower = wetter)
    avg(r.rssi_dbm)::real
  from public.weather_readings r
  cross join w
  where r.device_id = p_device_id
    and r.received_at >= now() - make_interval(hours => w.hours)
  group by 1, 2
  order by 1;
$$;

revoke all on function public.dashboard_latest(text) from public;
revoke all on function public.dashboard_series(integer, text) from public;
grant execute on function public.dashboard_latest(text) to anon, authenticated;
grant execute on function public.dashboard_series(integer, text) to anon, authenticated;
