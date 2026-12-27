const {test}=require('node:test');
const assert=require('node:assert/strict');
const handler=require('../dashboard/api/analyze.js');
const {stamp}=require('../dashboard/climate.js');

// Offline from claim to save, including forecast, KMA and both model providers.
async function run(t,{mode='outdoor',allow=true,blocked=false,valid=true,heavy=null,limited=false,heated=false,uv=null}={}){
  const now=Date.parse('2026-12-27T03:24:00+09:00');
  const time=Array.from({length:13},(_,i)=>stamp(now+i*3600000)+':00');
  const hour=stamp(now);
  t.mock.method(Date,'now',()=>now);
  const env=['GEMINI_API_KEY','KMA_SERVICE_KEY','NVIDIA_API_KEY','GEMINI_MODELS'];
  for(const key of env){
    const old=process.env[key];
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old});
    process.env[key]=key==='GEMINI_MODELS'?'unverified-heavy-model':'not-a-real-key';
  }
  const messages=[],requests=[],saved=[],uvSaved=[];
  const response=text=>Response.json(text);
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    const u=new URL(url),name=u.pathname.split('/').at(-1);
    const body=opts?.body&&JSON.parse(opts.body);
    requests.push(name);
    if(name==='start_station_brief')return response(allow?'receipt':null);
    if(name==='choose_alert_model')return response(body.p_ticket==='receipt'&&body.p_alerts[0]==='한파주의보'?heavy:null);
    if(name==='getPwnStatus')return response({response:{header:{resultCode:'00'},body:{items:{item:[
      {tmFc:202612270300,tmEf:202612270310,t6:'o 한파주의보 : 경기(수원)'}]}}}});
    if(name==='save_station_brief'){saved.push(body);return response(true);}
    if(name==='jisumap.jsp'&&uv)return response(uv);
    if(name==='save_uv_reference'){uvSaved.push(body);return response(body.p_rows.length);}
    if(name==='dashboard_placement')return response({mode,usable_from:new Date(now-3600000).toISOString()});
    if(name==='dashboard_latest')return response([{temperature_c:heated?19.21:mode==='outdoor'?-8.25:22.05,
      humidity_pct:heated?14.52:51.24,lux:heated?34655:0,received_at:new Date(now-30000).toISOString()}]);
    if(name==='dashboard_outdoor_series')return response([12,6].map(n=>({temperature_c:-8+n/100,bucket_start:new Date(now-n*60000).toISOString()})));
    if(name==='weather')return response({period:hour.slice(0,7),history:[{start:2016,end:2025,meanLowC:-3.1,meanHighC:6.8}]});
    if(name==='getUltraSrtNcst')return response({response:{header:{resultCode:'00'},body:{items:{item:[{category:'T1H',obsrValue:'-8.2'},{category:'REH',obsrValue:'44'}]}}}});
    if(name==='getUltraSrtFcst')return response({response:{body:{items:{item:[]}}}});
    if(name==='forecast')return response({hourly:{time,temperature_2m_ecmwf_ifs025:time.map(()=>-8.6),temperature_2m_gfs_seamless:time.map(()=>-7.4),temperature_2m:time.map(()=>-11.1),precipitation:time.map(()=>0)}});
    if(name.endsWith(':generateContent')){
      messages.push(JSON.parse(body.contents[0].parts[0].text));
      if(blocked&&messages.length===1)return new Response('RequestsPerDay',{status:429});
      if(limited&&messages.length===1)return new Response('RequestsPerMinute',{status:429});
      return response({candidates:[{finishReason:blocked?'MAX_TOKENS':'STOP',content:{parts:[
        {text:'hidden',thought:true},{text:'지금 기온은 -8.2°C예요. 앞으로 12시간은 추워요. **장갑**을 챙겨요.'}
      ]}}]});
    }
    if(name==='completions')return response({choices:[{finish_reason:valid?'stop':'length',message:{content:'예보에 따르면 내일 추워요.'}}]});
    throw Error('unexpected fixture request');
  });
  const res={code:200,setHeader(){},status(code){this.code=code;return this},end(){},json(data){this.data=data}};
  await handler({method:'POST',body:{ticket:'11111111-1111-1111-1111-111111111111'}},res);
  return {res,saved,requests,messages,uvSaved};
}

