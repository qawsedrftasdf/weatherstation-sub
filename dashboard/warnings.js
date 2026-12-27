// Public Data Portal, KMA WthrWrnInfoService/getPwnStatus. Only t6 is in force.
// Neither preliminary bulletins (t7) nor model-generated text are official alerts.
const endpoint='https://apis.data.go.kr/1360000/WthrWrnInfoService/getPwnStatus';
const validFor=7*86400000;

function kstTime(value){
  const v=String(value??'').replace(/\D/g,'');
  if(!/^\d{12}(\d{2})?$/.test(v))return NaN;
  const iso=v.slice(0,4)+'-'+v.slice(4,6)+'-'+v.slice(6,8)+'T'+v.slice(8,10)+':'+v.slice(10,12);
  const ms=Date.parse(iso+':00+09:00');
  return Number.isFinite(ms)&&new Date(ms+32400000).toISOString().slice(0,16)===iso?ms:NaN;
}

// Split only top-level commas. Some districts contain a second pair of parentheses.
function areas(text){
  const parts=[];
  let depth=0,word='';
  for(const c of text){
    if(c==='(')depth++;
    if(c===')')depth--;
    if(depth<0)return [];
    if(!depth&&c===','){parts.push(word);word='';}
    else word+=c;
  }
  return depth===0?[...parts,word]:[];
}

function includesSuwon(raw){
  const text=raw.replace(/\s/g,'').replace(/（/g,'(').replace(/）/g,')').replace(/，/g,',');
  return areas(text).some(part=>{
    if(/^(?:경기도|경기)?수원시?$/.test(part))return true;
    const m=part.match(/^(?:경기도|경기)(?:\((.+)\))?$/);
    if(!m)return false;
    if(!m[1]||/^(?:전역|전체|전지역)$/.test(m[1]))return true;
    const except=m[1].endsWith('제외');
    const districts=areas(m[1].replace(/제외$/,''));
    if(!districts.length||districts.some(x=>!x))return false;
    if(except)return !districts.some(x=>x.includes('수원'));
    return districts.some(x=>/^수원시?$/.test(x));
  });
}

function warningsForSuwon(text){
  if(typeof text!=='string'||!text.trim())return null;
  if(/^(?:[o○]\s*)?없음\.?$/.test(text.trim()))return [];
  const names=new Set();
  const lines=text.replace(/<br\s*\/?>/gi,'\n').replace(/\\r?\\n/g,'\n').split(/\r?\n/);
  let recognized=false;
  for(const line of lines){
    const match=line.match(/^\s*[o○ㅇ•-]?\s*(강풍|호우|한파|건조|폭풍해일|풍랑|태풍|대설|황사|폭염|안개|지진해일)\s*(주의보|경보|중대경보)\s*[:：]\s*(.+?)\s*$/);
    if(!match){
      if(line.trim() && /수원|경기도|경기/.test(line))return null;
      continue;
    }
    recognized=true;
    if(includesSuwon(match[3]))names.add(match[1]+match[2]);
  }
  return recognized?[...names].sort():null;
}

function parseStatus(response,now=Date.now()){
  const code=String(response?.header?.resultCode);
  if(code!=='00')return {state:['20','30','31','32'].includes(code)?'denied':'unavailable'};
  const items=response?.body?.items?.item;
  const list=Array.isArray(items)?items:[items];
  const candidates=list.map(x=>({issued:kstTime(x?.tmFc),effective:kstTime(x?.tmEf),text:x?.t6}))
    .filter(x=>x.issued<=now&&x.issued>=now-validFor&&x.effective<=now&&x.effective>=now-validFor)
    .sort((a,b)=>b.effective-a.effective||b.issued-a.issued);
  const item=candidates[0],alerts=warningsForSuwon(item?.text);
  if(!alerts)return {state:'unavailable'};
  return {state:'ready',alerts,effectiveAt:new Date(item.effective).toISOString(),checkedAt:new Date(now).toISOString()};
}

