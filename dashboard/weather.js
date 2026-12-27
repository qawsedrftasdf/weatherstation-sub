(()=>{
  const el=id=>document.getElementById('wx-'+id);
  const txt=(id,text)=>{const n=el(id);if(n)n.textContent=text};
  const fmt=(v,u='°C')=>Number.isFinite(v)?v+u:'—';
  const labels={ecmwf_ifs025:'유럽 IFS',gfs_seamless:'미국 GFS',icon_seamless:'독일 ICON'};
  let sensor,forecast,archive,kmaData=null,yrRow=undefined,busy=false,hourlySources;
  let lastHour=Climate.stamp(),sourcesPending=false;
  let warning=null,summary='AI 연결 상태 확인 중…';
  // Remove only the deterministic preface duplicated by the current card.
  // Stored summaries and the previous-briefing list always keep the original.
  function outlookOnly(text){
    const body=text.replace(/^\[(실내 테스트 중|센서 적응 중|센서 위치 확인 필요|최신 센서값 없음|온습도 측정값 없음|햇빛 가열 의심 · 온습도 제외)\]\s*/u,'')
      .replace(/^기상청 \d{2}시 수원 관측값은 \*\*-?[\d.]+°C\*\*[^。!?]*?예요\.\s*/u,'')
      .replace(/^내 센서는 -?[\d.]+°C, 습도 [\d.]+%예요\.\s*/u,'');
    return body.trim()||text;
  }
  // Keep current warnings separate from archived AI text. Never repeat a
  // withdrawn or stale alert when the next AI run or a network request fails.
  function renderBrief(){
    const box=el('response');
    const age=Date.now()-Date.parse(warning?.checkedAt);
    const active=warning?.state==='ready'&&age>=-60000&&age<15*60000&&warning.alerts?.length;
    const alert=el('alert');
    alert.hidden=!active;
    if(active){
      const at=new Date(warning.checkedAt).toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',hour12:false});
      txt('alert-text',warning.alerts.join(' · '));
      alert.title='기상청 수원 특보 · '+at+' 확인';
      alert.setAttribute('aria-label','기상청 수원 '+warning.alerts.join(' · ')+', '+at+' 확인, 기상청으로 이동');
    }
    box.textContent=summary;
  }
  function table(id,rows){
    el(id).replaceChildren(...rows.map(values=>{
      const tr=document.createElement('tr');
      values.forEach(v=>tr.insertCell().textContent=v);
      return tr;
    }));
  }
  function barCell(label,value){
    const d=document.createElement('div');
    d.className='wx-bar-cell';
    const s=document.createElement('span');
    s.textContent=label;
    const b=document.createElement('b');
    b.textContent=value;
    d.append(s,b);
    return d;
  }
  function makeBar({name,badge,cls,row,rainLabel,rainValue,emptyText}){
    const bar=document.createElement('div');
    bar.className='wx-bar'+(cls?' '+cls:'');
    bar.setAttribute('role','listitem');
    const title=document.createElement('div');
    title.className='wx-bar-name';
    const symbol=ForecastView.condition(ForecastView.sky(row),row?.hour||Climate.stamp());
    if(symbol.icon!=='unknown'){
      const icon=WSIcons.make(symbol.icon);
      const condition=document.createElement('span');
      condition.className='visually-hidden';
      condition.textContent=symbol.label;
      title.title=symbol.label;
      title.append(icon,condition);
    }
    title.append(document.createTextNode(name));
    if(badge){
      const tag=document.createElement('span');
      tag.className='wx-bar-badge';
      tag.textContent=badge;
      title.append(tag);
    }
    bar.append(title);
    if(!row){
      const msg=document.createElement('div');
      msg.className='wx-bar-empty';
      msg.textContent=emptyText||'불러오지 못했어요';
      bar.append(msg);
      return bar;
    }
    bar.append(
      barCell('기온',fmt(row.tempC)),
      barCell('습도',fmt(row.humidityPct,'%')),
      barCell('바람',fmt(row.windMS,' m/s')),
      barCell(rainLabel,fmt(rainValue,' mm'))
    );
    return bar;
  }
  function renderBars(){
    const host=el('bars');
    if(!host)return;
    const kmaOk=kmaData?.state==='ready';
    const kmaMsg=!kmaData?'불러오는 중…':kmaData.state==='unconfigured'?'인증키 등록 대기 중':'실황을 불러오지 못했어요';
    const fcRows=forecast?.rows||[];
    const byModel=Object.fromEntries(fcRows.map(r=>[r.model,r]));
    const bars=[
      makeBar({name:'기상청',badge:kmaOk&&kmaData.hour?kmaData.hour.slice(11)+'시 관측':'관측',cls:'is-kma',row:kmaOk?kmaData:null,rainLabel:'1시간 강수',rainValue:kmaData?.previous1hMM,emptyText:kmaMsg}),
      ...['ecmwf_ifs025','gfs_seamless','icon_seamless'].map(m=>
        makeBar({name:labels[m],row:byModel[m]||null,rainLabel:'6시간 강수',rainValue:byModel[m]?.next6hMM,emptyText:forecast?'해당 시각 없음':'불러오는 중…'})
      ),
      makeBar({name:'노르웨이 Yr',cls:'is-yr',row:yrRow,rainLabel:'6시간 강수',rainValue:yrRow?.next6hMM,emptyText:yrRow===undefined?'불러오는 중…':'해당 시각 없음'})
    ];
    host.replaceChildren(...bars);
  }
  function compare(){
    const t=sensor?.temperature_c;
    if(!forecast || !Number.isFinite(t) || forecast.hour!==Climate.stamp()){
      txt('diff','같은 시간대의 최신 센서값과 예보가 있을 때 기온 차이를 표시해요.');
      return;
    }
    const temps=forecast.rows.map(r=>r.tempC);
    const diff=+(t-temps.reduce((a,b)=>a+b,0)/temps.length).toFixed(1);
    txt('diff','ESP32 기온 − 예보 '+temps.length+'종 평균  '+(diff>0?'+':'')+diff+'°C · 설치 환경에 따라 달라져요.');
  }
  function renderHourly(){
    const now=Date.now();
    const heated=Climate.solarHeating(sensor,kmaData,forecast);
    // Do not flash a sun-heated reading while the first comparison is loading.
    const pending=sensor?.lux>=Climate.strongLightLux&&!forecast&&kmaData?.state!=='ready'&&(busy||sourcesPending);
    const checked=heated||pending?{...sensor,temperature_c:null,humidity_pct:null}:sensor;
    el('heat-note').hidden=el('heat-record').hidden=!heated;
    const series=Climate.hourly(forecast,hourlySources,checked,now);
    const names=['기상청',...Object.values(labels),'노르웨이 Yr'];
    const label=h=>(h.slice(0,10)===Climate.stamp(now).slice(0,10)?'오늘 ':'내일 ')+h.slice(11)+'시';
    const hasData=series.some(h=>h.values.length);
    ForecastView.current(checked,kmaData,now);
    ForecastView.hourly(series,now);
    table('hourly',hasData?series.map(h=>[label(h.hour),fmt(h.sensorC),fmt(h.tempC),
      h.rainCount?h.wet+' / '+h.rainCount+'곳':'—',h.values.length?h.low+' ~ '+h.high+'°C':'—',
      fmt(h.humidity,'%'),fmt(h.wind,' m/s'),fmt(h.values.find(v=>v.name==='기상청')?.pop,'%')]):[]);
    table('by-source',hasData?series.map(h=>[label(h.hour),...names.map(name=>fmt(h.values.find(v=>v.name===name)?.tempC))]):[]);
  }
  window.weatherUpdate=r=>{
    const hour=Climate.stamp();
    if(hour!==lastHour){
      lastHour=hour;
      refresh();sources();
    }
    if(r!==sensor){sensor=r;renderHourly()}
    compare();
  };
  async function read(kind){
    try{
      const r=await fetch('/api/weather?kind='+kind,{signal:AbortSignal.timeout(19000)});
      const data=await r.json();
      if(r.ok && (kind==='forecast'?data.hour===Climate.stamp():data.period===Climate.stamp().slice(0,7)))return data;
    }catch{}
    return Climate.load(kind);
  }
  async function refresh(){
    if(busy)return;
    busy=true;
    renderBars();
    await Promise.allSettled([
      read('forecast').then(f=>{
        forecast=f;
        txt('time',f.hour.slice(11)+'시 예보 기준');
        renderBars();renderHourly();
      }).catch(()=>{forecast=null;renderBars();renderHourly();txt('time','예보를 받지 못했어요. 잠시 후 다시 시도해요.')}),
      archive?.period===Climate.stamp().slice(0,7)?null:read('history').then(a=>{
        archive=a;
        txt('month',Number(a.period.slice(5))+'월의 과거 날씨');
        table('history',a.history.map(h=>[h.start+'–'+h.end,fmt(h.meanLowC),fmt(h.meanHighC),h.precipSamples?'10일 중 '+Math.round(h.daysAtLeast1mm/h.precipSamples*10)+'일':'—']));
        txt('note','비·눈 온 날은 하루 1mm 이상 온 날이에요. 기온은 그 달의 하루 최저·최고를 평균 낸 값이에요.');
      }).catch(()=>{archive=null;table('history',[]);txt('note','과거 자료를 받지 못했어요. 잠시 후 다시 시도해요.')})
    ]);
    busy=false;compare();renderHourly();
  }
  refresh();setInterval(refresh,600000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&forecast?.hour!==Climate.stamp())refresh()});
  const map=document.getElementById('wind-map');
  map.addEventListener('toggle',()=>{
    const box=document.getElementById('wind-frame');
    if(!map.open)return box.replaceChildren();
    const frame=document.createElement('iframe');
    frame.title='Windy.com 수원 바람 지도';
    frame.src='https://embed.windy.com/embed.html?type=map&location=coordinates&metricRain=mm&metricTemp=°C&metricWind=m%2Fs&zoom=9&overlay=wind&product=ecmwf&level=surface&lat=37.26&lon=127.03&detailLat=37.26&detailLon=127.03&marker=true';
    frame.allowFullscreen=true;
    box.replaceChildren(frame);
  });
  async function sources(){
    if(sourcesPending)return;
    sourcesPending=true;
    try{
      const r=await fetch('/api/sources',{signal:AbortSignal.timeout(14000)});
      if(!r.ok)throw Error();
      const {met,kma,local,warning:currentWarning}=await r.json();
      hourlySources={met,local};
      warning=currentWarning;
      yrRow=met.find(d=>d.hour===Climate.stamp())||null;
      kmaData=kma||{state:'error'};
    }catch{
      warning=null;
      hourlySources=null;
      yrRow=null;
      kmaData={state:'error'};
    }
    sourcesPending=false;
    renderBars();renderBrief();renderHourly();
  }
  sources();setInterval(sources,300000);
  async function brief(){
    try{
      const r=await fetch(window.WS_CONFIG.supabaseUrl+'/rest/v1/rpc/dashboard_brief',{
        headers:{apikey:window.WS_CONFIG.publishableKey},cache:'no-store',signal:AbortSignal.timeout(9000)});
      if(!r.ok)throw Error();
      const data=await r.json();
      if(!data?.text){summary='첫 분석을 기다리고 있어요.';return}
      const at=new Date(data.published);
      const old=(Date.parse(r.headers.get('date'))||Date.now())-at.getTime()>15*60000;
      const label=at.toLocaleString('ko-KR',{timeZone:'Asia/Seoul',...(old?{month:'numeric',day:'numeric'}:{}),hour:'2-digit',minute:'2-digit',hour12:false});
      txt('stamp',(old?'갱신 지연 · ':'')+label+' · 10분마다 갱신');
      summary=outlookOnly(data.text);
    }catch{txt('stamp','갱신 지연');summary='저장된 분석을 불러오지 못했어요. 1분 후 다시 시도해요.'}
    finally{renderBrief()}
  }
  brief();setInterval(brief,60000);
  window.refreshWeather=()=>{refresh();sources();brief()};
  async function past(){
    const list=document.getElementById('wx-past-list');
    try{
      const r=await fetch(window.WS_CONFIG.supabaseUrl+'/rest/v1/rpc/dashboard_brief_history',{
        headers:{apikey:window.WS_CONFIG.publishableKey},cache:'no-store',signal:AbortSignal.timeout(9000)});
      if(!r.ok)throw Error();
      const rows=await r.json();
      list.replaceChildren(...rows.map(d=>{
        const item=document.createElement('p'),time=document.createElement('small');
        time.textContent=new Date(d.published).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})+' KST · '+(d.sensor?'센서 포함':'센서 제외');
        item.append(time,document.createElement('br'),d.text);
        return item;
      }));
      if(!rows.length)list.textContent='아직 저장된 브리핑이 없어요.';
    }catch{list.textContent='기록을 불러오지 못했어요.'}
  }
  const box=document.getElementById('wx-past');
  box.addEventListener('toggle',()=>{if(box.open)past()});
})();
