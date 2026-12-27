const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readingState,references,grade,current:currentUV,referenceRows,sensorGate,sensorGrade}=require('../dashboard/uv.js');
const {stamp,solarHeating}=require('../dashboard/climate.js');
const {observations,latestTrend}=require('../dashboard/briefing.js');
const weather=require('../dashboard/api/weather.js');

const now=Date.parse('2026-12-27T12:50:35+09:00');
const age=minutes=>new Date(now-minutes*60000).toISOString();
const current={received_at:age(0),fw:'0.3.1',temperature_c:19.21,humidity_pct:14.52,lux:34655,uv_raw:23,uv_mv:161};
const obs={state:'ready',hour:stamp(now),tempC:-3.4,humidityPct:42};
const place={mode:'outdoor',usable_from:age(600)};
const measure=(fields,mode='outdoor')=>readingState({...current,...fields},'demo-01',mode);

test('UV reports only a range flag and never subtracts the grounded input reading',()=>{
  const row=Object.freeze({...current});
  assert.equal(readingState(row,'demo-01','outdoor'),'ok');
  assert.equal(row.uv_mv,161);
  assert.equal(row.uv_raw,23);
  assert.equal(measure({uv_raw:0,uv_mv:142}),'floor');
  assert.equal(measure({uv_raw:0,uv_mv:150}),'floor');
  assert.equal(measure({uv_raw:1,uv_mv:149}),'floor');
  assert.equal(measure({uv_raw:11,uv_mv:150}),'ok');
  assert.equal(measure({uv_raw:4095,uv_mv:3134}),'high');
  assert.equal(measure({uv_raw:4094,uv_mv:3100}),'high');
  for(const bad of [{uv_mv:null},{uv_raw:null},{uv_raw:4096},{uv_mv:-1}])assert.equal(measure(bad),'missing');
});

test('lamp and ground checks stay experimental and range hints apply only to this outdoor setup',()=>{
  assert.equal(measure({received_at:'2026-12-26T23:31:25+09:00',uv_raw:4095,uv_mv:3134,fw:'0.3.0'}),'test');
  assert.equal(measure({received_at:'2026-12-26T14:39:00Z',uv_raw:0,uv_mv:142},'indoor'),'test');
  assert.equal(measure({fw:'0.4.0'}),'unmatched');
  assert.equal(measure({},'stale'),'stale');
  for(const mode of ['indoor','settling','unknown'])assert.equal(measure({},mode),'inactive');
  assert.equal(readingState(current,'other','outdoor'),'unmatched');
});

test('regional UV references are time-aligned; yesterday at 23:00 is never a noon observation',()=>{
  const kma={real_data_json:[{code:'4111000',filetime:'2026122623',value0:'0.0'}],
    data_json:[{code:'4113000',filetime:'2026122712',value0:'8'},
      {code:'4111000',filetime:'2026122712',value0:'1',value1:'0'}]};
  const model={utc_offset_seconds:32400,hourly:{time:['2026-12-27T12:00','2026-12-27T13:00'],uv_index:[2.5,2.65]}};
  assert.deepEqual(references(kma,model,now),{
    hour:stamp(now),analysis:null,forecast:{start:12,end:15,value:1},model:2.5
  });
  const at15=Date.parse('2026-12-27T15:10+09:00');
  assert.equal(references(kma,model,at15).forecast.value,0);
  assert.equal(references(kma,model,at15).model,null);
  kma.real_data_json[0].filetime='2026122712';
  assert.equal(references(kma,model,now).analysis,0);
  for(const bad of [null,undefined,'',false,'101','=','-1','NaN']){
    kma.real_data_json[0].value0=bad;
    assert.equal(references(kma,null,now).analysis,null);
  }
  assert.equal(references(kma,model,now+86400000).forecast,null);
  assert.equal(references(kma,model,now+86400000).model,null);
});

test('UV outage leaves references missing instead of fabricating a zero',async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw Error('offline')});
  const res={setHeader(){},json(d){this.data=d}};
  await weather({method:'GET',query:{kind:'uv'}},res);
  assert.deepEqual(res.data,{hour:stamp(),analysis:null,forecast:null,model:null});
});

test('need strong light and a positive gap; corroborate against available references',()=>{
  assert.equal(solarHeating(current,obs),true);
  assert.equal(solarHeating({...current,lux:19999},obs),false);
  assert.equal(solarHeating({...current,temperature_c:-20},obs),false);
  assert.equal(solarHeating({...current,temperature_c:3},obs),false);
  assert.equal(solarHeating({...current,temperature_c:8,lux:20000},{...obs,tempC:0}),true);
  assert.equal(solarHeating(current,{...obs,hour:stamp(now-7200000)}),false);
  assert.equal(solarHeating(current,null),false);
  const forecast={hour:stamp(now),rows:['gfs_seamless','icon_seamless'].map(model=>({model,tempC:-2}))};
  assert.equal(solarHeating(current,null,forecast),true);
  assert.equal(solarHeating(current,{...obs,tempC:18},forecast),false);
  assert.equal(solarHeating(current,null,{...forecast,rows:forecast.rows.slice(1)}),false);
  assert.equal(solarHeating(current,null,{...forecast,hour:stamp(now-7200000)}),false);
  const result=observations(place,current,obs,now,forecast);
  assert.equal(result.sensor,null);
  assert.equal(result.heated,true);
  assert.doesNotMatch(result.intro,/19\.21|14\.52/);
  assert.match(result.intro,/가열 의심/);
  assert.equal(current.temperature_c,19.21);
});

