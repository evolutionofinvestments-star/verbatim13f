import { createServer } from 'node:http';
import { verifyClaim, verifyAgainstFiling, parse13F, aggregate, concentration, diff13F } from './core.mjs';
import { crowd13F } from './crowd.mjs';
import { extractClaims, verifyExtracted } from './extract.mjs';
const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '127.0.0.1'; // local by default; opt in to exposure
const MAX_BODY = 5 * 1024 * 1024;
const send = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(obj));
};
const server = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD'))
      return send(res, 200, { ok: true, service: 'verbatim13f' });
    if (req.method !== 'POST' || (pathname !== '/verify' && pathname !== '/verify-filing' && pathname !== '/concentration' && pathname !== '/diff' && pathname !== '/crowd' && pathname !== '/extract'))
      return send(res, 404, { error: 'not found' });
    if (!/^application\/json\b/i.test(req.headers['content-type'] || ''))
      return send(res, 415, { error: 'content-type must be application/json' });
    const chunks = []; let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) { send(res, 413, { error: 'payload too large' }); req.destroy(); return; }
      chunks.push(c);
    }
    const body = Buffer.concat(chunks).toString('utf8'); // no split-multibyte corruption
    let json;
    try { json = JSON.parse(body); } catch { return send(res, 400, { error: 'invalid JSON' }); }
    if (pathname === '/verify') return send(res, 200, verifyClaim(json, body));
    if (pathname === '/extract') {
      const { text, verify } = json ?? {};
      const r = extractClaims(text);
      if (verify) for (const c of r.claims) c.verdict = verifyExtracted(c);
      return send(res, 200, r);
    }
    if (pathname === '/verify-filing') {
      const { claim, xml, valueUnit } = json ?? {};
      return send(res, 200, verifyAgainstFiling(claim, parse13F(xml, { valueUnit }), typeof xml === 'string' ? xml : ''));
    }
    if (pathname === '/diff') {
      const { prevXml, currXml, prevValueUnit, currValueUnit } = json ?? {};
      return send(res, 200, diff13F(parse13F(prevXml, { valueUnit: prevValueUnit }), parse13F(currXml, { valueUnit: currValueUnit })));
    }
    if (pathname === '/crowd') {
      const { filings, topN } = json ?? {};
      if (!Array.isArray(filings)) throw new TypeError('filings array required');
      return send(res, 200, crowd13F(filings.map(f => ({
        name: f?.name, rows: parse13F(f?.xml, { valueUnit: f?.valueUnit }),
      })), topN === undefined ? {} : { topN }));
    }
    const { xml, valueUnit } = json ?? {};
    return send(res, 200, concentration(aggregate(parse13F(xml, { valueUnit }))));
  } catch (e) { return send(res, 400, { error: e.message }); }
});
server.headersTimeout = 10_000;
server.requestTimeout = 30_000;
server.listen(port, host, () => console.log(`verbatim13f listening on ${host}:${port}`));
