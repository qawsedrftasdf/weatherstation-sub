// UV grade on the weather tab (KMA only) and the KMA-vs-station comparison
// on the measurements tab. The station grade appears only after sensorGate passes.
(()=>{
  const cfg=window.WS_CONFIG||{};
  const $=id=>document.getElementById(id);
  let reference=null,refAt=0,refBusy=false;
  let rows=null,rowsAt=0,rowsBusy=false,gate=null,latest=null;

  const previous=window.weatherUpdate;
  window.weatherUpdate=r=>{latest=r;previous?.(r);renderFront()};

  function renderFront(){
    const now=Date.now(),hh=Number(Climate.stamp(now).slice(11));
    const fresh=reference?.hour===Climate.stamp(now)?reference:null;
    const kma=StationUV.current(fresh);
    const own=StationUV.sensorGrade(gate,latest);
    $('wx-uv-grade').textContent=kma?.grade??'—';
    $('wx-uv-source').textContent=kma?kma.source+' '+kma.value+(own?' · 관측소 추정 '+own:'')
      :refBusy&&!refAt?'기상청 자외선 자료를 불러오고 있어요.'
      :hh<6||hh>=18?'밤에는 기상청 자외선 예보가 없어요.'
      :'지금은 기상청 자외선 자료를 받지 못했어요.';
    $('wx-uv').dataset.level=kma?.grade??'';
    // Measurements tab: the grade beside KMA's number (app.js keeps writing the number).
    $('uv-kma-grade').textContent=kma?kma.grade:'';
  }

  const label={ok:'씀',range:'안 씀 · 센서가 잴 수 있는 범위 밖',gap:'안 씀 · 기록이 끊김',
    indoor:'안 씀 · 실내이거나 옮긴 직후',device:'안 씀 · 기기 설정이 다름',no_data:'안 씀 · 관측소 기록 없음'};
  const when=iso=>{
    const s=Climate.stamp(Date.parse(iso));
    return Number(s.slice(5,7))+'/'+Number(s.slice(8,10))+' '+Number(s.slice(11))+'시';
  };
  const num=(v,d=0)=>Number.isFinite(v)?v.toLocaleString('ko-KR',{maximumFractionDigits:d}):'—';
  function renderCompare(){
    const body=$('uv-compare-rows');
    if(!rows){$('uv-gate').textContent=rowsBusy?'비교 기록을 불러오고 있어요.':'비교 기록을 불러오지 못했어요.';return}
    $('uv-gate').textContent=gate.ready
      ?'관측소 추정 등급을 보여 주고 있어요. 앞선 날짜로 잡은 기준이 뒤 날짜에서도 맞았어요.'
      :'관측소 추정 등급은 아직 숨겨 둘게요. '+gate.reason+'.';
    if(!rows.length){
      body.replaceChildren();
      const tr=body.insertRow(),td=tr.insertCell();
      td.colSpan=5;td.textContent='아직 모은 기록이 없어요. 10분마다 브리핑을 만들 때 기상청 값을 함께 저장해요.';
      return;
    }
    body.replaceChildren(...rows.slice(0,12).map(r=>{
      const tr=document.createElement('tr');
      const time=tr.insertCell();
      time.textContent=when(r.hour_start);
      if(r.moved){const s=document.createElement('small');s.textContent=r.moved+' 센서 옮긴 뒤';time.append(document.createElement('br'),s)}
      tr.insertCell().textContent=Number.isFinite(r.kma_index)?r.kma_index+' · '+StationUV.grade(r.kma_index):'—';
      tr.insertCell().textContent=num(r.uv_raw_median,1);
      tr.insertCell().textContent=Number.isFinite(r.uv_mv_median)?num(r.uv_mv_median,1)+' mV':'—';
      tr.insertCell().textContent=label[r.status]||'안 씀';
      tr.dataset.status=r.status;
      return tr;
    }));
  }

  async function loadReference(){
    if(refBusy||Date.now()-refAt<(reference?300000:60000))return;
    refBusy=true;renderFront();
    try{
      const r=await fetch('/api/weather?kind=uv',{signal:AbortSignal.timeout(9000)});
      reference=r.ok?await r.json():null;
    }catch{reference=null}
    refAt=Date.now();refBusy=false;renderFront();
  }
  async function loadComparison(){
    if(rowsBusy||!cfg.supabaseUrl||Date.now()-rowsAt<(rows?600000:60000))return;
    rowsBusy=true;
    try{
      const r=await fetch(cfg.supabaseUrl+'/rest/v1/rpc/dashboard_uv_comparison?p_days=14',
        {headers:{apikey:cfg.publishableKey,Accept:'application/json'},cache:'no-store',signal:AbortSignal.timeout(9000)});
      const data=r.ok?await r.json():null;
      if(Array.isArray(data)){rows=data;gate=StationUV.sensorGate(data)}
    }catch{}
    rowsAt=Date.now();rowsBusy=false;renderCompare();renderFront();
  }
  function tick(){loadReference();loadComparison()}

  // The grade opens the comparison without reloading the page.
  $('wx-uv').addEventListener('click',event=>{
    const tab=$('measurements-tab');
    if(!tab||event.ctrlKey||event.metaKey||event.shiftKey)return;
    event.preventDefault();
    if(tab.getAttribute('aria-selected')!=='true')tab.click();
    requestAnimationFrame(()=>{const box=$('uv-compare');box.scrollIntoView({block:'start'});box.focus({preventScroll:true})});
  });
  if(location.hash==='#uv-compare')requestAnimationFrame(()=>$('uv-compare').scrollIntoView({block:'start'}));
  renderFront();renderCompare();tick();
  setInterval(tick,60000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)tick()});
})();
