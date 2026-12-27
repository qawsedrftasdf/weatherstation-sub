const {test}=require('node:test');
const assert=require('node:assert/strict');
const {warningsForSuwon,parseStatus,warnings}=require('../dashboard/warnings.js');

const now=Date.parse('2026-12-27T03:24:00+09:00');
const item={tmFc:202612270300,tmEf:'202612270310',t6:'o 한파주의보 : 경기도(의왕, 수원, 화성)',t7:'호우경보 : 경기도(수원)'};
const response=items=>({header:{resultCode:'00'},body:{items:{item:items}}});

test('only Suwon in Gyeonggi is matched, not a neighbouring city or bay',()=>{
  assert.deepEqual(warningsForSuwon(item.t6),['한파주의보']);
  assert.deepEqual(warningsForSuwon('o 한파주의보 : 경기도(안산), 경상남도(창원마산), 강원도(태백)'),[]);
  assert.deepEqual(warningsForSuwon('o 풍랑주의보 : 서해중부앞바다(수원만)'),[]);
  assert.deepEqual(warningsForSuwon('o 대설주의보 : 경기도(과천, 안산(도서제외), 안산도서)'),[]);
  assert.deepEqual(warningsForSuwon('o 강풍주의보 : 경기도(안산(도서제외), 수원시), 세종'),['강풍주의보']);
  assert.deepEqual(warningsForSuwon('o 건조주의보 : 경기도(수원, 의왕 제외)'),[]);
  assert.deepEqual(warningsForSuwon('o 건조주의보 : 경기도(의왕 제외)'),['건조주의보']);
  assert.deepEqual(warningsForSuwon('o 강풍경보 : 경기도\r\no 강풍경보 : 경기(수원)<br />o 대설주의보 : 경기(수원)'),['강풍경보','대설주의보']);
});

test('future alerts, preliminary t7, older snapshots and missing data stay out',()=>{
  const future={...item,tmEf:202612270400,t6:'o 호우경보 : 경기(수원)'};
  const revoked={...item,tmFc:'202612270311',tmEf:'202612270320',t6:'없음'};
  assert.deepEqual(parseStatus(response([future,item]),now).alerts,['한파주의보']);
  assert.deepEqual(parseStatus(response([future,item,revoked]),now).alerts,[]);
  assert.equal(parseStatus(response([future]),now).state,'unavailable');
  assert.equal(parseStatus(response([item]),now+8*86400000).state,'unavailable');
  assert.equal(parseStatus(response([{...item,t6:null}]),now).state,'unavailable');
  assert.equal(parseStatus({header:{resultCode:'20'}},now).state,'denied');
  assert.equal(parseStatus({header:{resultCode:'03'}},now).state,'unavailable');
});

test('upstream permission and connection errors never return an API key',async t=>{
  const old=process.env.KMA_SERVICE_KEY;
  process.env.KMA_SERVICE_KEY='mock-key';
  t.after(()=>{if(old===undefined)delete process.env.KMA_SERVICE_KEY;else process.env.KMA_SERVICE_KEY=old});
  const stub=t.mock.method(globalThis,'fetch',async()=>new Response('mock-key',{status:403}));
  assert.deepEqual(await warnings(),{state:'denied'});
  stub.mock.mockImplementation(async url=>{throw Error(String(url))});
  assert.deepEqual(await warnings(),{state:'unavailable'});
});

test('public KMA fallback requires current table and bulletin to agree for Suwon',()=>{
  const {parsePublicStatus}=require('../dashboard/warnings.js');
  const sample='<h3>특보 발효현황</h3><p>발표시각 2026년 12월 27일(일) 03:00 발효시각 2026년 12월 27일(일) 03:10 이후</p>'+
    '<h3>특보 내용</h3><p class="tit">o 한파주의보 : 경기도(의왕, 수원, 화성)<br />o 대설주의보 : 경기도(성남)</p>'+
    '<table id="current-warnings"><tr data-type="C"><td>한파</td><td><span>주의보</span></td>'+
    '<td>경기도(의왕시,수원시,화성시)</td><td>2026-12-25 11:00</td><td>2026-12-25 21:00</td><td></td></tr></table>'+
    '<h3>예비특보</h3><p class="tit">o 대설경보 : 경기도(수원)</p>';
  assert.deepEqual(parsePublicStatus(sample,now).alerts,['한파주의보']);
  assert.equal(parsePublicStatus(sample.replace('수원시','성남시'),now).state,'unavailable');
  assert.equal(parsePublicStatus(sample.replace('03:10','05:10'),now).state,'unavailable');
  assert.equal(parsePublicStatus(sample.replace('current-warnings','preliminary'),now).state,'unavailable');
  assert.equal(parsePublicStatus(sample.replace('주의보</span>','경보</span>'),now).state,'unavailable');
});
