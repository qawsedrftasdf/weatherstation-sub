const {stamp}=require('../climate.js');
const {warnings}=require('../warnings.js');
let cache, pending;
async function met(){
  if(cache && cache.until>Date.now())return cache;
  if(pending)return pending;
  pending=(async()=>{
    const headers={'User-Agent':'SuwonWeatherStation/1.0 https://dashboard.example.invalid/'};
    if(cache?.modified)headers['If-Modified-Since']=cache.modified;
    const r=await fetch('https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=37.26&lon=127.03',{headers,signal:AbortSignal.timeout(9000)});
    const until=Date.parse(r.headers.get('expires'))||Date.now()+1800000;
    if(r.status===304&&cache)return cache={...cache,until};
    if(!r.ok)throw Error();
    const series=(await r.json()).properties.timeseries;
    const rows=series.slice(0,24).map(({time,data},i)=>{
      const d=data.instant.details;
      // Yr describes the following hour. Align to the END of that hour.
      const rain=i&&Date.parse(time)-Date.parse(series[i-1].time)===3600000
        ?series[i-1].data.next_1_hours?.details.precipitation_amount:null;
      return {hour:stamp(Date.parse(time)),tempC:d.air_temperature,humidityPct:d.relative_humidity,windMS:d.wind_speed,rain:rain??null,next6hMM:data.next_6_hours?.details.precipitation_amount??null,symbol:data.next_1_hours?.summary?.symbol_code??null};
    }).filter(x=>Number.isFinite(x.tempC));
    if(!rows.length)throw Error();
    return cache={rows,until,modified:r.headers.get('last-modified')};
  })();
  try{return await pending}finally{pending=null}
}
// 하늘 상태(SKY)는 실황에 없어 초단기예보의 같은 정시 값을 쓴다. 실패하면 null.
async function sky(base,hour){
  try{
    const before=stamp(Date.parse(hour+':00:00+09:00')-3600000),p=new URLSearchParams(base);
    p.set('numOfRows','100');
    p.set('base_date',before.slice(0,10).replaceAll('-',''));
    p.set('base_time',before.slice(11)+'30');
    const r=await fetch('https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getUltraSrtFcst?'+p,{signal:AbortSignal.timeout(4000),redirect:'error'});
    const item=(await r.json()).response.body.items.item.find(i=>i.category==='SKY'&&i.fcstTime===hour.slice(11)+'00');
    return item?Number(item.fcstValue):null;
  }catch{return null}
}
async function korea(){
  const key=process.env.KMA_SERVICE_KEY?.trim();
  if(!key)return {state:'unconfigured'};
  // KMA 5 km grid for 37.26 N, 127.03 E. Korean local time, including midnight rollover.
  const now=Date.now();
  for(const delay of [0,3600000]){
    const hour=stamp(now-delay);
    const p=new URLSearchParams({serviceKey:decodeURIComponent(key),pageNo:'1',numOfRows:'50',dataType:'JSON',base_date:hour.slice(0,10).replaceAll('-',''),base_time:hour.slice(11)+'00',nx:'60',ny:'121'});
    const r=await fetch('https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getUltraSrtNcst?'+p,{signal:AbortSignal.timeout(5000),redirect:'error'});
    if(!r.ok)throw Error();
    const result=(await r.json()).response;
    if(result.header.resultCode==='03')continue;
    const obs={};
    for(const item of result.body.items.item){
      const value=Number(item.obsrValue);
      if(item.obsrValue!=null&&String(item.obsrValue).trim()&&Number.isFinite(value)&&value>-90)obs[item.category]=value;
    }
    if(Number.isFinite(obs.T1H))return {state:'ready',hour,tempC:obs.T1H,humidityPct:obs.REH,windMS:obs.WSD,previous1hMM:obs.RN1,pty:obs.PTY,sky:await sky(p,hour)};
  }
  throw Error();
}
async function localForecast(){
  const key=process.env.KMA_SERVICE_KEY?.trim();
  if(!key)return [];
  // KST 02, 05, ..., 23. Leave time for publication. Midnight uses yesterday's 23.
  const ready=Date.now()-15*60000;
  const base=stamp(ready-((Number(stamp(ready).slice(11))+1)%3)*3600000);
  const params=new URLSearchParams({serviceKey:decodeURIComponent(key),pageNo:'1',numOfRows:'300',
    dataType:'JSON',base_date:base.slice(0,10).replaceAll('-',''),base_time:base.slice(11)+'00',nx:'60',ny:'121'});
  const r=await fetch('https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getVilageFcst?'+params,
    {signal:AbortSignal.timeout(6500),redirect:'error'});
  if(!r.ok)return [];
  const rows=new Map();
  for(const item of (await r.json()).response?.body?.items?.item??[]){
    const day=String(item.fcstDate),hour=day.slice(0,4)+'-'+day.slice(4,6)+'-'+day.slice(6)+'T'+String(item.fcstTime).padStart(4,'0').slice(0,2);
    const row=rows.get(hour)||{hour};
    const field={TMP:'tempC',WSD:'windMS',REH:'humidityPct',POP:'pop',SKY:'sky',PTY:'pty'}[item.category];
    const v=Number(item.fcstValue);
    if(field&&item.fcstValue!=null&&String(item.fcstValue).trim()&&Number.isFinite(v)&&v>-90)row[field]=v;
    if(item.category==='PCP'){
      if(item.fcstValue==='강수없음')row.wet=false;
      else if(/^\d/.test(item.fcstValue))row.wet=parseFloat(item.fcstValue)>0;
    }
    rows.set(hour,row);
  }
  return [...rows.values()].filter(x=>Number.isFinite(x.tempC)).map(x=>({...x,wet:x.pty>0?true:x.wet}));
}

module.exports=async(req,res)=>{
  if(req.method!=='GET'||Object.keys(req.query||{}).length)return res.status(400).end();
  const [yr,kma,warning,local]=await Promise.all([met().catch(()=>null),korea().catch(()=>({state:'error'})),warnings(),localForecast().catch(()=>[])]);
  const ttl=yr&&kma.state==='unconfigured'?Math.max(60,Math.ceil((yr.until-Date.now())/1000)):300;
  res.setHeader('Cache-Control','public, max-age=60, s-maxage='+ttl);
  res.json({met:yr?.rows??[],kma,warning,local});
};
module.exports.korea=korea;
module.exports.localForecast=localForecast;
module.exports.met=met;
