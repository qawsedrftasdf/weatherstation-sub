-- 실내/실외 전환 기록. 실외 설치 후: insert into station_ai.placement(mode) values ('outdoor');
create table station_ai.placement (
  since timestamptz primary key default now(),
  mode text not null check (mode in ('indoor','outdoor'))
);
alter table station_ai.placement enable row level security;
revoke all on station_ai.placement from public, anon, authenticated;
insert into station_ai.placement(since, mode) values ('2000-01-01+00','indoor');
create function public.dashboard_placement() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('mode', mode, 'since', since) from station_ai.placement
  where since <= now() order by since desc limit 1
$$;
revoke all on function public.dashboard_placement() from public;
grant execute on function public.dashboard_placement() to anon;
