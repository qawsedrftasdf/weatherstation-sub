-- Weather station: devices + raw readings.
-- Raw sensor values are stored uncalibrated; interpretation happens in analysis.

create table public.devices (
  device_id    text primary key check (device_id ~ '^[A-Za-z0-9-]{1,32}$'),
  token_sha256 text not null unique check (token_sha256 ~ '^[0-9a-f]{64}$'),
  active       boolean not null default true,
  created_at   timestamptz not null default now()
);
comment on table public.devices is 'Device tokens (SHA-256 hash only). Server-side access only.';

create table public.weather_readings (
  id            bigint generated always as identity primary key,
  received_at   timestamptz not null default now(),
  device_id     text not null references public.devices (device_id),
  fw            text,
  uptime_s      bigint check (uptime_s >= 0),
  rssi_dbm      smallint,
  temperature_c real,
  humidity_pct  real,
  pressure_hpa  real,
  lux           real,
  uv_raw        smallint check (uv_raw between 0 and 4095),
  uv_mv         smallint check (uv_mv >= 0),
  rain_raw      smallint check (rain_raw between 0 and 4095)
);
comment on table public.weather_readings is 'One row per upload from the ESP32. received_at = server receive time.';

create index weather_readings_device_time
  on public.weather_readings (device_id, received_at desc);

-- No public access: RLS on with no policies, and table grants removed.
-- Writes go through the ingest Edge Function using the secret key.
alter table public.devices enable row level security;
alter table public.weather_readings enable row level security;
revoke all on public.devices from anon, authenticated;
revoke all on public.weather_readings from anon, authenticated;
