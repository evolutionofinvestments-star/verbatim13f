import { test } from 'node:test'; import assert from 'node:assert/strict'; import { readFile } from 'node:fs/promises';
import { parse13F, aggregate, concentration, verifyClaim } from '../src/core.mjs';
test('real Nvidia claim passes', async()=>{const c=JSON.parse(await readFile(new URL('../examples/nvidia-claim.json',import.meta.url)));const r=verifyClaim(c);assert.equal(r.verdict,'pass');assert.ok(Math.abs(r.computedPct-80.849)<0.01);});
test('real Berkshire top-5 claim passes', async()=>{const c=JSON.parse(await readFile(new URL('../examples/berkshire-claim.json',import.meta.url)));assert.equal(verifyClaim(c).verdict,'pass');});
test('inflated claim fails',()=>{assert.equal(verifyClaim({total:100,components:[{name:'A',value:10}],claimedPct:90}).verdict,'fail');});
test('13F parse aggregates split subsidiary rows by CUSIP',async()=>{const xml=await readFile(new URL('../examples/sample-13f.xml',import.meta.url),'utf8');const h=aggregate(parse13F(xml,{valueUnit:'thousands'}));assert.equal(h.length,2);assert.equal(h[0].issuer,'APPLE INC');assert.equal(h[0].value,75900000000);assert.equal(h[0].rows,2);});
test('concentration HHI/effective positions',()=>{const c=concentration([{issuer:'A',value:50},{issuer:'B',value:50}]);assert.equal(c.top1Pct,50);assert.equal(c.effectivePositions,2);});
test('rejects invalid input',()=>{assert.throws(()=>parse13F('<x/>'));assert.throws(()=>verifyClaim({total:0,components:[{name:'A',value:1}],claimedPct:1}));});
test('provenance hash is stable',()=>{const a=verifyClaim({total:100,components:[{name:'A',value:50}],claimedPct:50},'source');const b=verifyClaim({total:100,components:[{name:'A',value:50}],claimedPct:50},'source');assert.equal(a.provenance.sourceSha256,b.provenance.sourceSha256);});

// --- audit regression tests (2026-12-19) ---
test('concentration sorts internally, rejects negative/NaN',()=>{
  const c=concentration([{issuer:'small',value:1},{issuer:'big',value:99}]);
  assert.equal(c.top1Pct,99); assert.equal(c.holdings[0].issuer,'big');
  assert.throws(()=>concentration([{issuer:'A',value:-1},{issuer:'B',value:2}]));
  assert.throws(()=>concentration([{issuer:'A',value:NaN}]));
  assert.throws(()=>concentration([]));
});
test('verifyClaim rejects impossible/coerced inputs',()=>{
  assert.throws(()=>verifyClaim({total:100,components:[{name:'A',value:-50},{name:'B',value:100}],claimedPct:50}));
  assert.throws(()=>verifyClaim({total:100,components:[{name:'A',value:150}],claimedPct:100}));
  assert.throws(()=>verifyClaim({total:100,components:[{name:'A',value:50}],claimedPct:150}));
  assert.throws(()=>verifyClaim({total:100,components:[{name:'A',value:50}],claimedPct:50,tolerancePctPoints:-1}));
  assert.throws(()=>verifyClaim({total:100,components:[{name:'A',value:10}],claimedPct:90,tolerancePctPoints:1000}));
  assert.throws(()=>verifyClaim({total:'100',components:[{name:'A',value:50}],claimedPct:50}));
  assert.throws(()=>verifyClaim({total:true,components:[{name:'A',value:1}],claimedPct:100}));
  assert.throws(()=>verifyClaim({total:100,components:[null],claimedPct:1}));
  assert.throws(()=>verifyClaim({total:1e308,components:[{name:'A',value:1e308},{name:'B',value:1e308}],claimedPct:100}));
});
test('parse13F fails loud instead of zeroing/dropping rows',()=>{
  const wrap=i=>`<informationTable><infoTable>${i}</infoTable></informationTable>`;
  assert.throws(()=>parse13F(wrap('<nameOfIssuer>A</nameOfIssuer>'))); // missing value was silently 0
  assert.throws(()=>parse13F(wrap('<nameOfIssuer>A</nameOfIssuer><value></value>')));
  assert.throws(()=>parse13F(wrap('<nameOfIssuer>A</nameOfIssuer><value>-5</value>')));
  assert.throws(()=>parse13F(wrap('<value>5</value>'))); // missing issuer was silently dropped
  assert.throws(()=>parse13F(wrap('<nameOfIssuer>A</nameOfIssuer><value>1,000</value>')));
  assert.throws(()=>parse13F(wrap('<nameOfIssuer>A</nameOfIssuer><value>5</value><sshPrnamt>abc</sshPrnamt>')));
  assert.throws(()=>parse13F(wrap('<nameOfIssuer>A</nameOfIssuer><value>1e308</value>'),{valueUnit:'thousands'}));
});
test('parse13F handles CDATA, entities, comments cannot inject rows',()=>{
  const xml=`<informationTable><!-- <infoTable><nameOfIssuer>FAKE</nameOfIssuer><value>999</value></infoTable> -->
  <infoTable><nameOfIssuer><![CDATA[AT&T INC]]></nameOfIssuer><value>5</value></infoTable>
  <infoTable><nameOfIssuer>A &quot;B&quot; &#38; C</nameOfIssuer><value>7</value></infoTable></informationTable>`;
  const rows=parse13F(xml);
  assert.equal(rows.length,2); assert.equal(rows[0].issuer,'AT&T INC'); assert.equal(rows[1].issuer,'A "B" & C');
});
test('aggregate normalises CUSIP and separates put/call',()=>{
  const h=aggregate([
    {issuer:'A',cusip:' 037833100 ',value:10,shares:1},
    {issuer:'A',cusip:'037833100',value:20,shares:1},
    {issuer:'A',cusip:'037833100',value:5,shares:1,putCall:'Put'}]);
  assert.equal(h.length,2); assert.equal(h[0].value,30); assert.equal(h[0].rows,2);
  assert.equal(h[1].putCall,'Put');
  assert.throws(()=>aggregate([{issuer:'A',value:1}],{by:'bogus'}));
  assert.throws(()=>aggregate([{value:1}]));
});