// Public KMA alert page, as displayed at www.weather.go.kr/w/special-report/overall.do.
// Accept only agreement between the bulletin and the table of current warnings.
// A changed page format, future effective time, or mismatch means "unknown".
function parsePublicStatus(html,now=Date.now()){
  const unavailable={state:'unavailable'};
  if(typeof html!=='string'||html.length>400000)return unavailable;
  const table=html.match(/<table\b[^>]*\bid="current-warnings"[^>]*>([\s\S]*?)<\/table>/i);
  if(!table)return unavailable;
  const head=html.slice(0,table.index).replace(/<!--[\s\S]*?-->/g,'');
  const status=head.match(/특보 발효현황\s*<\/h3>([\s\S]*?)특보 내용\s*<\/h3>[\s\S]*?<p class="tit">([\s\S]*?)<\/p>/);
  if(!status)return unavailable;
  const times=Array.from(status[1].matchAll(/(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일\s*\([월화수목금토일]\)\s*(\d{1,2}):(\d{2})/g),
    x=>kstTime(x.slice(1).map(n=>n.padStart(2,'0')).join('')));
  if(times.length!==2||!times.every(t=>t<=now&&t>=now-validFor))return unavailable;
  const alerts=warningsForSuwon(status[2]);
  if(!alerts)return unavailable;
  const detail=new Set();
  const rows=Array.from(table[1].matchAll(/<tr\b[^>]*data-type="[^"]+"[^>]*>([\s\S]*?)<\/tr>/gi));
  if(!rows.length)return unavailable;
  for(const row of rows){
    const cells=Array.from(row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi),m=>m[1].replace(/<[^>]*>/g,'').trim());
    if(cells.length!==6)return unavailable;
    if(!includesSuwon(cells[2]))continue;
    if(!(kstTime(cells[3])<=now&&kstTime(cells[4])<=now))return unavailable;
    detail.add(cells[0]+cells[1]);
  }
  if(alerts.length!==detail.size||!alerts.every(name=>detail.has(name)))return unavailable;
  return {state:'ready',alerts,effectiveAt:new Date(times[1]).toISOString(),checkedAt:new Date(now).toISOString()};
}

async function portalWarnings(){
  const key=process.env.KMA_SERVICE_KEY?.trim();
  if(!key)return {state:'unconfigured'};
  try{
    const params=new URLSearchParams({serviceKey:decodeURIComponent(key),dataType:'JSON',pageNo:'1',numOfRows:'50'});
    const res=await fetch(endpoint+'?'+params,{signal:AbortSignal.timeout(5000),redirect:'error'});
    if(res.status===401||res.status===403)return {state:'denied'};
    if(!res.ok)return {state:'unavailable'};
    const body=await res.text();
    if(/SERVICE_ACCESS_DENIED|SERVICE_KEY_IS_NOT_REGISTERED|UNREGISTERED_IP|ACCESS DENIED/i.test(body))return {state:'denied'};
    return parseStatus(JSON.parse(body)?.response);
  }catch{
    // Errors can contain a full upstream URL. Never log or return them.
    return {state:'unavailable'};
  }
}
async function warnings(){
  const portal=await portalWarnings();
  if(portal.state==='ready')return {...portal,source:'data.go.kr'};
  try{
    const res=await fetch('https://www.weather.go.kr/w/wnuri-fct2021/weather/warning.do',{
      signal:AbortSignal.timeout(5500),redirect:'error',
      headers:{'User-Agent':'SuwonWeatherStation/1.0 https://dashboard.example.invalid/'}
    });
    if(!res.ok)return portal;
    const report=parsePublicStatus(await res.text());
    if(report.state==='ready')return {...report,source:'weather.go.kr',portalState:portal.state};
  }catch{}
  return portal;
}
module.exports={warnings,parseStatus,parsePublicStatus,warningsForSuwon};
