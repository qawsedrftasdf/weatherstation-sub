// Run against an isolated in-memory Postgres. No production connections or HTTP calls.
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

const db = new PGlite();
const migration = name => readFile(new URL('../supabase/migrations/' + name + '.sql', import.meta.url), 'utf8');
const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
const first = async sql => (await rows(sql))[0];
const readSeries = hours => rows('select * from public.dashboard_outdoor_series($1)', [hours]);
const total = data => data.reduce((sum, row) => sum + row.n, 0);

before(async () => {
  await db.exec('create role anon; create role authenticated;');
  await db.exec(await migration('20261111000000_init_weather'));
  await db.exec(await migration('20261125000000_dashboard_read_functions'));
  // Only the extension-provided interfaces are mocked. A request is just a local row.
  await db.exec(`
    create schema cron;
    create schema net;
    create table cron.job(jobid bigint, jobname text, username text, schedule text, command text, active boolean);
    insert into cron.job values (1, 'station-brief-30m', current_user, '24,54 * * * *', 'select station_ai.enqueue()', true);
    create function cron.alter_job(job_id bigint, schedule text) returns void language sql as $$
      update cron.job set schedule = $2 where jobid = $1
    $$;
    create table net.sent (id bigint generated always as identity, body jsonb);
    create function net.http_post(url text, body jsonb, timeout_milliseconds integer) returns bigint
    language sql as $$ insert into net.sent(body) values ($2) returning id $$;
  `);
  await db.exec((await migration('station_brief_cache')).replace(/^create extension .*;$/gm, ''));
  for (const name of ['station_placement','station_brief_one_time_receipt','station_brief_history',
    'station_brief_history_read','20261226184513_outdoor_readings','20261226185325_ten_minute_brief',
    '20261226190559_alert_brief_policy','20261227050805_uv_reference_log']) {
    await db.exec(await migration(name));
  }
  await db.exec("insert into public.devices(device_id, token_sha256) values ('demo-01', repeat('a',64)), ('other', repeat('b',64))");
});
after(() => db.close());

test('alert transitions use one receipt, rotate, cap both daily budgets, and ignore unknown reports',async()=>{
  await db.exec('begin');
  try {
    let tick=0;
    const choose=async(alerts,reuse=false)=>{
      if(!reuse)await rows("update station_ai.cache set requested=now()-interval '90 seconds'+$1::int*interval '1 second',claimed=true,ticket=gen_random_uuid()",[++tick]);
      const {ticket}=await first('select ticket from station_ai.cache');
      await db.exec('set local role anon');
      const result=await rows('select public.choose_alert_model($1,$2::text[]) as model',[ticket,alerts]);
      await db.exec('reset role');
      return result[0].model;
    };
    assert.equal(await choose(['한파주의보']),null);
    assert.equal(await choose(null),null);
    assert.equal(await choose(['무효']),null);
    assert.equal(await choose(['한파주의보']),null);
    assert.equal(await choose(['한파경보']),'gemini-helium');
    assert.equal(await choose(['대설주의보'],true),null);
    assert.equal(await choose(['한파경보','대설주의보']),'gemini-4-hydrogen');
    assert.equal(await choose(['대설주의보','한파경보']),null);
    assert.equal(await choose(['한파경보']),null);
    assert.equal(await choose([]),null);
    for(let i=0;i<38;i++){
      assert.equal(await choose([i%2?'한파경보':'한파주의보']),i%2?'gemini-4-hydrogen':'gemini-helium');
    }
    assert.equal(await choose(['대설주의보']),null);
    assert.deepEqual(await first('select helium,hydrogen from station_ai.alert_policy'),{helium:20,hydrogen:20});
    await db.exec('update station_ai.alert_policy set quota_day=quota_day-1');
    assert.equal(await choose(['대설경보']),'gemini-helium');
    assert.deepEqual(await first('select helium,hydrogen from station_ai.alert_policy'),{helium:1,hydrogen:0});
    assert.equal((await first("select has_table_privilege('anon','station_ai.alert_policy','SELECT') as ok")).ok,false);
  }finally{await db.exec('rollback')}
});