test('normal schedule uses Flash Lite, supplies outdoor trend, stores with the receipt',async t=>{
  const {res,saved,requests,messages}=await run(t);
  assert.equal(res.code,200);
  assert.equal(res.data.model,'gemini-3.5-flash-lite');
  assert.equal(messages.length,1);
  assert.ok(messages[0].recentOutdoorChange);
  assert.equal(messages[0].outlook.length,4);
  assert.deepEqual(messages[0].alerts,['한파주의보']);
  assert.equal(messages[0].hourly.length,12);
  assert.equal(messages[0].hourly[0].sensorC,-8.3);
  assert.equal(saved.length,1);
  assert.equal(saved[0].p_ticket,'receipt');
  assert.equal(saved[0].p_sensor,true);
  assert.equal(saved[0].p_summary.split('-8.2°C').length,2);
  assert.doesNotMatch(saved[0].p_summary,/hidden|실내/);
  assert.match(saved[0].p_summary,/\*\*장갑\*\*/);
  assert.ok(!requests.includes('dashboard_series'));
});

test('hot sun never anchors the model, the saved briefing or the hourly sensor forecast',async t=>{
  const {res,messages,saved}=await run(t,{heated:true});
  assert.equal(res.code,200);
  assert.equal(saved[0].p_sensor,false);
  assert.match(saved[0].p_summary,/가열 의심/);
  assert.ok(messages[0].hourly.every(h=>h.sensorC===null));
  assert.equal(messages[0].recentOutdoorChange.temperatureChangeC,null);
  assert.doesNotMatch(JSON.stringify([messages,saved]),/19\.21|14\.52/);
});

test('no indoor reading enters the model or the saved briefing',async t=>{
  const {res,messages,saved,requests}=await run(t,{mode:'indoor'});
  assert.equal(res.code,200);
  assert.ok(!requests.includes('dashboard_outdoor_series'));
  assert.equal(saved[0].p_sensor,false);
  assert.equal(messages[0].recentOutdoorChange,null);
  assert.ok(messages[0].hourly.every(h=>h.sensorC===null));
  assert.doesNotMatch(JSON.stringify([messages,saved]),/22\.05/);
});

test('only an authorized alert model is tried and a rate limit goes straight to Flash Lite',async t=>{
  const {res,requests}=await run(t,{heavy:'gemini-helium',limited:true});
  assert.equal(res.data.fallbackUsed,true);
  assert.equal(res.data.model,'gemini-3.5-flash-lite');
  assert.deepEqual(requests.filter(n=>n.endsWith(':generateContent')),['gemini-helium:generateContent','gemini-3.5-flash-lite:generateContent']);
});

test('a changed warning may select Hydrogen for a single bulletin',async t=>{
  const {res,messages}=await run(t,{heavy:'gemini-4-hydrogen'});
  assert.equal(res.data.model,'gemini-4-hydrogen');
  assert.equal(messages.length,1);
});

test('no ticket approval means no model or weather requests',async t=>{
  const {res,saved,requests}=await run(t,{allow:false});
  assert.equal(res.code,403);
  assert.deepEqual(requests,['start_station_brief']);
  assert.deepEqual(saved,[]);
});

test('daily limit is not retried, truncated replies fall back, no heavy experiment',async t=>{
  const {res,saved,requests}=await run(t,{blocked:true});
  assert.equal(res.code,200);
  assert.equal(res.data.provider,'nvidia');
  assert.equal(res.data.attempts[0].error,'rpd');
  assert.deepEqual(requests.filter(n=>n.endsWith(':generateContent')),['gemini-3.5-flash-lite:generateContent','gemma-4-31b-it:generateContent']);
  assert.equal(saved.length,1);
  assert.doesNotMatch(saved[0].p_summary,/hidden|장갑/);
});

test('if every provider fails the old briefing remains stored',async t=>{
  const {res,saved}=await run(t,{blocked:true,valid:false});
  assert.equal(res.code,502);
  assert.deepEqual(saved,[]);
});

test('the running brief stores KMA UV values with its own receipt',async t=>{
  const uv={real_data_json:[{code:'4111000',filetime:'2026122703',value0:'0'}],
    data_json:[{code:'4111000',filetime:'2026122702',value0:'0',value1:'0',value2:'1',value3:'2'},{code:'4113000',filetime:'2026122702',value0:'9'}]};
  const {res,saved,uvSaved}=await run(t,{uv});
  assert.equal(res.code,200);
  assert.equal(saved.length,1);
  assert.equal(uvSaved.length,1);
  assert.equal(uvSaved[0].p_ticket,'receipt');
  assert.deepEqual(uvSaved[0].p_rows[0],{kind:'analysis',issued:'2026122703',slot:0,value:0});
  assert.equal(uvSaved[0].p_rows.filter(r=>r.kind==='forecast').length,4);
  assert.equal(res.data.uvSaved,5);
});

test('without KMA UV data the brief is still saved and nothing else changes',async t=>{
  const {res,saved,uvSaved,requests,messages}=await run(t);
  assert.equal(res.code,200);
  assert.equal(saved.length,1);
  assert.deepEqual(uvSaved,[]);
  assert.equal(res.data.uvSaved,null);
  assert.equal(messages.length,1);
  assert.ok(!requests.includes('save_uv_reference'));
});
