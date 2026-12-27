create extension if not exists pg_cron;
create extension if not exists pg_net;
create schema station_ai;
revoke all on schema station_ai from public,anon,authenticated;
create table station_ai.cache (
  singleton boolean primary key default true check(singleton),
  ticket uuid, requested timestamptz, claimed boolean default false,
  request_id bigint, summary text, published timestamptz, has_sensor boolean
);
revoke all on station_ai.cache from public,anon,authenticated;
insert into station_ai.cache(singleton) values(true);

create function station_ai.enqueue() returns void language plpgsql set search_path='' as $$
declare token uuid:=gen_random_uuid();
begin
  update station_ai.cache set requested=now(),ticket=token,claimed=false
  where singleton and (requested is null or requested<=now()-interval '29 minutes');
  if found then
    update station_ai.cache set request_id=net.http_post(
      url:='https://dashboard.example.invalid/api/analyze',
      body:=jsonb_build_object('ticket',token),timeout_milliseconds:=60000)
    where singleton;
  end if;
end $$;
revoke all on function station_ai.enqueue() from public,anon,authenticated;

create function public.claim_station_brief(p_ticket uuid) returns boolean language plpgsql security definer set search_path='' as $$
begin
  update station_ai.cache set claimed=true where singleton and ticket=p_ticket and not claimed and requested>now()-interval '2 minutes';
  return found;
end $$;
create function public.save_station_brief(p_ticket uuid,p_summary text,p_sensor boolean) returns boolean language plpgsql security definer set search_path='' as $$
begin
  update station_ai.cache set ticket=null,summary=p_summary,published=now(),has_sensor=p_sensor
  where singleton and ticket=p_ticket and claimed and requested>now()-interval '3 minutes' and length(trim(p_summary)) between 1 and 3000;
  return found;
end $$;
create function public.dashboard_brief() returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object('text',summary,'published',published,'sensor',has_sensor) from station_ai.cache where singleton
$$;
revoke all on function public.claim_station_brief(uuid), public.save_station_brief(uuid,text,boolean),public.dashboard_brief() from public,anon,authenticated;
grant execute on function public.claim_station_brief(uuid),public.save_station_brief(uuid,text,boolean),public.dashboard_brief() to anon;
notify pgrst,'reload schema';