test('only eligible outdoor samples contribute, including partial buckets, with raw records intact', async () => {
  await db.exec(`begin;
    insert into station_ai.placement(since, mode) values
      (now() - interval '190 min', 'outdoor'), (now() - interval '186 min', 'indoor'),
      (now() - interval '130 min', 'outdoor'), (now() - interval '102 min', 'outdoor'),
      (now() - interval '100 min', 'indoor'), (now() - interval '50 min', 'outdoor'),
      (now() - interval '1 min', 'outdoor'), (now() + interval '1 min', 'indoor');
    insert into public.weather_readings(device_id, received_at, temperature_c, rain_raw)
      select 'demo-01', now() - age, t, raw from (values
        (interval '195 min', 25, 0), (interval '188 min', 22, 0),
        (interval '110 min 0.001 sec', 15, 0), (interval '110 min', -5, 4095),
        (interval '101 min', -6, 4095), (interval '100 min', 16, 0),
        (interval '51 min', 23, 0), (interval '49 min', 17, 0),
        (interval '30 min 0.001 sec', 12, 0), (interval '30 min', -8, 4095),
        (interval '3 min', null, 4095), (interval '5 sec', -9, 4095)
      ) vals(age,t,raw);
    insert into public.weather_readings(device_id, received_at, temperature_c) values ('other', now() - interval '2 min', 99);
    set local role anon;
  `);
  try {
    const mode = await first(`select public.dashboard_placement() ->> 'mode' as mode,
      (public.dashboard_placement() ->> 'usable_from')::timestamptz = now() - interval '30 min' as settled`);
    assert.deepEqual(mode, {mode:'outdoor', settled:true});
    for (const h of [6,24,168,744,99999,null]) {
      const series = await readSeries(h);
      assert.equal(total(series), 5);
      assert.ok(series.every(r => r.rain_raw_min === 4095 && (r.temperature_c == null || r.temperature_c < 0)));
      assert.ok(series.every(r => r.bucket_seconds > 0));
      assert.ok(series.length >= 2);
    }
    assert.equal(total(await readSeries(-100)), 3);
    assert.equal(total(await rows('select * from public.dashboard_series()')), 12);
    assert.equal((await first('select * from public.dashboard_latest()')).temperature_c, -9);
    assert.equal((await first("select has_schema_privilege('anon','station_ai','USAGE') as ok")).ok, false);
    assert.equal((await first("select has_table_privilege('anon','public.weather_readings','SELECT') as ok")).ok, false);
    await db.exec('reset role');
    assert.equal((await first('select count(*)::int n from public.weather_readings')).n, 13);
  } finally { await db.exec('rollback'); }
});

test('unknown, indoor, and short outdoor tests never turn into weather history', async () => {
  await db.exec(`begin;
    insert into public.weather_readings(device_id,received_at,temperature_c) values ('demo-01',now()-interval '2 min',22.05);
    insert into station_ai.placement(mode,since) values ('outdoor',now()-interval '5 sec');
  `);
  try {
    assert.equal((await readSeries(24)).length, 0);
    assert.equal((await first('select * from public.dashboard_latest()')).temperature_c, 22.05);
    await db.exec('truncate station_ai.placement');
    assert.equal((await first('select public.dashboard_placement() p')).p, null);
    assert.equal((await readSeries(6)).length, 0);
  } finally { await db.exec('rollback'); }
});

test('ten-minute cadence keeps one existing job, rate guard, one-time receipts and history', async () => {
  assert.deepEqual(await rows('select jobid::int, schedule from cron.job'), [{jobid:1,schedule:'4,14,24,34,44,54 * * * *'}]);
  assert.equal((await rows('select * from net.sent')).length, 0);
  await db.exec('select station_ai.enqueue(); select station_ai.enqueue();');
  assert.equal((await rows('select * from net.sent')).length, 1);
  const {ticket} = await first('select ticket from station_ai.cache');
  const start = async () => (await rows('select public.start_station_brief($1) as id', [ticket]))[0].id;
  const receipt = await start();
  assert.ok(receipt && receipt !== ticket);
  assert.equal(await start(), null);
  const save = async id => (await rows("select public.save_station_brief($1,'기상 관측',true) as ok", [id]))[0].ok;
  assert.equal(await save(ticket), false);
  assert.equal(await save(receipt), true);
  assert.equal(await save(receipt), false);
  await db.exec("update station_ai.cache set requested = now() - interval '10 minutes'; select station_ai.enqueue();");
  assert.equal((await rows('select * from net.sent')).length, 2);
  assert.equal((await rows('select * from station_ai.history')).length, 1);
  assert.equal((await first("select has_function_privilege('anon', 'station_ai.enqueue()', 'EXECUTE') as ok")).ok, false);
});

