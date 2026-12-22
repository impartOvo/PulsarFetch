'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { plan, setLocation, summarize } = require('../listing/delivery.cjs');
const { collect, priceFrom, parsePdp, responseState } = require('../listing/amazon-top100-collect.cjs');
const { execute } = require('../listing/core.cjs');
function temp(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-delivery-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('在线邮编在创建批次前校验，保留前导零，未支持站点不套用德国邮编', async t => {
  assert.equal(plan('德国',' ').postalCode,'10115');
  assert.equal(plan('德国',' 01067 ').postalCode,'01067');
  assert.equal(plan('英国').status,'unsupported');
  assert.throws(() => plan('英国','10115'), /暂不支持/);
  const root = temp(t);
  for (const postalCode of [12345, null, '1011', '10-115', '1234a']) {
    await assert.rejects(execute({action:'run',step:'competitor-collection',authorizedOnline:true,
      url:'https://www.amazon.de/gp/bestsellers/fashion/12345',postalCode},root), /邮编/);
  }
  assert.deepEqual(fs.readdirSync(root),[]);
});

test('离线仅导入榜单，不访问网络，保留零计数', async t => {
  const root=temp(t), boardFile=path.join(root,'board.json');
  fs.writeFileSync(boardFile,JSON.stringify({marketplace:'德国',node:'123',cards:[]}));
  const run=await execute({action:'run',step:'competitor-collection',boardFile,postalCode:123},root);
  assert.equal(run.delivery.status,'offline');
  assert.deepEqual(run.priceSummary,{expectedCurrency:'EUR',attempted:0,local:0,foreign:0,unverified:0,missing:0});
  assert.deepEqual((await execute({action:'snapshot'},root)).latest.delivery,run.delivery);
});

test('地址刷新后需精确匹配，地址摘要不保存姓名', async () => {
  for (const label of ['Test User 01067 Dresden','101067','10115 Berlin','01067 10115']) {
    let visits=0, filled;
    const locator={first:()=>locator,waitFor:async()=>{},click:async()=>{},fill:async v=>{filled=v;},
      innerText:async()=>visits===1?'Canada':label,isVisible:async()=>false};
    const page={goto:async()=>{visits++;return {status:()=>200,headers:()=>({})};},
      url:()=> 'https://www.amazon.de/',content:async()=>'<html/>',locator:()=>locator};
    const delivery=plan('德国','01067');
    await setLocation(page,{host:'www.amazon.de',delivery},responseState,async()=>false);
    assert.equal(filled,'01067');
    assert.equal(visits,2);
    assert.equal(delivery.observedLocation,label.startsWith('Test')?'01067':null);
  }
});

test('邮编初始化限流时保留冷却和续采，禁止继续访问榜单', async t => {
  const root=temp(t);
  let calls=0;
  const page={goto:async()=>{calls++;return {status:()=>429,headers:()=>({'retry-after':'60'})};},content:async()=>'<html/>'};
  const {run}=await collect(['--out',root,'--authorized-online','--pdp-limit','0'],{
    log:()=>{},resume:{run:{id:'prev',delivery:{postalCode:'01067'}},folder:root},
    launch:async()=>({newContext:async()=>({newPage:async()=>page}),close:async()=>{}})});
  assert.equal(calls,1);
  assert.equal(run.delivery.postalCode,'01067');
  assert.equal(run.priceSummary.attempted,0);
  assert.equal(run.blockKind,'rate-limit');
  assert.ok(run.canResume && Date.parse(run.retryAt)>Date.now());
});

test('访客币种切换后再验邮编，遇到验证页即中断', async () => {
  for (const outcome of ['ok','changed','challenge']) {
    let switched=false;
    const header={ first:()=>header,innerText:async()=>switched && outcome==='changed'?'01067':'10115 Berlin' };
    const menu={first:()=>menu,hover:async()=>{},getAttribute:async()=>null,
      click:async()=>{switched=true;},waitFor:async()=>assert.ok(switched)};
    const page={goto:async()=>({status:()=>200,headers:()=>({})}),url:()=> 'https://www.amazon.de/',
      content:async()=>switched && outcome==='challenge'?'<title>Robot Check</title>':'<html/>',
      locator:selector=>selector.includes('glow')?header:menu,waitForLoadState:async()=>{}};
    const delivery=plan('德国');
    const state=await setLocation(page,{marketplace:'德国',host:'www.amazon.de',delivery},responseState,async()=>false);
    assert.equal(switched,true);
    assert.equal(delivery.status,outcome==='ok'?'verified':'unverified');
    if (outcome==='challenge') assert.equal(state.blockKind,'verification');
  }
});

test('同币种的旧记录不能借用新会话地区证明，异币与缺价独立统计',()=>{
  const delivery={status:'verified',postalCode:'10115'};
  const items=[{price:29,currency:'€',verifiedPostalCode:'10115'},{price:29,currency:'EUR'},
    {price:29,currency:'EUR',verifiedPostalCode:'01067'},{price:29,currency:'USD'},{price:29,currency:'$'},{price:null}];
  assert.deepEqual(summarize('德国',delivery,items).priceSummary,
    {expectedCurrency:'EUR',attempted:6,local:1,foreign:1,unverified:3,missing:1});
  assert.equal(summarize('德国',plan('德国'),items).priceSummary.local,0);
});

test('窄空格、欧式小数、缺失分隔符与冲突报价',()=>{
  assert.equal(priceFrom('1\u202f299,95 €','de-DE').price,1299.95);
  assert.equal(priceFrom('29 , 95 €','de-DE').price,29.95);
  for (const s of ['2995€','€2995','29 95 €','29,95 € - 32,95 €']) assert.equal(priceFrom(s,'de-DE'),null);
  const read=raw=>parsePdp('<input id="ASIN" value="B0ASIN0001"><span id="productTitle">Top</span>'+
    '<div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">'+raw+'</span>'+
    '<span class="a-price-whole">29<span>,</span></span><span class="a-price-fraction">95</span>'+
    '<span class="a-price-symbol">€</span></span></div>','B0ASIN0001');
  assert.equal(read('2995€').price,29.95);
  assert.equal(read('2995€').priceRaw,'2995€');
  assert.equal(read('3295€').price,null);
  assert.equal(read('2995USD').price,null);
});
