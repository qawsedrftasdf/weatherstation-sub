const {korea,localForecast,met}=require('./sources.js');
const {warnings}=require('../warnings.js');
const {stamp,load,hourly}=require('../climate.js');
const {kmaUV}=require('./weather.js');
const {referenceRows}=require('../uv.js');
const headers={apikey:'YOUR_PUBLISHABLE_KEY','Content-Type':'application/json'};
const {SYSTEM_PROMPT,observations,latestTrend,makeOutlook,modelInput,continuation}=require('../briefing.js');
const DEFAULT_GEMINI_MODELS=['gemini-3.5-flash-lite','gemma-4-31b-it'];
const ALERT_MODELS=new Set(['gemini-helium','gemini-4-hydrogen']);
const EXCLUDED_MODELS=new Set(['gemini-3.6-flash']);
const NVIDIA_MODEL='nvidia/nemotron-3.5-super-vl-120b-a12b';

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function isRpdLimit(body,retryAfter){
  const t=String(body||'').toLowerCase();
  if(['perday','per_day','per day','daily','rpd','generatecontentrequestsperday'].some(k=>t.includes(k)))return true;
  if(['perminute','per_minute','per minute','rpm','tpm','tokens per minute'].some(k=>t.includes(k)))return false;
  return Number(retryAfter)>=3600;
}
function getGeminiModels(){
  // Routine briefs only. An experimental model must never inherit this schedule.
  return DEFAULT_GEMINI_MODELS.filter(m=>!EXCLUDED_MODELS.has(m));
}
async function callGemini(apiKey,userJson,deadlineMs,selected){
  const models=getGeminiModels();
  if(ALERT_MODELS.has(selected))models.unshift(selected);
  const attempts=[];
  for(const model of models){
    const heavy=ALERT_MODELS.has(model);
    for(let retry=0;retry<2;retry++){
      const remaining=deadlineMs-Date.now();
      if(heavy&&remaining<9500)break;
      if(remaining<3000)return {ok:false,attempts};
      const timeoutMs=heavy?Math.min(13000,remaining-6000):Math.min(10000,remaining-500);
      try{
        const r=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model)+':generateContent',{
          method:'POST',
          signal:AbortSignal.timeout(timeoutMs),
          headers:{'Content-Type':'application/json','x-goog-api-key':apiKey},
          body:JSON.stringify({
            system_instruction:{parts:[{text:SYSTEM_PROMPT}]},
            contents:[{role:'user',parts:[{text:userJson}]}],
            generationConfig:{temperature:0.15,maxOutputTokens:heavy?2048:600}
          })
        });
        if(r.ok){
          const data=await r.json();
          const candidate=data.candidates?.[0];
          const parts=candidate?.content?.parts||[];
          const text=candidate?.finishReason==='STOP'?continuation(parts.filter(p=>!p?.thought).map(p=>p?.text||'').join('')):'';
          if(text)return {ok:true,provider:'gemini',model,text,attempts:[...attempts,{provider:'gemini',model,status:r.status}]};
          attempts.push({provider:'gemini',model,status:r.status,error:'empty'});
          break;
        }
        const errBody=await r.text().catch(()=>'');
        const rpd=r.status===429&&isRpdLimit(errBody,r.headers.get('retry-after'));
        attempts.push({provider:'gemini',model,status:r.status,error:r.status===429?(rpd?'rpd':'rpm'):'http'});
        if(!heavy&&r.status===429&&!rpd&&retry===0&&deadlineMs-Date.now()>5000){
          await sleep(1200);
          continue;
        }
        break;
      }catch{
        attempts.push({provider:'gemini',model,error:'timeout_or_network'});
        break;
      }
    }
  }
  return {ok:false,attempts};
}
async function callNvidia(apiKey,userJson,timeoutMs){
  const r=await fetch('https://integrate.api.nvidia.com/v1/chat/completions',{method:'POST',signal:AbortSignal.timeout(timeoutMs),
    headers:{Authorization:'Bearer '+apiKey,'Content-Type':'application/json'},
    body:JSON.stringify({model:NVIDIA_MODEL,temperature:0.15,chat_template_kwargs:{enable_thinking:false},max_tokens:1600,messages:[
      {role:'system',content:SYSTEM_PROMPT},
      {role:'user',content:userJson}]})});
  if(!r.ok)return {ok:false,status:r.status,model:NVIDIA_MODEL};
  const choice=(await r.json()).choices?.[0];
  const text=choice?.finish_reason==='stop'&&continuation(choice.message?.content);
  if(!text)return {ok:false,status:r.status,model:NVIDIA_MODEL,error:'empty'};
  return {ok:true,provider:'nvidia',model:NVIDIA_MODEL,text:text.trim()};
}
async function rpc(name,params){
  const r=await fetch('https://project.example.invalid/rest/v1/rpc/'+name,{
    method:'POST',headers,body:JSON.stringify(params),signal:AbortSignal.timeout(5000)});
  if(!r.ok)throw Error('rpc');
  return r.json();
}
// Store this hour's KMA UV values with the brief that is already running.
// It never blocks or fails the brief: any error just means nothing is stored.
async function saveUV(receipt){
  const rows=referenceRows(await kmaUV());
  return rows.length?rpc('save_uv_reference',{p_ticket:receipt,p_rows:rows}):0;
}
async function history(){
  try{
    const r=await fetch('https://dashboard.example.invalid/api/weather?kind=history',{signal:AbortSignal.timeout(6500)});
    const data=await r.json();
    if(r.ok&&data.period===stamp().slice(0,7))return data;
  }catch{}
  return load('history');
}
module.exports=async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  const {GEMINI_API_KEY,NVIDIA_API_KEY}=process.env;
  if(req.method==='GET')return res.json({ready:Boolean(GEMINI_API_KEY||NVIDIA_API_KEY),primary:GEMINI_API_KEY?'gemini':'nvidia',geminiReady:Boolean(GEMINI_API_KEY),nvidiaReady:Boolean(NVIDIA_API_KEY)});
  const ticket=req.body?.ticket;
  if(req.method!=='POST'||typeof ticket!=='string'||!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(ticket))return res.status(403).end();
  if(!GEMINI_API_KEY&&!NVIDIA_API_KEY)return res.status(503).end();
  const deadline=Date.now()+51000;
  let stage='claim';
  try{
    const receipt=await rpc('start_station_brief',{p_ticket:ticket});
    if(!receipt)return res.status(403).end();
    const uvSaving=saveUV(receipt).catch(()=>null);
    stage='weather';
    const [placement,latest,forecast,archive,obs,outlook,warning,local,yr]=await Promise.all([
      rpc('dashboard_placement',{}).catch(()=>null),
      rpc('dashboard_latest',{p_device_id:'demo-01'}).catch(()=>[]),
      load('forecast'),history().catch(()=>null),korea().catch(()=>null),
      fetch('https://api.open-meteo.com/v1/forecast?latitude=37.26&longitude=127.03&hourly=temperature_2m,precipitation&forecast_hours=13&timezone=Asia%2FSeoul',{signal:AbortSignal.timeout(6000)})
        .then(r=>r.ok?r.json():null).then(data=>makeOutlook(data?.hourly)).catch(()=>null),
      warnings().catch(()=>null),localForecast().catch(()=>[]),met().catch(()=>null)
    ]);
    const now=stamp();
    if(forecast?.hour!==now||!Array.isArray(forecast.rows))return res.status(409).end();
    const checkedAt=Date.now();
    const {sensor,kma,intro,heated}=observations(placement,latest?.[0],obs,checkedAt,forecast);
    const trend=sensor||heated?latestTrend(await rpc('dashboard_outdoor_series',{p_hours:6}).catch(()=>[]),
      placement,checkedAt,{heated,kma,forecast}):null;
    const climate=archive?.period===now.slice(0,7)&&Array.isArray(archive.history)?archive:{history:[]};
    const input=modelInput(forecast,climate,outlook,trend);
    if(!input.forecasts.length)return res.status(422).end();
    input.hourly=hourly(forecast,{local,met:yr?.rows},sensor?latest[0]:null)
      .filter(h=>h.values.length).map(({values,...h})=>({...h,kmaPop:values.find(v=>v.name==='기상청')?.pop??null}));
    input.alerts=warning?.state==='ready'?warning.alerts:null;
    // Unknown status must never be treated as a cancellation or consume a quota.
    const selected=GEMINI_API_KEY&&input.alerts
      ?await rpc('choose_alert_model',{p_ticket:receipt,p_alerts:input.alerts}).catch(()=>null):null;
    const userJson=JSON.stringify(input);
    // Leave time for a fallback and saving the result within Vercel's 55 s limit.
    const geminiDeadline=Math.min(Date.now()+24000,deadline-(NVIDIA_API_KEY?13000:0));
    let result=null;
    let attempts=[];
    let fallbackUsed=false;
    if(GEMINI_API_KEY){
      stage='gemini';
      const g=await callGemini(GEMINI_API_KEY.trim(),userJson,geminiDeadline,selected);
      attempts=g.attempts||[];
      if(g.ok)result=g;
    }
    if(!result&&NVIDIA_API_KEY&&deadline-Date.now()>2500){
      fallbackUsed=Boolean(GEMINI_API_KEY);
      stage='nvidia';
      const n=await callNvidia(NVIDIA_API_KEY.trim(),userJson,Math.min(22000,deadline-Date.now()));
      attempts.push({provider:'nvidia',model:n.model,status:n.status,error:n.error});
      if(n.ok)result=n;
    }
    if(!result)return res.status(502).json({stage,attempts});
    stage='save';
    const summary=[intro,result.text].filter(Boolean).join(' ');
    fallbackUsed ||= !!result.attempts?.some(a=>a.model!==result.model);
    // The receipt stops working once the brief is saved, so let the UV row go first.
    const uvSaved=await Promise.race([uvSaving,sleep(1500).then(()=>null)]);
    const ok=await rpc('save_station_brief',{p_ticket:receipt,p_summary:summary,p_sensor:!!sensor});
    return res.status(ok?200:409).json({saved:ok,provider:result.provider,model:result.model,fallbackUsed,kmaHour:kma?.hour,uvSaved,attempts});
  }catch{return res.status(503).json({stage})}
};