import { diff13F } from '../src/core.mjs';
const row = (issuer, cusip, value, shares, extra = {}) => ({ issuer, cusip, value, shares, ...extra });
test('diff13F classifies new/exited/increased/decreased and decomposes Δvalue exactly', () => {
  const prev = [row('A', '111111111', 50_000, 1000), row('B', '222222222', 40_000, 800), row('C', '333333333', 10_000, 100)];
  const curr = [row('A', '111111111', 75_900, 1265), row('B', '222222222', 34_430, 500), row('D', '444444444', 5_000, 50)];
  const d = diff13F(prev, curr);
  assert.equal(d.counts.new, 1); assert.equal(d.counts.exited, 1);
  assert.equal(d.counts.increased, 1); assert.equal(d.counts.decreased, 1);
  for (const p of d.positions.filter(x => x.quantityEffect !== null))
    assert.ok(Math.abs(p.quantityEffect + p.priceEffect - p.valueChange) < 1e-6, p.issuer);
  const a = d.positions.find(x => x.issuer === 'A');
  assert.equal(a.quantityEffect, 265 * 50); // bought 265 @ prev implied $50
  assert.ok(d.turnover > 0 && d.turnover <= 1);
});
test('diff13F flags a 10:1 split instead of calling it a 10x buy', () => {
  const d = diff13F([row('S', '555555555', 100_000, 100)], [row('S', '555555555', 102_000, 1000)]);
  assert.equal(d.positions[0].possibleSplit, true);
  assert.equal(d.counts.possibleSplits, 1);
  const real = diff13F([row('S', '555555555', 100_000, 100)], [row('S', '555555555', 1_000_000, 1000)]);
  assert.equal(real.positions[0].possibleSplit, false); // price flat, value 10x: real buying
});
test('diff13F keeps put/call separate and rejects empty/zero filings', () => {
  const d = diff13F([row('A', '111111111', 1000, 10)], [row('A', '111111111', 1000, 10), row('A', '111111111', 500, 5, { putCall: 'Put' })]);
  assert.equal(d.counts.new, 1); assert.equal(d.counts.unchanged, 1);
  assert.throws(() => diff13F([], [row('A', '1', 1, 1)]));
  assert.throws(() => diff13F([row('A', '1', 0, 0)], [row('A', '1', 1, 1)]));
});
