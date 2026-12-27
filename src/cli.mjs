#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parse13F, aggregate, concentration, verifyClaim, verifyAgainstFiling, diff13F, sha256 } from './core.mjs';
import { fetch13F, fetch13FDiff, fetch13FByAccession } from './edgar.mjs';
import { crowd13F } from './crowd.mjs';
import { makeBadge, checkBadge, generateBadgeKeyPair } from './badge.mjs';
import { extractClaims, verifyExtracted } from './extract.mjs';
import { basename } from 'node:path';
const usage = 'Usage: verbatim13f verify <claim.json> | verify-filing <claim.json> <13f.xml> [--value-unit dollars|thousands] | concentration <13f.xml> [--value-unit dollars|thousands] | diff <prev.xml> <curr.xml> [--prev-value-unit U] [--curr-value-unit U] | fetch <cik> [--as-of YYYY-MM-DD] [--period YYYY-MM-DD] | fetch-diff <cik> [--as-of YYYY-MM-DD] [--from YYYY-MM-DD] [--to YYYY-MM-DD] | fetch-accession <cik> <accession> | crowd <a.xml> <b.xml> [c.xml ...] [--value-unit dollars|thousands] [--top N] | badge <claim.json> <13f.xml> [--value-unit dollars|thousands] [--format json|svg] [--sign-key <ed25519-private.pem> [--signer <label>]] | check-badge <bundle.json> [--trusted-key <ed25519-public.pem>] [--require-signature] | badge-keygen | extract <caption.txt> [--verify]  (fetch/fetch-diff/fetch-accession need VERBATIM13F_UA="Name contact@email")';
let [cmd, file, ...rest] = process.argv.slice(2);
try {
  const COMMANDS = ['verify','verify-filing','concentration','diff','fetch','fetch-diff','fetch-accession','crowd','badge','check-badge','extract','badge-keygen'];
  if (!COMMANDS.includes(cmd) || (cmd !== 'badge-keygen' && !file)) { console.error(usage); process.exit(64); }
  let format = 'json', verifyExtractedFlag = false, signKeyFile, signer, requireSignature = false, trustedKeyFiles = [], valueUnit = 'dollars', prevValueUnit = 'dollars', currValueUnit = 'dollars', file2 = null, asOf, period, fromPeriod, toPeriod, topN;
  const crowdFiles = cmd === 'crowd' ? [file] : [];
  if (cmd === 'diff' || cmd === 'verify-filing' || cmd === 'badge') { file2 = rest.shift(); if (!file2) { console.error(usage); process.exit(64); } }
  let accession = null;
  if (cmd === 'fetch-accession') { accession = rest.shift(); if (!accession) { console.error(usage); process.exit(64); } }
  for (let i = 0; i < rest.length; i++) {
    if (cmd === 'crowd' && !rest[i].startsWith('--')) { crowdFiles.push(rest[i]);
    } else if (rest[i] === '--value-unit') {
      if ((cmd !== 'concentration' && cmd !== 'crowd' && cmd !== 'verify-filing' && cmd !== 'badge') || !rest[i + 1]) { console.error(usage); process.exit(64); }
      valueUnit = rest[++i];
    } else if (rest[i] === '--verify' && cmd === 'extract') { verifyExtractedFlag = true;
    } else if (rest[i] === '--sign-key' && cmd === 'badge' && rest[i + 1]) { signKeyFile = rest[++i];
    } else if (rest[i] === '--signer' && cmd === 'badge' && rest[i + 1]) { signer = rest[++i];
    } else if (rest[i] === '--trusted-key' && cmd === 'check-badge' && rest[i + 1]) { trustedKeyFiles.push(rest[++i]);
    } else if (rest[i] === '--require-signature' && cmd === 'check-badge') { requireSignature = true;
    } else if (rest[i] === '--format' && cmd === 'badge' && rest[i + 1]) { format = rest[++i];
    } else if (rest[i] === '--top' && cmd === 'crowd' && rest[i + 1]) { topN = Number(rest[++i]);
    } else if (rest[i] === '--prev-value-unit' && cmd === 'diff' && rest[i + 1]) { prevValueUnit = rest[++i];
    } else if (rest[i] === '--curr-value-unit' && cmd === 'diff' && rest[i + 1]) { currValueUnit = rest[++i];
    } else if (rest[i] === '--as-of' && (cmd === 'fetch' || cmd === 'fetch-diff') && rest[i + 1]) { asOf = rest[++i];
    } else if (rest[i] === '--period' && cmd === 'fetch' && rest[i + 1]) { period = rest[++i];
    } else if (rest[i] === '--from' && cmd === 'fetch-diff' && rest[i + 1]) { fromPeriod = rest[++i];
    } else if (rest[i] === '--to' && cmd === 'fetch-diff' && rest[i + 1]) { toPeriod = rest[++i];
    } else { console.error(`unknown argument: ${rest[i]}\n${usage}`); process.exit(64); }
  }
  if (cmd === 'fetch' || cmd === 'fetch-diff' || cmd === 'fetch-accession') {
    const r = cmd === 'fetch'
      ? await fetch13F(file, { asOf, period, userAgent: process.env.VERBATIM13F_UA })
      : cmd === 'fetch-accession'
        ? await fetch13FByAccession(file, accession, { userAgent: process.env.VERBATIM13F_UA })
        : await fetch13FDiff(file, { asOf, fromPeriod, toPeriod, userAgent: process.env.VERBATIM13F_UA });
    console.log(JSON.stringify(r, null, 2));
    process.exit(0);
  }
  if (cmd === 'crowd') {
    if (crowdFiles.length < 2) { console.error(usage); process.exit(64); }
    const filings = [];
    for (const f of crowdFiles) {
      const rawF = await readFile(f, 'utf8');
      filings.push({ name: basename(f).replace(/\.xml$/i, ''), rows: parse13F(rawF, { valueUnit }), sha256: sha256(rawF) });
    }
    const r = crowd13F(filings, topN === undefined ? {} : { topN });
    console.log(JSON.stringify({ ...r, provenance: filings.map(f => ({ name: f.name, sha256: f.sha256 })) }, null, 2));
    process.exit(0);
  }
  if (cmd === 'badge-keygen') {
    if (rest.length) { console.error(usage); process.exit(64); }
    console.error('warning: privateKey below is a secret - save it outside the repo, never publish it; publish publicKey/keyId so readers can pin them');
    console.log(JSON.stringify(generateBadgeKeyPair(), null, 2));
    process.exit(0);
  }
  const raw = await readFile(file, 'utf8');
  if (cmd === 'extract') {
    const r = extractClaims(raw, { source: basename(file) });
    if (verifyExtractedFlag) for (const c of r.claims) c.verdict = verifyExtracted(c);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.claims.some(c => c.verdict?.verdict === 'fail') ? 2 : 0);
  }
  if (cmd === 'check-badge') {
    const trustedPublicKeys = [];
    for (const f of trustedKeyFiles) trustedPublicKeys.push(await readFile(f, 'utf8'));
    const r = checkBadge(JSON.parse(raw), { requireSignature,
      ...(trustedPublicKeys.length ? { trustedPublicKeys } : {}) });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 2);
  }
  if (cmd === 'badge') {
    if (format !== 'json' && format !== 'svg') { console.error(usage); process.exit(64); }
    const raw2 = await readFile(file2, 'utf8');
    if (signer !== undefined && !signKeyFile) { console.error('--signer requires --sign-key'); process.exit(64); }
    const b = makeBadge(verifyAgainstFiling(JSON.parse(raw), parse13F(raw2, { valueUnit }), raw2),
      signKeyFile ? { privateKey: await readFile(signKeyFile, 'utf8'), signer } : {});
    console.log(format === 'svg' ? b.svg : JSON.stringify(b, null, 2));
    process.exit(b.verdict.verdict === 'fail' ? 2 : 0);
  }
  if (cmd === 'verify') {
    const r = verifyClaim(JSON.parse(raw), raw);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.verdict === 'fail' ? 2 : 0);
  }
  if (cmd === 'verify-filing') {
    const raw2 = await readFile(file2, 'utf8');
    const r = verifyAgainstFiling(JSON.parse(raw), parse13F(raw2, { valueUnit }), raw2);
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
