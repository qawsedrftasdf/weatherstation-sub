create function public.dashboard_brief_history() returns jsonb
language sql stable security definer set search_path to '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('text',h.summary,'published',h.published,'sensor',h.has_sensor) order by h.published desc), '[]'::jsonb)
  from (select summary, published, has_sensor from station_ai.history order by published desc limit 48) h
$$;
revoke all on function public.dashboard_brief_history() from public;
grant execute on function public.dashboard_brief_history() to anon;
