// DEMO-01, GUVA-S12SD, GPIO34. Grounding the input also gave 142 mV.
// This code only flags the limits of the readout. Never subtract its floor.
// See README.md for measurement limits.
const StationUV=(()=>{
  const {stamp}=typeof module==='undefined'?Climate:require('./climate.js');
  function readingState(row,device,mode){
    const at=Date.parse(row?.received_at);
    if(!Number.isFinite(at))return 'missing';
    // Both the grounded-input and lamp tests were indoors that evening.
    if(device==='demo-01'&&stamp(at)==='2026-12-26T23')return 'test';
    if(mode!=='outdoor')return mode==='stale'?'stale':'inactive';
    if(device!=='demo-01'||row.fw!=='0.3.1')return 'unmatched';
    const raw=row.uv_raw,mv=row.uv_mv;
    if(!Number.isInteger(raw)||raw<0||raw>4095||!Number.isInteger(mv)||mv<0)return 'missing';
    if(raw===4095||mv>=3100)return 'high';
    if(raw===0||mv<150)return 'floor';
    return 'ok';
  }
  const key=ms=>stamp(ms).replace(/\D/g,'');
  function index(x){
    if(typeof x==='string'&&!/^\d{1,2}(\.\d+)?$/.test(x))return null;
    if(!['string','number'].includes(typeof x))return null;
    const n=Number(x);
    return Number.isFinite(n)&&n>=0&&n<99?n:null;
  }
  function references(kma,model,now=Date.now()){
    const hour=stamp(now),hh=Number(hour.slice(11)),block=Math.floor(hh/3)*3;
    const result={hour,analysis:null,forecast:null,model:null};
    const suwon=rows=>Array.isArray(rows)?rows.find(row=>row?.code==='4111000'):null;
    // The current map uses real_data_json. A stale night-time 0 must never
    // be attached to sunlight measured on the next day.
    const current=suwon(kma?.real_data_json);
    if(current?.filetime===key(now))result.analysis=index(current.value0);
    const day=suwon(kma?.data_json);
    // KMA's A07_2 forecast is a 3 h maximum, not an instantaneous reading.
    // Only accept the current publication or the preceding cycle.
    if(day&&block>=6&&block<18){
      for(const i of [0,1]){
        const issue=now-(hh-block+3*i)*3600000;
        if(day.filetime!==key(issue))continue;
        const value=index(day['value'+i]);
        if(value!==null)result.forecast={start:block,end:block+3,value};
      }
    }
    const h=model?.hourly;
    if(model?.utc_offset_seconds===32400&&Array.isArray(h?.time)){
      const i=h.time.indexOf(hour+':00');
      if(i>=0)result.model=index(h.uv_index?.[i]);
    }
    return result;
  }
  // KMA official 5 levels. Compare the published value as is: 2.65 is still 낮음.
  const LEVELS=[[11,'위험'],[8,'매우높음'],[6,'높음'],[3,'보통'],[0,'낮음']];
  function grade(v){
    if(typeof v!=='number'||!Number.isFinite(v)||v<0)return null;
    return LEVELS.find(([min])=>v>=min)[1];
  }
  // What the weather tab shows: the current satellite analysis, otherwise the
  // 3-hour maximum forecast for this block. Nothing else is substituted.
  function current(ref){
    if(Number.isFinite(ref?.analysis))return {value:ref.analysis,grade:grade(ref.analysis),source:'기상청 위성 분석',kind:'analysis'};
    const f=ref?.forecast;
    if(f&&Number.isFinite(f.value))return {value:f.value,grade:grade(f.value),source:'기상청 '+f.start+'~'+f.end+'시 최고 예보',kind:'forecast'};
    return null;
  }
  // Rows the brief stores. Times are taken from KMA's own publication stamp.
  function referenceRows(kma){
    const rows=[];
    const suwon=list=>Array.isArray(list)?list.find(row=>row?.code==='4111000'):null;
    const ok=t=>typeof t==='string'&&/^20\d{8}$/.test(t);
    const now=suwon(kma?.real_data_json);
    if(ok(now?.filetime)){
      const value=index(now.value0);
      if(value!==null)rows.push({kind:'analysis',issued:now.filetime,slot:0,value});
    }
    const day=suwon(kma?.data_json);
    if(ok(day?.filetime))for(let slot=0;slot<=8;slot++){
      const value=index(day['value'+slot]);
      if(value!==null)rows.push({kind:'forecast',issued:day.filetime,slot,value});
    }
    return rows;
  }
  // When may the station show its own grade? Temporary rule for this station:
  // set voltage boundaries from earlier days only, then check them on later days.
  // Every KMA grade seen later must match at least 80% of the time, and a
  // '높음' or higher hour may never be called lower. Otherwise keep it hidden.
  const BOUNDS=[3,6,8,11];
  function sensorGate(rows){
    const usable=(Array.isArray(rows)?rows:[]).filter(r=>r?.status==='ok'&&Number.isFinite(r.kma_index)&&Number.isFinite(r.uv_mv_median))
      .map(r=>({day:stamp(Date.parse(r.hour_start)).slice(0,10),kma:r.kma_index,mv:r.uv_mv_median}));
    const days=[...new Set(usable.map(r=>r.day))].sort();
    const result={ready:false,usable:usable.length,days:days.length,bounds:null,reason:''};
    if(days.length<3||usable.length<18){
      result.reason='비교할 수 있는 기록이 아직 적어요 ('+days.length+'일, '+usable.length+'시간)';
      return result;
    }
    const cut=days[Math.ceil(days.length*2/3)-1];
    const base=usable.filter(r=>r.day<=cut),check=usable.filter(r=>r.day>cut);
    if(base.length<12||check.length<6){result.reason='기준을 잡을 기록과 확인할 기록이 아직 모자라요';return result}
    const bounds={};
    for(const b of BOUNDS){
      const below=base.filter(r=>r.kma<b).map(r=>r.mv),above=base.filter(r=>r.kma>=b).map(r=>r.mv);
      if(!below.length||!above.length)continue;
      const hi=Math.max(...below),lo=Math.min(...above);
      if(hi>=lo){result.reason='기상청 등급이 달라도 센서 전압이 겹쳐서 구분이 안 돼요';return result}
      bounds[b]=(hi+lo)/2;
    }
    if(!Object.keys(bounds).length){result.reason='아직 기상청 등급이 한 가지만 나왔어요';return result}
    const level=(v,known)=>{let g=0;for(const b of BOUNDS)if(known[b]!==undefined&&v>=known[b])g=b;return g};
    const groups={};
    for(const r of check){
      const actual=level(r.kma,Object.fromEntries(BOUNDS.map(b=>[b,b])));
      if(actual&&bounds[actual]===undefined){result.reason='기준을 잡을 때 없던 '+grade(r.kma)+' 등급이 나왔어요';return result}
      const guess=level(r.mv,bounds);
      if(actual>=6&&guess<actual){result.reason='\'높음\' 이상을 낮게 본 적이 있어 보류해요';return result}
      (groups[actual]??={n:0,hit:0}).n++;
      if(guess===actual)groups[actual].hit++;
    }
    for(const [b,g] of Object.entries(groups)){
      if(g.hit/g.n<0.8){result.reason=grade(Number(b))+' 등급이 맞은 비율이 '+Math.round(g.hit/g.n*100)+'%예요 (80% 필요)';return result}
    }
    result.ready=true;result.bounds=bounds;result.reason='검증 통과';
    return result;
  }
  function sensorGrade(gate,row){
    if(!gate?.ready||!Number.isInteger(row?.uv_mv)||row.uv_raw===0||row.uv_raw===4095||row.uv_mv<150||row.uv_mv>=3100)return null;
    let g=0;
    for(const b of BOUNDS)if(gate.bounds[b]!==undefined&&row.uv_mv>=gate.bounds[b])g=b;
    return grade(g);
  }
  return {readingState,references,grade,current,referenceRows,sensorGate,sensorGrade};
})();
if(typeof module!=='undefined')module.exports=StationUV;
