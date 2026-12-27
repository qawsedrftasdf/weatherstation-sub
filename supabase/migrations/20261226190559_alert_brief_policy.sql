-- Only a claimed, short-lived briefing receipt may advance this station's state.
create table station_ai.alert_policy (
  singleton boolean primary key default true check (singleton),
  active text[],
  handled timestamptz,
  next_heavy text not null default 'gemini-helium',
  quota_day date,
  helium integer not null default 0 check (helium between 0 and 20),
  hydrogen integer not null default 0 check (hydrogen between 0 and 20)
);
alter table station_ai.alert_policy enable row level security;
revoke all on station_ai.alert_policy from public, anon, authenticated;
insert into station_ai.alert_policy(singleton) values(true);

create function station_ai.choose_alert_model(p_ticket uuid, p_alerts text[])
returns text language plpgsql security definer set search_path='' as $$
declare
  run_at timestamptz;
  today date := (now() at time zone 'America/Los_Angeles')::date;
  state station_ai.alert_policy;
  chosen text;
begin
  select requested into run_at from station_ai.cache
    where singleton and claimed and ticket=p_ticket and requested>now()-interval '2 minutes'
    for update;
  if not found or p_alerts is null or cardinality(p_alerts)>24 or exists (
    select from unnest(p_alerts) a where a is null or
      a !~ '^(강풍|호우|한파|건조|폭풍해일|풍랑|태풍|대설|황사|폭염|안개|지진해일)(주의보|경보|중대경보)$'
  ) then return null; end if;
  select * into state from station_ai.alert_policy where singleton for update;
  if state.handled >= run_at then return null; end if;
  if state.quota_day is distinct from today then
    state.helium := 0;
    state.hydrogen := 0;
  end if;
  -- First good snapshot is the baseline. A removal by itself is not a new warning.
  if state.active is not null and not (state.active @> p_alerts) then
    if state.helium<20 and (state.next_heavy='gemini-helium' or state.hydrogen>=20) then
      chosen := 'gemini-helium';
      state.helium := state.helium + 1;
      state.next_heavy := 'gemini-4-hydrogen';
    elsif state.hydrogen<20 then
      chosen := 'gemini-4-hydrogen';
      state.hydrogen := state.hydrogen + 1;
      state.next_heavy := 'gemini-helium';
    end if;
  end if;
  update station_ai.alert_policy set active=p_alerts,handled=run_at,quota_day=today,
    helium=state.helium,hydrogen=state.hydrogen,next_heavy=state.next_heavy where singleton;
  return chosen;
end $$;
create function public.choose_alert_model(p_ticket uuid,p_alerts text[]) returns text
language sql volatile security invoker set search_path=''
return station_ai.choose_alert_model(p_ticket,p_alerts);
revoke execute on function station_ai.choose_alert_model(uuid,text[]), public.choose_alert_model(uuid,text[]) from public,anon,authenticated;
grant execute on function station_ai.choose_alert_model(uuid,text[]), public.choose_alert_model(uuid,text[]) to anon;
notify pgrst,'reload schema';
