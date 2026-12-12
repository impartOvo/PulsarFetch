'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execute } = require('../workspace.cjs');
const { scope } = require('../listing/core.cjs');
const { parsePdp } = require('../listing/amazon-top100-collect.cjs');

test('从德国站新版商品事实折叠区读取要点，与属性和快速预览副本分开', () => {
  const html = [
    '<input id="ASIN" value="B0ASIN0001"><span id="productTitle">Bikini</span>',
    '<div id="productFactsDesktopExpander">',
    '<h3 class="product-facts-title">Produktdetails</h3><ul><li>Pflege: Maschinenwäsche</li></ul>',
    '<h3 class="product-facts-title">Info zu diesem Artikel</h3>',
    '<ul class="a-unordered-list"><li><span>Verstellbare Träger</span></li><li>Herausnehmbare Polster</li></ul>',
    '<h3>Größen</h3><ul><li>XL</li></ul></div>',
    '<div id="pqv-feature-bullets"><ul><li>Verstellbare Träger</li></ul></div>'
  ].join('');
  const item = parsePdp(html, 'B0ASIN0001');
  assert.equal(item.status, 'ok');
  assert.equal(item.bulletsSource, 'productFactsDesktopExpander');
  assert.deepEqual(item.blocks.map(block => block.text), ['Verstellbare Träger', 'Herausnehmbare Polster']);
});

test('经典要点优先，快速预览补缺，同区其它列表与展开链接不算要点', () => {
  const identity = '<input id="ASIN" value="B0ASIN0001"><span id="productTitle">Bikini</span>';
  const facts = '<div id="productFactsDesktopExpander"><h3>Produktdetails</h3><ul><li>Größe 40</li></ul></div>';
  const preview = '<div id="pqv-feature-bullets"><ul><li>Preview point</li></ul></div>';
  const classic = '<div id="feature-bullets"><ul><li>Actual point</li><li>Actual point</li>' +
    '<li id="seeMoreDetailsLink">See more product details</li></ul></div>';
  assert.equal(parsePdp(identity + facts, 'B0ASIN0001').bulletsPresent, false);
  assert.equal(parsePdp(identity + facts + preview, 'B0ASIN0001').bulletsSource, 'pqv-feature-bullets');
  const item = parsePdp(identity + facts + preview + classic, 'B0ASIN0001');
  assert.equal(item.bulletsSource, 'feature-bullets');
  assert.deepEqual(item.blocks.map(block => block.text), ['Actual point']);
});

test('新品模块从 Amazon 榜单链接识别站点和节点', () => {
  assert.deepEqual(scope('https://www.amazon.de/gp/bestsellers/fashion/1981861031/ref=zg?pg=2'),
    { marketplace: '德国', department: 'fashion', node: '1981861031' });
  assert.deepEqual(scope('https://amazon.com/Best-Sellers/zgbs/home-garden/123456'),
    { marketplace: '美国', department: 'home-garden', node: '123456' });
  const withUserInfo = new URL('https://www.amazon.com/zgbs/fashion/1');
  withUserInfo.username = 'example';
  for (const url of ['https://www.amazon.com/dp/B0ASIN0001', 'https://amazon.com.example/zgbs/fashion/1',
    withUserInfo.href, 'http://www.amazon.com/zgbs/fashion/1']) {
    assert.throws(() => scope(url), /Best Sellers/);
  }
});

test('工作台离线导入榜单，保存隔离结果和日志，重开后可读取最新记录', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsarfetch-listing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const call = request => execute({ module: 'listing', request }, root);
  assert.equal((await call({ action: 'snapshot' })).latest, null);
  const file = path.join(root, 'board.json');
  const board = count => ({ marketplace: '德国', node: '1981861031', cards: Array.from({ length: count }, (_, i) =>
    ({ asin: 'B' + String(i + 1).padStart(9, '0'), rank: i + 1 })) });
  const run = async count => {
    fs.writeFileSync(file, JSON.stringify(board(count)));
    return call({ action: 'run', step: 'competitor-collection', boardFile: file });
  };
  const complete = await run(100);
  assert.equal(complete.status, 'complete');
  assert.equal(complete.phases.pdp.requested, 0);
  assert.equal(complete.phases.board.observedRanks, 100);
  assert.equal(complete.phases.comparison.pending, 100);
  const destination = (await call({ action: 'folder', id: complete.id })).folder;
  assert.match(fs.readFileSync(path.join(destination, 'run.log'), 'utf8'), /100\/100/);
  assert.equal(fs.existsSync(path.join(destination, 'board.tsv')), true);
  const partial = await run(99);
  assert.equal(partial.status, 'partial');
  assert.notEqual(partial.id, complete.id);
  assert.deepEqual(partial.phases.board.missingRanks, [100]);
  assert.equal((await call({ action: 'snapshot' })).latest.id, partial.id);
  await assert.rejects(call({ action: 'folder', id: '../..' }), /未找到/);
  await assert.rejects(call({ action: 'run', step: 'competitor-collection', url: 'https://amazon.de/zgbs/fashion/1' }), /在线采集/);
});
