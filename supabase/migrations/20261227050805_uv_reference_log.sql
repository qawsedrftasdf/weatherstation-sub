-- KMA UV references saved by the existing 10-minute brief. No new schedule,
-- no extra AI call. Raw weather_readings are only read, never changed.

-- One row per published KMA value. Repeating the same publication every
-- 10 minutes keeps a single row (primary key).
create table station_ai.uv_reference (
  kind text not null check (kind in ('analysis','forecast')),
  target_start timestamptz not null,
  target_end timestamptz not null check (target_end > target_start),
  issued text not null check (issued ~ '^[0-9]{10}$'),
  value real not null check (value >= 0 and value < 30),
  saved_at timestamptz not null default now(),
  primary key (kind, target_start, issued)
);
alter table station_ai.uv_reference enable row level security;
revoke all on station_ai.uv_reference from public, anon, authenticated;

-- Physical moves of individual sensors. Not a placement change (indoor/outdoor).
create table station_ai.sensor_moves (
  at timestamptz primary key,
  sensors text not null,
  note text
);
alter table station_ai.sensor_moves enable row level security;
revoke all on station_ai.sensor_moves from public, anon, authenticated;
-- Reported by the user: temperature/humidity/pressure board lowered at about 13:40 KST.
-- The UV sensor stayed where it was, so UV comparisons continue across this time.
insert into station_ai.sensor_moves(at, sensors, note)
values ('2026-12-27 13:40+09', '온습도·기압', '상자 옆에서 아래로 내림. 자외선 센서는 그대로.')
on conflict do nothing;

-- Only the brief that currently holds the claimed receipt may write.
-- Times are derived from KMA's own publication stamp (KST), not from the client.
create function station_ai.save_uv_reference(p_ticket uuid, p_rows jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare added integer := 0;
begin
  perform 1 from station_ai.cache
    where singleton and claimed and ticket = p_ticket and requested > now() - interval '2 minutes';
  if not found or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) > 16 then
    return 0;
  end if;
  insert into station_ai.uv_reference(kind, target_start, target_end, issued, value)
  select x.kind, x.starts, x.starts + case when x.kind = 'analysis' then interval '1 hour' else interval '3 hours' end,
         x.issued, x.value
  from (
    select r.kind, r.issued, r.value,
           make_timestamptz(substr(r.issued,1,4)::int, substr(r.issued,5,2)::int, substr(r.issued,7,2)::int,
                            substr(r.issued,9,2)::int, 0, 0, 'Asia/Seoul') + make_interval(hours => 3 * r.slot) as starts
    from jsonb_to_recordset(p_rows) as r(kind text, issued text, slot integer, value real)
    where r.issued ~ '^20[0-9]{8}$' and substr(r.issued,5,2)::int between 1 and 12
      and substr(r.issued,7,2)::int between 1 and 31 and substr(r.issued,9,2)::int between 0 and 23
      and ((r.kind = 'analysis' and r.slot = 0) or (r.kind = 'forecast' and r.slot between 0 and 8))
      and r.value >= 0 and r.value < 30
  ) x
  where x.starts between now() - interval '2 days' and now() + interval '2 days'
  on conflict do nothing;
  get diagnostics added = row_count;
  return added;
end $$;
create function public.save_uv_reference(p_ticket uuid, p_rows jsonb) returns integer
language sql volatile security invoker set search_path = ''
return station_ai.save_uv_reference(p_ticket, p_rows);
revoke execute on function station_ai.save_uv_reference(uuid, jsonb), public.save_uv_reference(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function station_ai.save_uv_reference(uuid, jsonb), public.save_uv_reference(uuid, jsonb) to anon;

-- KMA satellite analysis (an hourly value) next to the station readings from
-- 5 minutes before to 5 minutes after the same hour. 3-hour forecast maxima are
-- never used here. status says why an hour cannot be used for calibration.
create function station_ai.uv_comparison(p_days integer)
returns table (
  hour_start timestamptz, kma_index real, issued text,
  n integer, before_n integer, after_n integer,
  uv_raw_median real, uv_mv_median real, lux_median real,
  status text, moved text
)
language sql stable security definer set search_path = '' as $$
  with a as (
    select distinct on (u.target_start) u.target_start, u.value, u.issued
    from station_ai.uv_reference u
    where u.kind = 'analysis'
      and u.target_start >= now() - make_interval(days => greatest(1, least(coalesce(p_days, 14), 60)))
    order by u.target_start, u.saved_at desc
  ), w as (
    select a.target_start, a.value, a.issued, r.received_at, r.uv_raw, r.uv_mv, r.lux, r.fw,
           exists (
             select 1 from station_ai.placement_periods p
             where p.mode = 'outdoor' and r.received_at >= p.usable_from and r.received_at < p.until_at
           ) as outdoor
    from a
    left join public.weather_readings r
      on r.device_id = 'demo-01'
     and r.received_at >= a.target_start - interval '5 minutes'
     and r.received_at < a.target_start + interval '5 minutes'
  )
  select w.target_start, w.value, w.issued,
         count(w.received_at)::integer,
         (count(*) filter (where w.received_at < w.target_start))::integer,
         (count(*) filter (where w.received_at >= w.target_start))::integer,
         (percentile_cont(0.5) within group (order by w.uv_raw))::real,
         (percentile_cont(0.5) within group (order by w.uv_mv))::real,
         (percentile_cont(0.5) within group (order by w.lux))::real,
         case
           when count(w.received_at) = 0 then 'no_data'
           when bool_or(not w.outdoor) then 'indoor'
           when bool_or(w.fw is distinct from '0.3.1') then 'device'
           when count(*) filter (where w.received_at < w.target_start) < 3
             or count(*) filter (where w.received_at >= w.target_start) < 3 then 'gap'
           when bool_or(w.uv_raw is null or w.uv_mv is null or w.uv_raw in (0, 4095)
                        or w.uv_mv < 150 or w.uv_mv >= 3100) then 'range'
           else 'ok'
         end,
         (select string_agg(m.sensors, ', ' order by m.at) from station_ai.sensor_moves m where m.at <= w.target_start)
  from w
  group by w.target_start, w.value, w.issued
  order by w.target_start desc
$$;

create function public.dashboard_uv_comparison(p_days integer default 14)
returns table (
  hour_start timestamptz, kma_index real, issued text,
  n integer, before_n integer, after_n integer,
  uv_raw_median real, uv_mv_median real, lux_median real,
  status text, moved text
)
language sql stable security invoker set search_path = ''
begin atomic
  select * from station_ai.uv_comparison(p_days);
end;
revoke execute on function station_ai.uv_comparison(integer), public.dashboard_uv_comparison(integer)
  from public, anon, authenticated;
grant execute on function station_ai.uv_comparison(integer), public.dashboard_uv_comparison(integer) to anon;
notify pgrst, 'reload schema';