test('temperature trends exclude sun-heated buckets even after recovery; pressure is preserved',()=>{
  const row=(m,temp,light,pressure)=>({bucket_start:age(m),temperature_c:temp,humidity_pct:50-temp,lux:light,pressure_hpa:pressure});
  const rows=[row(100,18,32000,1018),row(19,-3,2000,1019),row(2,-2,15000,1020)];
  const forecast={rows:['gfs_seamless','icon_seamless'].map(model=>({model,recent:[{hour:stamp(now-100*60000),tempC:-4}]}))};
  const healthy=latestTrend(rows,place,now,{forecast,kma:obs});
  assert.equal(healthy.temperatureChangeC,1);
  assert.equal(healthy.humidityChangePoints,-1);
  assert.equal(healthy.pressureChangeHpa,2);
  const heated=latestTrend(rows,place,now,{heated:true,kma:obs,forecast});
  assert.equal(heated.temperatureChangeC,null);
  assert.equal(heated.humidityChangePoints,null);
  assert.equal(heated.pressureChangeHpa,2);
});

test('KMA grade uses the official 5 levels without rounding up',()=>{
  const cases=[[0,'낮음'],[2.65,'낮음'],[2.99,'낮음'],[3,'보통'],[5.99,'보통'],[6,'높음'],[7.9,'높음'],[8,'매우높음'],[10.99,'매우높음'],[11,'위험'],[15,'위험']];
  for(const [v,g] of cases)assert.equal(grade(v),g,String(v));
  for(const bad of [null,undefined,NaN,-1,'3'])assert.equal(grade(bad),null);
  assert.deepEqual(currentUV({analysis:4,forecast:{start:12,end:15,value:1}}),{value:4,grade:'보통',source:'기상청 위성 분석',kind:'analysis'});
  assert.deepEqual(currentUV({analysis:null,forecast:{start:12,end:15,value:1}}),{value:1,grade:'낮음',source:'기상청 12~15시 최고 예보',kind:'forecast'});
  assert.equal(currentUV({analysis:null,forecast:null}),null);
  assert.equal(currentUV(null),null);
});

test('stored rows come only from Suwon and keep KMA publication stamps',()=>{
  const kma={real_data_json:[{code:'4113000',filetime:'2026122712',value0:'7'},{code:'4111000',filetime:'2026122712',value0:'1.5'}],
    data_json:[{code:'4111000',filetime:'2026122709',value0:'0',value1:'1',value2:'',value3:'x'}]};
  assert.deepEqual(referenceRows(kma),[
    {kind:'analysis',issued:'2026122712',slot:0,value:1.5},
    {kind:'forecast',issued:'2026122709',slot:0,value:0},
    {kind:'forecast',issued:'2026122709',slot:1,value:1}]);
  assert.deepEqual(referenceRows({real_data_json:[{code:'4111000',filetime:'bad',value0:'1'}]}),[]);
  assert.deepEqual(referenceRows(null),[]);
});

test('the station grade stays hidden until later days confirm earlier-day boundaries',()=>{
  const row=(day,hour,kma,mv,status='ok')=>({hour_start:`2027-05-${day}T${String(hour).padStart(2,'0')}:00:00+09:00`,kma_index:kma,uv_mv_median:mv,status});
  const base=[];
  for(const day of ['01','02'])for(let i=0;i<3;i++){base.push(row(day,9+i,1,160+i*5),row(day,12+i,4,300+i*10))}
  const check=[];
  for(let i=0;i<3;i++)check.push(row('03',9+i,1,165),row('03',12+i,4,310));
  const pass=sensorGate([...base,...check]);
  assert.equal(pass.ready,true,pass.reason);
  assert.deepEqual(pass.bounds,{3:235});
  assert.equal(sensorGrade(pass,{uv_raw:30,uv_mv:320}),'보통');
  assert.equal(sensorGrade(pass,{uv_raw:20,uv_mv:170}),'낮음');
  assert.equal(sensorGrade(pass,{uv_raw:0,uv_mv:142}),null);
  assert.equal(sensorGrade({ready:false},{uv_raw:30,uv_mv:320}),null);

  assert.equal(sensorGate(base).ready,false);
  assert.match(sensorGate([]).reason,/적어요/);
  const notOk=[...base,...check].map(r=>({...r,status:'range'}));
  assert.equal(sensorGate(notOk).ready,false);
  const overlap=[...base,row('02',15,4,150),...check];
  assert.match(sensorGate(overlap).reason,/겹쳐서/);
  const unseen=[...base,...check.slice(0,5),row('03',13,7,700)];
  assert.match(sensorGate(unseen).reason,/없던 높음/);
  const withHigh=[...base,row('01',13,7,600),row('02',13,7,620)];
  const under=sensorGate([...withHigh,...check,row('03',13,7,400)]);
  assert.equal(under.ready,false);
  assert.match(under.reason,/낮게 본/);
  const poor=[...base,row('03',9,1,165),row('03',10,4,200),row('03',11,4,210),row('03',12,4,310),row('03',13,1,160),row('03',14,1,162)];
  assert.match(sensorGate(poor).reason,/80% 필요/);
});
