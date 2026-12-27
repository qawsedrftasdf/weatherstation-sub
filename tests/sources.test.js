const {test}=require('node:test');
const assert=require('node:assert/strict');
const {localForecast,met}=require('../dashboard/api/sources.js');

test('KMA uses the last published KST forecast across midnight, never replaces missing data with zero',async t=>{
  const old=process.env.KMA_SERVICE_KEY;
  t.after(()=>{if(old===undefined)delete process.env.KMA_SERVICE_KEY;else process.env.KMA_SERVICE_KEY=old});
  process.env.KMA_SERVICE_KEY='test-only';
  let now=Date.parse('2027-01-01T02:14:59+09:00');
  t.mock.method(Date,'now',()=>now);
  const times=[];
  const items=[['0300','TMP','-4'],['0300','PTY','3'],['0300','POP','40'],
    ['0300','PCP','강수없음'],['0300','REH','-999'],['0400','TMP','0'],
    ['0400','PCP','강수없음'],['0400','POP',''],['0500','TMP',null]]
    .map(([fcstTime,category,fcstValue])=>({fcstDate:'20270101',fcstTime,category,fcstValue}));
  t.mock.method(globalThis,'fetch',async url=>{
    const p=new URL(url).searchParams;
    times.push([p.get('base_date'),p.get('base_time')]);
    return Response.json({response:{header:{resultCode:'00'},body:{items:{item:items}}}});
  });
  assert.deepEqual(await localForecast(),[
    {hour:'2027-01-01T03',tempC:-4,pty:3,pop:40,wet:true},
    {hour:'2027-01-01T04',tempC:0,wet:false}
  ]);
  now+=1000;
  await localForecast();
  assert.deepEqual(times,[['20261231','2300'],['20270101','0200']]);
});

test('Norwegian precipitation is assigned to the end of each hour, never across gaps',async t=>{
  const timeseries=[14,15,17].map((h,i)=>({
    time:'2026-12-31T'+h+':00:00Z',data:{instant:{details:{air_temperature:2-i}},
      next_1_hours:{details:{precipitation_amount:0.2+i}}}
  }));
  t.mock.method(globalThis,'fetch',async()=>Response.json({properties:{timeseries}},
    {headers:{expires:'Thu, 01 Jan 1970 00:00:01 GMT'}}));
  const {rows}=await met();
  assert.deepEqual(rows.map(r=>[r.hour,r.rain]),[
    ['2026-12-31T23',null],['2027-01-01T00',0.2],['2027-01-01T02',null]
  ]);
});
