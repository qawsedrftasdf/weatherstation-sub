drop function public.claim_station_brief(uuid);
create function public.start_station_brief(p_ticket uuid) returns uuid language plpgsql security definer set search_path='' as $$
declare receipt uuid;
begin
  update station_ai.cache set claimed=true,ticket=gen_random_uuid() where singleton and ticket=p_ticket and not claimed and requested>now()-interval '2 minutes' returning ticket into receipt;
  return receipt;
end $$;
revoke all on function public.start_station_brief(uuid) from public,anon,authenticated;
grant execute on function public.start_station_brief(uuid) to anon;
notify pgrst,'reload schema';
