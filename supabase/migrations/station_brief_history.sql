create table station_ai.history (
  published timestamptz primary key,
  summary text not null,
  has_sensor boolean not null
);
alter table station_ai.history enable row level security;
revoke all on station_ai.history from public, anon, authenticated;

create function station_ai.keep_history() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  insert into station_ai.history(published, summary, has_sensor)
  values (new.published, new.summary, coalesce(new.has_sensor, false))
  on conflict (published) do nothing;
  return new;
end $$;
revoke all on function station_ai.keep_history() from public, anon, authenticated;

create trigger keep_history after update on station_ai.cache
for each row when (new.published is distinct from old.published and new.published is not null and new.summary is not null)
execute function station_ai.keep_history();

insert into station_ai.history(published, summary, has_sensor)
select published, summary, coalesce(has_sensor,false) from station_ai.cache
where published is not null and summary is not null;
