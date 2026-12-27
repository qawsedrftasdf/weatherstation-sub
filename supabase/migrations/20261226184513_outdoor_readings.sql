-- Requires the existing station_ai.placement log (station_placement.sql).
-- This station has one placement log for demo-01. A reboot is not a move.
-- Collapse repeated entries before computing half-open [since, until) periods.
create or replace view station_ai.placement_periods with (security_invoker = true) as
with events as (
  select since, mode, lag(mode) over (order by since) as previous_mode
  from station_ai.placement
)
select since, mode,
       lead(since, 1, 'infinity'::timestamptz) over (order by since) as until_at,
       case when mode = 'outdoor' then since + interval '20 minutes' end as usable_from
from events
where mode is distinct from previous_mode;
revoke all on station_ai.placement_periods from public, anon, authenticated;

-- dashboard_latest and dashboard_series remain unfiltered for diagnostics.
-- Only the dashboard opts in to the new outdoor-only series below.
create or replace function public.dashboard_placement() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('mode', mode, 'since', since, 'usable_from', usable_from)
  from station_ai.placement_periods
  where since <= now() and now() < until_at
$$;

create or replace function station_ai.outdoor_series(p_hours integer)
returns table (
  bucket_start timestamptz, bucket_seconds integer, n integer,
  temperature_c real, humidity_pct real, pressure_hpa real,
  lux real, uv_mv real, rain_raw_min smallint, rssi_dbm real
)
language sql stable security definer set search_path = '' as $$
  with params as (
    select greatest(1, least(coalesce(p_hours, 24), 24 * 31)) as hours
  ), windows as (
    select greatest(p.usable_from, now() - make_interval(hours => params.hours)) as lo,
           least(p.until_at, now()) as hi,
           make_interval(mins => ceil(params.hours * 60.0 / 300)::integer) as width
    from station_ai.placement_periods p cross join params
    where p.mode = 'outdoor' and p.usable_from < p.until_at
      and p.usable_from <= now()
      and p.until_at > now() - make_interval(hours => params.hours)
  ), eligible as (
    -- Filter individual readings BEFORE aggregating. A wide bucket may include
    -- two separate outdoor periods. Clip both ends so no line crosses an indoor gap.
    select r.*, greatest(bin.t, w.lo) as starts, least(bin.t + w.width, w.hi) as ends
    from windows w
    join public.weather_readings r on r.received_at >= w.lo and r.received_at < w.hi
    cross join lateral (
      select date_bin(w.width, r.received_at, '1970-01-01 00:00+00'::timestamptz) as t
    ) bin
    where r.device_id = 'demo-01'
  )
  select starts, greatest(1, ceil(extract(epoch from (ends - starts)))::integer),
         count(*)::integer, avg(temperature_c)::real, avg(humidity_pct)::real,
         avg(pressure_hpa)::real, avg(lux)::real, avg(uv_mv)::real,
         min(rain_raw), avg(rssi_dbm)::real
  from eligible
  group by starts, ends
  order by starts
$$;

-- Bind the private function at definition time. No privileges on the private
-- schema, placement log or readings table are granted to the browser.
create or replace function public.dashboard_outdoor_series(p_hours integer default 24)
returns table (
  bucket_start timestamptz, bucket_seconds integer, n integer,
  temperature_c real, humidity_pct real, pressure_hpa real,
  lux real, uv_mv real, rain_raw_min smallint, rssi_dbm real
)
language sql stable security invoker set search_path = ''
begin atomic
  select * from station_ai.outdoor_series(p_hours);
end;

revoke execute on function station_ai.outdoor_series(integer),
  public.dashboard_outdoor_series(integer) from public, anon, authenticated;
grant execute on function station_ai.outdoor_series(integer),
  public.dashboard_outdoor_series(integer) to anon;
notify pgrst, 'reload schema';