test('UV references: only the claimed brief writes, one row per publication, readings untouched', async () => {
  await db.exec(`begin;
    insert into station_ai.placement(since, mode) values
      (date_trunc('hour', now()) - interval '10 hours', 'outdoor'),
      (date_trunc('hour', now()) - interval '6 hours 30 min', 'indoor'),
      (date_trunc('hour', now()) - interval '5 hours 30 min', 'outdoor');
    insert into station_ai.sensor_moves(at, sensors) values (date_trunc('hour', now()) - interval '2 hours 30 min', '테스트');
    insert into public.weather_readings(device_id, fw, received_at, uv_raw, uv_mv, lux)
      select 'demo-01', '0.3.1', date_trunc('hour', now()) - make_interval(hours => h) + make_interval(mins => m),
             case when h = 3 and m = 2 then 0 else 25 end, case when h = 3 and m = 2 then 142 else 165 end, 30000
      from (values (2), (3), (4), (6)) hs(h), generate_series(-4, 4) m
      where not (h = 4 and m >= 1);
    update station_ai.cache set requested = now() - interval '30 seconds', claimed = true, ticket = gen_random_uuid();
  `);
  try {
    const before = (await first('select count(*)::int n from public.weather_readings')).n;
    const {ticket} = await first('select ticket from station_ai.cache');
    const issued = async h => (await first(`select to_char((now() - interval '${h} hours') at time zone 'Asia/Seoul', 'YYYYMMDDHH24') s`)).s;
    const list = [];
    for (const h of [2,3,4,6,7]) list.push({kind:'analysis', issued: await issued(h), slot:0, value: h});
    list.push({kind:'forecast', issued: await issued(3), slot:1, value:1});
    list.push({kind:'analysis', issued:'2025010112', slot:0, value:1});
    list.push({kind:'forecast', issued: await issued(3), slot:9, value:1});
    const save = async (id, data) => {
      await db.exec('set local role anon');
      const r = (await rows('select public.save_uv_reference($1, $2::jsonb) as n', [id, JSON.stringify(data)]))[0].n;
      await db.exec('reset role');
      return r;
    };
    assert.equal(await save(ticket, list), 6);
    assert.equal(await save(ticket, list), 0);
    assert.equal(await save('00000000-0000-0000-0000-000000000000', [{kind:'analysis', issued: await issued(1), slot:0, value:1}]), 0);
    assert.equal(await save(ticket, {kind:'analysis'}), 0);
    const f = await first("select extract(epoch from target_end - target_start)::int as span, target_start = date_trunc('hour', now()) - interval '0 hours' as now_block from station_ai.uv_reference where kind = 'forecast'");
    assert.equal(f.span, 10800);
    assert.equal(f.now_block, true);

    await db.exec('set local role anon');
    const cmp = await rows('select * from public.dashboard_uv_comparison(14)');
    await db.exec('reset role');
    const by = Object.fromEntries(cmp.map(r => [r.kma_index, r]));
    assert.equal(cmp.length, 5);
    assert.equal(by[2].status, 'ok');
    assert.equal(by[2].n, 9);
    assert.equal(by[2].uv_mv_median, 165);
    assert.match(by[2].moved, /테스트/);
    assert.equal(by[3].status, 'range');
    assert.equal(by[4].status, 'gap');
    assert.equal(by[6].status, 'indoor');
    assert.doesNotMatch(by[6].moved ?? '', /테스트/);
    assert.equal(by[7].status, 'no_data');
    assert.equal((await first("select has_table_privilege('anon','station_ai.uv_reference','SELECT') as ok")).ok, false);
    assert.equal((await first('select count(*)::int n from public.weather_readings')).n, before);
  } finally { await db.exec('rollback'); }
});
