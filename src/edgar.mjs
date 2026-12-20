import { parse13F, aggregate, concentration, sha256 } from './core.mjs';

/** SEC EDGAR retrieval for Form 13F, with filing-date pinning.
 *
 * Why pinning matters: a claim published on date D can only have used a
 * filing that was public on D. Verifying it against a later amendment
 * (13F-HR/A) silently changes the denominator and can flip a verdict.
 * So selection is: among filings public on/before `asOf`, take the
 * latest report period; within that period take the latest filing
 * (an amendment supersedes the original for that period).
 *
 * Value units are keyed on FILING date, not report period: values are
 * whole dollars for filings on/after 2023-01-03 and thousands before
 * (SEC Release 34-95148). A late amendment for a 2022 period filed in
 * 2023 is therefore in dollars — keying on period would inflate it
 * 1000x. This is the single most common silent 13F arithmetic error.
 *
 * Network is injected (`fetchImpl`) so selection/parsing is unit-tested
 * offline; the CLI passes global fetch. SEC fair-access rules require
 * a descriptive User-Agent with a contact; we refuse to fetch without
 * one rather than fabricate an identity.
 */

export const DOLLARS_FROM = '2023-01-03';

export function normaliseCik(cik) {
  const s = String(cik ?? '').trim();
  if (!/^\d{1,10}$/.test(s)) throw new TypeError(`CIK must be 1-10 digits, got ${JSON.stringify(cik)}`);
  return s.padStart(10, '0');
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const checkDate = (v, name) => {
  if (v !== undefined && !DATE.test(v)) throw new TypeError(`${name} must be YYYY-MM-DD`);
  return v;
};

export const valueUnitForFilingDate = (filingDate) => {
  checkDate(filingDate, 'filingDate');
  return filingDate >= DOLLARS_FROM ? 'dollars' : 'thousands';
};

/** Flatten EDGAR submissions JSON (parallel arrays) into filing rows. */
export function filingsFromSubmissions(submissions) {
  const r = submissions?.filings?.recent;
  if (!r || !Array.isArray(r.form)) throw new TypeError('not an EDGAR submissions document');
  const n = r.form.length;
  const col = (k) => (Array.isArray(r[k]) && r[k].length === n ? r[k] : Array(n).fill(null));
  const accession = col('accessionNumber'), filingDate = col('filingDate'),
    reportDate = col('reportDate'), primaryDocument = col('primaryDocument');
  return r.form.map((form, i) => ({
    form, accessionNumber: accession[i], filingDate: filingDate[i],
    reportDate: reportDate[i] || null, primaryDocument: primaryDocument[i] || null,
  }));
}

/** Select the 13F filing that was authoritative on `asOf` (default: latest).
 * forms: holdings reports only by default; 13F-NT (notice, holdings
 * reported by another manager) has no information table and is excluded
 * unless explicitly requested. */
export function select13F(filings, { asOf, period, includeAmendments = true } = {}) {
  checkDate(asOf, 'asOf'); checkDate(period, 'period');
  const wanted = new Set(includeAmendments ? ['13F-HR', '13F-HR/A'] : ['13F-HR']);
  const rows = filings.filter(f =>
    wanted.has(f.form) && f.accessionNumber && DATE.test(f.filingDate ?? '') &&
    (!asOf || f.filingDate <= asOf) && (!period || f.reportDate === period));
  if (!rows.length) throw new Error(
    `no 13F-HR filing found${period ? ` for period ${period}` : ''}${asOf ? ` public on/before ${asOf}` : ''}`);
  // Latest period first; within a period, latest filing wins (amendment
  // supersedes). Tie-break on accession for determinism.
  rows.sort((a, b) =>
    String(b.reportDate ?? '').localeCompare(String(a.reportDate ?? '')) ||
    b.filingDate.localeCompare(a.filingDate) ||
    String(b.accessionNumber).localeCompare(String(a.accessionNumber)));
  const chosen = rows[0];
  return { ...chosen, isAmendment: chosen.form.endsWith('/A'),
    superseded: rows.filter(f => f !== chosen && f.reportDate === chosen.reportDate)
      .map(f => ({ form: f.form, accessionNumber: f.accessionNumber, filingDate: f.filingDate })) };
}

const accessionPath = (cik, accession) =>
  `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${String(accession).replace(/-/g, '')}`;

/** Pick the information-table document from a filing directory index.
 * The primary document is the cover page XML; the table is another XML.
 * Prefer names hinting at the table, else the largest remaining XML.
 * Fails loud on ambiguity-free absence rather than guessing a cover. */
export function pickInformationTable(index, primaryDocument) {
  const items = index?.directory?.item;
  if (!Array.isArray(items)) throw new TypeError('not an EDGAR filing index');
  const xml = items.filter(i => /\.xml$/i.test(i.name ?? '') && i.name !== primaryDocument);
  if (!xml.length) throw new Error('filing has no information-table XML document');
  const hinted = xml.filter(i => /info|table|13f/i.test(i.name));
  const pool = hinted.length ? hinted : xml;
  return [...pool].sort((a, b) => Number(b.size || 0) - Number(a.size || 0))[0].name;
}

async function get(fetchImpl, url, userAgent, kind) {
  const res = await fetchImpl(url, { headers: { 'user-agent': userAgent, accept: kind === 'json' ? 'application/json' : 'text/xml' } });
  if (!res.ok) throw new Error(`EDGAR ${res.status} for ${url}`);
  return kind === 'json' ? res.json() : res.text();
}

/** Fetch + parse the authoritative 13F for a CIK as of a date.
 * Returns holdings, concentration and full provenance (accession,
 * filing/report dates, amendment state, source URLs, SHA-256 of the
 * exact XML bytes) so a verdict can be re-run against the same filing. */
export async function fetch13F(cik, { asOf, period, userAgent, fetchImpl = globalThis.fetch } = {}) {
  const padded = normaliseCik(cik);
  if (!userAgent || !String(userAgent).trim())
    throw new TypeError('userAgent required: SEC fair access needs a descriptive agent with contact (set VERBATIM13F_UA)');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const submissionsUrl = `https://data.sec.gov/submissions/CIK${padded}.json`;
  const submissions = await get(fetchImpl, submissionsUrl, userAgent, 'json');
  const filing = select13F(filingsFromSubmissions(submissions), { asOf, period });
  const base = accessionPath(padded, filing.accessionNumber);
  const index = await get(fetchImpl, `${base}/index.json`, userAgent, 'json');
  const doc = pickInformationTable(index, filing.primaryDocument);
  const xmlUrl = `${base}/${doc}`;
  const xml = await get(fetchImpl, xmlUrl, userAgent, 'xml');
  const valueUnit = valueUnitForFilingDate(filing.filingDate);
  const holdings = aggregate(parse13F(xml, { valueUnit }));
  return {
    cik: padded, manager: submissions.name ?? null,
    form: filing.form, isAmendment: filing.isAmendment, superseded: filing.superseded,
    accessionNumber: filing.accessionNumber, filingDate: filing.filingDate,
    reportDate: filing.reportDate, valueUnit,
    concentration: concentration(holdings),
    provenance: { submissionsUrl, indexUrl: `${base}/index.json`, informationTableUrl: xmlUrl,
      informationTableSha256: sha256(xml), pinnedAsOf: asOf ?? null,
      method: 'latest report period public on/before asOf; latest filing within period (amendment supersedes); unit by filing date (dollars from 2023-01-03)' },
  };
}
