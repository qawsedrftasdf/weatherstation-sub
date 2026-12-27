// Current observations are rendered from the actual readings exactly once.
// The model only writes the outlook, comparison and advice.
const {stamp,stationState,solarHeating}=require('./climate.js');

const SYSTEM_PROMPT=[
  '수원 날씨 브리핑의 뒷부분만 쉬운 한국어 해요체로 2~3문장 써요.',
  '현재 날씨와 센서 수치는 이미 화면에 있어요. 인사, 기상청 실황, 현재 기온·습도·바람, 센서 숫자는 반복하지 마세요.',
  '첫 문장은 앞으로의 예보로 시작해요. hourly의 12시간 기온 중간값(tempC)과 비·눈을 우선 설명해요. sensorC는 실외 기온에 예보 변화량을 더한 참고치예요.',
  'wet은 직전 한 시간 동안 비나 눈을 예보한 기관 수, rainCount는 자료가 있는 기관 수예요. 확률은 기상청 강수확률(kmaPop, %)만 사용해요.',
  'hourly가 비었으면 outlook이나 6시간 예보를 써요. 빠진 값(null)은 모르므로 0이나 비가 안 온다고 쓰지 마세요.',
  'alerts는 수원에 발효 중인 특보예요. 명칭은 화면에 따로 나오므로 본문에는 쓰지 말고 해당 위험에 맞는 구체적인 행동을 우선 알려줘요.',
  'monthlyAverages 값이 있을 때만 예년 같은 달 평균과 비교하고, 필요하면 최근 센서 변화의 방향을 참고해요. 끝에 외출할 때 챙길 것 하나를 알려줘요.',
  '예보 시각은 한국 시간이고 outlook의 비·눈 양은 직전 3시간씩의 합이에요. 관측과 예보를 구분해요.',
  '알려준 값만 써요. 특보·경보, 비 올 확률이나 기상 현상을 지어내지 마세요. 내부 이름이나 전문 용어를 노출하지 마세요.',
  '수치는 숫자와 단위(°C, mm)로 쓰고 중요한 말 1~2개만 **굵게** 써요. 다른 마크다운은 쓰지 마세요.'
].join(' ');

const pick=(obj,keys)=>Object.fromEntries(keys.map(k=>[k,Number.isFinite(obj[k])?obj[k]:null]));

function observations(placement,latest,obs,now=Date.now(),forecast){
  const mode=stationState(placement,latest,now);
  const kma=obs?.state==='ready' && Number.isFinite(obs.tempC)
    && [stamp(now),stamp(now-3600000)].includes(obs.hour) ? obs : null;
  const heated=mode==='outdoor'&&solarHeating(latest,kma,forecast);
  const sensor=mode==='outdoor' && !heated && Number.isFinite(latest?.temperature_c) && Number.isFinite(latest?.humidity_pct)
    ? pick(latest,['temperature_c','humidity_pct']) : null;
  const lines=[];
  if(!sensor){
    const label={indoor:'실내 테스트 중',settling:'센서 적응 중',unknown:'센서 위치 확인 필요',
      stale:'최신 센서값 없음',outdoor:'온습도 측정값 없음'}[mode];
    lines.push('['+(heated?'햇빛 가열 의심 · 온습도 제외':label)+']');
  }
  if(kma){
    const fields=['**'+kma.tempC+'°C**'];
    if(Number.isFinite(kma.humidityPct))fields.push('습도 '+kma.humidityPct+'%');
    if(Number.isFinite(kma.windMS))fields.push('바람 '+kma.windMS+'m/s');
    if(Number.isFinite(kma.previous1hMM))fields.push('지난 1시간 비·눈 '+kma.previous1hMM+'mm');
    lines.push('기상청 '+kma.hour.slice(11)+'시 수원 관측값은 '+fields.join(', ')+'예요.');
  }
  if(sensor)lines.push('내 센서는 '+sensor.temperature_c+'°C, 습도 '+sensor.humidity_pct+'%예요.');
  return {intro:lines.join(' '),sensor,kma,heated};
}

function latestTrend(rows,placement,now=Date.now(),{heated=false,kma,forecast}={}){
  const from=Math.max(Date.parse(placement?.usable_from),now-6*3600000);
  const usable=rows.filter(r=>{
    const t=Date.parse(r.bucket_start);
    return t>=from && t<=now;
  });
  if(usable.length<2)return null;
  const clean=heated?[]:usable.filter(row=>!solarHeating(row,kma,forecast));
  const tendency=key=>{
    const v=(key==='pressure_hpa'?usable:clean).map(x=>x[key]).filter(Number.isFinite);
    return v.length>1 ? +(v.at(-1)-v[0]).toFixed(2) : null;
  };
  return {fromKST:new Date(Date.parse(usable[0].bucket_start)+32400000).toISOString().slice(0,16),
    temperatureChangeC:tendency('temperature_c'),humidityChangePoints:tendency('humidity_pct'),
    pressureChangeHpa:tendency('pressure_hpa')};
}

function makeOutlook(h,now=Date.now()){
  if(!Array.isArray(h?.time))return null;
  const start=h.time.indexOf(stamp(now)+':00');
  if(start<0)return null;
  for(let n=1;n<=12;n++){
    if(h.time[start+n]!==stamp(now+n*3600000)+':00')return null;
  }
  return [3,6,9,12].map(n=>{
    const i=start+n;
    const rain=[i-2,i-1,i].map(j=>h.precipitation?.[j]);
    const t=h.temperature_2m?.[i];
    return {time:h.time[i],tempC:Number.isFinite(t)?t:null,
      precipMMsincePrev:rain.every(x=>Number.isFinite(x)&&x>=0)?+rain.reduce((a,b)=>a+b,0).toFixed(2):null};
  });
}

function modelInput(forecast,archive,outlook,trend){
  const forecasts=forecast.rows.filter(r=>['ecmwf_ifs025','gfs_seamless','icon_seamless'].includes(r.model))
    .slice(0,3).map(r=>({model:r.model,...pick(r,['tempC','humidityPct','next6hMM','windMS'])}));
  const averages=archive.history.slice(0,2).map(h=>pick(h,['start','end','days','meanLowC','meanHighC']));
  return {hourKST:forecast.hour,forecasts,monthlyAverages:averages,outlook,recentOutdoorChange:trend};
}

// Some providers may still prefix the forecast with a summary of "now".
// Keep legitimate forecast values, even when they happen to equal current ones.
function continuation(text){
  if(typeof text!=='string')return '';
  return text.trim().replace(/\s+/g,' ')
    .replace(/(영하|영상)\s*(\d+(?:\.\d+)?)\s*도/g,(_,sign,n)=>(sign==='영하'?'-':'')+n+'°C')
    .split(/(?<=[.!?。])\s+/u).map(sentence=>{
    const plain=sentence.replace(/\*\*/g,'');
    if(/(?:기상청|실황|센서|ESP32|현재|지금|지금은|수원시?의 기온)/i.test(plain)){
      const at=sentence.search(/앞으로|오늘 (?:낮|밤|오후|오전)|내일|예보에 따르면|예년/);
      if(at>0)return sentence.slice(at);
      if(at<0 && /기상청|실황|센서|ESP32|기온|온도|습도|바람|풍속|°C|m\/s/i.test(plain))return '';
    }
    return sentence;
  }).filter(s=>s && !/(주의보|경보|특보)/.test(s)).join(' ').trim();
}

module.exports={SYSTEM_PROMPT,observations,latestTrend,makeOutlook,modelInput,continuation};
