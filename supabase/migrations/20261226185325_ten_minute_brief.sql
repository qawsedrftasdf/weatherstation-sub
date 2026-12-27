-- Update the existing job in place. Its historical name is not its schedule.
-- Do not enqueue a duplicate brief as part of deployment.
do $$
declare
  job_id bigint;
begin
  select jobid into strict job_id from cron.job
  where jobname = 'station-brief-30m' and command = 'select station_ai.enqueue()'
    and username = current_user and active;
  perform cron.alter_job(job_id, schedule => '4,14,24,34,44,54 * * * *');
end $$;

create or replace function station_ai.enqueue() returns void
language plpgsql set search_path = '' as $$
declare token uuid := gen_random_uuid();
begin
  -- Serialize overlapping calls and allow for small cron delays.
  update station_ai.cache set requested = now(), ticket = token, claimed = false
  where singleton and (requested is null or requested <= now() - interval '9 minutes');
  if found then
    update station_ai.cache set request_id = net.http_post(
      url := 'https://dashboard.example.invalid/api/analyze',
      body := jsonb_build_object('ticket',token), timeout_milliseconds := 60000)
    where singleton;
  end if;
end $$;
revoke all on function station_ai.enqueue() from public, anon, authenticated;
