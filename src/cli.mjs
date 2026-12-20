#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parse13F, aggregate, concentration, verifyClaim, diff13F, sha256 } from './core.mjs';
const usage = 'Usage: verbatim13f verify <claim.json> | concentration <13f.xml> [--value-unit dollars|thousands] | diff <prev.xml> <curr.xml> [--prev-value-unit U] [--curr-value-unit U]';
let [cmd, file, ...rest] = process.argv.slice(2);
try {
  if ((cmd !== 'verify' && cmd !== 'concentration' && cmd !== 'diff') || !file) { console.error(usage); process.exit(64); }
  let valueUnit = 'dollars', prevValueUnit = 'dollars', currValueUnit = 'dollars', file2 = null;
  if (cmd === 'diff') { file2 = rest.shift(); if (!file2) { console.error(usage); process.exit(64); } }
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--value-unit') {
      if (cmd !== 'concentration' || !rest[i + 1]) { console.error(usage); process.exit(64); }
      valueUnit = rest[++i];
    } else if (rest[i] === '--prev-value-unit' && cmd === 'diff' && rest[i + 1]) { prevValueUnit = rest[++i];
    } else if (rest[i] === '--curr-value-unit' && cmd === 'diff' && rest[i + 1]) { currValueUnit = rest[++i];
    } else { console.error(`unknown argument: ${rest[i]}\n${usage}`); process.exit(64); }
  }
  const raw = await readFile(file, 'utf8');
  if (cmd === 'verify') {
    const r = verifyClaim(JSON.parse(raw), raw);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.verdict === 'fail' ? 2 : 0);
  }
  if (cmd === 'diff') {
    const raw2 = await readFile(file2, 'utf8');
    const d = diff13F(parse13F(raw, { valueUnit: prevValueUnit }), parse13F(raw2, { valueUnit: currValueUnit }));
    console.log(JSON.stringify({ ...d, provenance: { prevSha256: sha256(raw), currSha256: sha256(raw2) } }, null, 2));
    process.exit(0);
  }
  const rows = parse13F(raw, { valueUnit });
  console.log(JSON.stringify(concentration(aggregate(rows)), null, 2));
} catch (e) { console.error(`error: ${e.message}`); process.exit(1); }
