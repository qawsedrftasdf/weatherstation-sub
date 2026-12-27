const {test}=require('node:test');
const assert=require('node:assert/strict');
const {stationState,stamp,hourly}=require('../dashboard/climate.js');
const {observations,makeOutlook,modelInput,latestTrend,continuation}=require('../dashboard/briefing.js');

const now=Date.parse('2026-12-27T03:24:00+09:00');
const at=(mins,ms=0)=>new Date(now+mins*60000+ms).toISOString();
const placement={mode:'outdoor',since:at(-60),usable_from:at(-40)};
const reading={received_at:at(-1),temperature_c:-8.25,humidity_pct:51.24};

test('hourly estimates align KST and actual minute, ignore missing data, and use paired model changes',()=>{
  const points=(a,b,c)=>[a,b,c].map((tempC,i)=>({hour:stamp(now+3600000*i),tempC}));
  const forecast={rows:[{model:'gfs_seamless',hours:points(0,2,4)}]};
  const local=points(2,6,9);
  local[1].wet=true;
  const met=points(null,-25,-35);
  met[1].rain=0;
  const sensor={received_at:at(0),temperature_c:1};
  const h=hourly(forecast,{local,met},sensor,now);
  assert.equal(h.length,12);
  assert.equal(h[0].hour,'2026-12-27T04');
  assert.equal(h[0].tempC,2);
  assert.equal(h[0].sensorC,2.8);
  assert.equal(h[1].sensorC,5.3);
  assert.equal(h[0].wet,1);
  assert.equal(h[0].rainCount,2);
  assert.equal(h[1].rainCount,0);
  assert.equal(h[2].tempC,null);
  assert.equal(hourly(forecast,{local},{...sensor,received_at:at(-4)},now)[0].sensorC,null);
  assert.equal(hourly(forecast,{},sensor,now)[0].sensorC,null);
  assert.equal(hourly(null,{},null,Date.parse('2026-12-31T23:40+09:00'))[0].hour,'2027-01-01T00');
});
const obs={state:'ready',hour:stamp(now),tempC:-8.2,humidityPct:44,windMS:3.8,previous1hMM:0};

test('freshness alone cannot turn an indoor sample into an outdoor one',()=>{
  const lastIndoor={...reading,temperature_c:22.05,received_at:at(-2)};
  const justMoved={mode:'outdoor',since:at(0,-1000),usable_from:at(20,-1000)};
  assert.equal(stationState(justMoved,lastIndoor,now),'settling');
  assert.equal(stationState(null,lastIndoor,now),'unknown');
  assert.equal(stationState({mode:'indoor'},reading,now),'indoor');
  assert.equal(stationState({...placement,usable_from:at(-1,1)},reading,now),'settling');
  assert.equal(stationState({...placement,usable_from:at(-1)},reading,now),'outdoor');
  assert.equal(stationState(placement,{received_at:at(-3)},now),'outdoor');
  assert.equal(stationState(placement,{received_at:at(-3,-1)},now),'stale');
  assert.equal(stationState(placement,{received_at:at(1)},now),'stale');
  assert.equal(stationState(placement,null,now),'stale');
  const {intro,sensor}=observations(justMoved,lastIndoor,obs,now);
  assert.equal(sensor,null);
  assert.match(intro,/적응 중/);
  assert.doesNotMatch(intro,/22\.05/);
});

test('03:24 observation is written once, while real outlook and preparation stay',()=>{
  const {intro,sensor}=observations(placement,reading,obs,now);
  const old='지금 날씨는 기온이 **-8.2°C**, 바람이 **3.8m/s**로 아주 춥습니다. 앞으로 12시간 동안 기온은 **-11.1°C**까지 떨어질 것 같아요. 장갑을 챙기세요.';
  const brief=intro+' '+continuation(old);
  for(const value of ['-8.2°C','3.8m/s','44%','-8.25°C','-11.1°C','장갑'])assert.equal(brief.split(value).length,2);
  assert.equal(sensor.temperature_c,-8.25);
  assert.equal(continuation('예보에 따르면 내일 기온도 -8.2°C예요.'),'예보에 따르면 내일 기온도 -8.2°C예요.');
  assert.equal(continuation('한파경보가 내려졌어요. 장갑을 챙겨요.'),'장갑을 챙겨요.');
  assert.equal(continuation('지금 기온은 -8°C예요.'),'');
  assert.equal(continuation('새벽은 **영하 11.5도**, 낮에는 영상 2도예요.'),'새벽은 **-11.5°C**, 낮에는 2°C예요.');
});

test('old official report and missing sensor values are never described as current',()=>{
  const current=observations(placement,{...reading,humidity_pct:null},{...obs,hour:stamp(now-7200000)},now);
  assert.equal(current.sensor,null);
  assert.equal(current.kma,null);
  assert.doesNotMatch(current.intro,/°C/);
  assert.ok(observations(placement,reading,{...obs,hour:stamp(now-3600000)},now).kma);
});

test('trend starts at the latest settled period, not at a previous outing',()=>{
  const rows=[-65,-44,-40,-2].map((m,i)=>({bucket_start:at(m),temperature_c:[24,11,-7.5,-8][i],humidity_pct:null}));
  const trend=latestTrend(rows,placement,now);
  assert.equal(trend.temperatureChangeC,-0.5);
  assert.equal(trend.humidityChangePoints,null);
  assert.equal(latestTrend(rows.slice(0,3),placement,now),null);
  const input=modelInput({hour:stamp(now),rows:[{model:'ecmwf_ifs025',tempC:-8.9}]},{history:[]},null,trend);
  assert.ok(!JSON.stringify(input).includes('22.05'));
  assert.ok(!('ESP32' in input)&&!('KMA' in input));
});

test('missing hours and partial precipitation are not turned into 0 mm',()=>{
  const t=Date.parse('2026-12-27T22:24:00+09:00');
  const time=Array.from({length:13},(_,i)=>stamp(t+i*3600000)+':00');
  const h={time,temperature_2m:Array(13).fill(-8),precipitation:[99,0.1,0.2,0,null,1,2,0,0,0,0,0,-1]};
  const outlook=makeOutlook(h,t);
  assert.equal(outlook[0].time,'2026-12-28T01:00');
  assert.deepEqual(outlook.map(o=>o.precipMMsincePrev),[0.3,null,0,null]);
  assert.equal(makeOutlook({...h,time:time.slice(1)},t),null);
  assert.equal(makeOutlook({...h,time:time.slice(0,12)},t),null);
});
