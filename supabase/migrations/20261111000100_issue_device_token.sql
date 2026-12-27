-- Issue (or rotate) a device token from the Supabase SQL Editor:
--   select public.issue_device_token('demo-01');
-- Returns the plain token once; only its SHA-256 hash is stored.
-- Running it again for the same device replaces the old token.
-- Not callable through the public API (execute revoked from anon/authenticated).

create or replace function public.issue_device_token(p_device_id text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_token text := encode(extensions.gen_random_bytes(24), 'hex');
begin
  insert into public.devices (device_id, token_sha256, active)
  values (p_device_id, encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), true)
  on conflict (device_id) do update
    set token_sha256 = excluded.token_sha256,
        active = true;
  return v_token;
end;
$$;

revoke all on function public.issue_device_token(text) from public, anon, authenticated;
