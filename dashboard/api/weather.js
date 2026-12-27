const climate=require('../climate.js');
const {references}=require('../uv.js');
async function get(url){
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(5500),
    headers:{'User-Agent':'SuwonWeatherStation/1.0 https://dashboard.example.invalid/'}});
  return response.ok?response.json():null;
}
// KMA life index A07_2 (UV): current satellite analysis and 3-hour maximum forecasts.
const kmaUV=()=>get('https://www.weather.go.kr/w/resources/jsp/life/jisumap.jsp?jisucode=A07_2');
async function uvReference(){
  const [kma,model]=await Promise.all([
    kmaUV().catch(()=>null),
    get('https://api.open-meteo.com/v1/forecast?latitude=37.26&longitude=127.03&hourly=uv_index&timezone=Asia%2FSeoul&forecast_days=1').catch(()=>null)
  ]);
  return references(kma,model);
}
module.exports=async(req,res)=>{
  const kind=req.query.kind;
  if(req.method!=='GET'||!['history','forecast','uv'].includes(kind))return res.status(400).end();
  try{
    const data=kind==='uv'?await uvReference():await climate.load(kind);
    const remaining=Math.max(1,3600-Math.floor(Date.now()/1000)%3600);
    const ttl=kind==='history'?86400:Math.min(kind==='uv'?300:600,remaining);
    res.setHeader('Cache-Control','public, max-age='+Math.min(60,ttl)+', s-maxage='+ttl);
    res.json(data);
  }catch{res.status(503).json({unavailable:true})}
};
module.exports.kmaUV=kmaUV;
