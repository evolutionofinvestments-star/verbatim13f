import { parse13F, aggregate, concentration, diff13F, sha256 } from './core.mjs';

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

/** Normalise an accession number to dashed form (10-2-6 digits).
 * Accepts dashed or bare 18-digit input; anything else fails loud,
 * because a mistyped accession silently fetching a different filing
 * is exactly the provenance failure this tool exists to prevent. */
export function normaliseAccession(accession) {
  const raw = String(accession ?? '').trim();
  const m = /^(\d{10})-?(\d{2})-?(\d{6})$/.exec(raw);
  if (!m) throw new TypeError(`accession number must be 18 digits (dashed 10-2-6 or bare), got ${JSON.stringify(accession)}`);
  return `${m[1]}-${m[2]}-${m[3]}`;
}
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

/** Select the two filings a period-over-period diff compares.
 *
 * Both sides are pinned to the SAME `asOf`: within each period the
 * latest filing public on/before that date wins, so an amendment to
 * the earlier period filed after the later period still supersedes.
 * The diff is therefore "as known on asOf", not "as first reported" —
 * pin asOf to the later filing date to reproduce a historical claim.
 * Defaults: `toPeriod` is the latest period public on/before asOf and
 * `fromPeriod` the latest distinct period before it. Explicit periods
 * must be chronological; a same-period or reversed pair is a caller
 * error, never silently swapped, because swapping would invert every
 * new/exited and increased/decreased label in the diff. */
export function select13FPair(filings, { asOf, fromPeriod, toPeriod } = {}) {
  checkDate(asOf, 'asOf'); checkDate(fromPeriod, 'fromPeriod'); checkDate(toPeriod, 'toPeriod');
  if (fromPeriod && toPeriod && fromPeriod >= toPeriod)
    throw new RangeError(`fromPeriod (${fromPeriod}) must be before toPeriod (${toPeriod})`);
  const curr = select13F(filings, { asOf, period: toPeriod });
  if (!DATE.test(curr.reportDate ?? ''))
    throw new Error('latest 13F filing has no report period; cannot diff');
  let prev;
  if (fromPeriod) {
    prev = select13F(filings, { asOf, period: fromPeriod });
  } else {
    const earlier = filings.filter(f => DATE.test(f.reportDate ?? '') && f.reportDate < curr.reportDate);
    if (!earlier.length)
      throw new Error(`no earlier 13F period before ${curr.reportDate}${asOf ? ` public on/before ${asOf}` : ''} to diff against`);
    prev = select13F(earlier, { asOf });
  }
  if (!DATE.test(prev.reportDate ?? '') || prev.reportDate >= curr.reportDate)
    throw new RangeError(`fromPeriod (${prev.reportDate}) must be before toPeriod (${curr.reportDate})`);
  return { prev, curr };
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

const checkFetchArgs = (cik, userAgent, fetchImpl) => {
  const padded = normaliseCik(cik);
  if (!userAgent || !String(userAgent).trim())
    throw new TypeError('userAgent required: SEC fair access needs a descriptive agent with contact (set VERBATIM13F_UA)');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  return padded;
};

/** Fetch + parse one selected filing's information table. The value
 * unit is keyed on THIS filing's date, independently per filing. */
async function fetchFilingTable(padded, filing, userAgent, fetchImpl) {
  const base = accessionPath(padded, filing.accessionNumber);
  const index = await get(fetchImpl, `${base}/index.json`, userAgent, 'json');
  const doc = pickInformationTable(index, filing.primaryDocument);
  const xmlUrl = `${base}/${doc}`;
  const xml = await get(fetchImpl, xmlUrl, userAgent, 'xml');
  const valueUnit = valueUnitForFilingDate(filing.filingDate);
  return { rows: parse13F(xml, { valueUnit }), valueUnit,
    provenance: { indexUrl: `${base}/index.json`, informationTableUrl: xmlUrl,
      informationTableSha256: sha256(xml) } };
}

const filingSummary = (filing, valueUnit) => ({
  form: filing.form, isAmendment: filing.isAmendment, superseded: filing.superseded,
  accessionNumber: filing.accessionNumber, filingDate: filing.filingDate,
  reportDate: filing.reportDate, valueUnit,
});

/** Fetch + parse the authoritative 13F for a CIK as of a date.
 * Returns holdings, concentration and full provenance (accession,
 * filing/report dates, amendment state, source URLs, SHA-256 of the
 * exact XML bytes) so a verdict can be re-run against the same filing. */
export async function fetch13F(cik, { asOf, period, userAgent, fetchImpl = globalThis.fetch } = {}) {
  const padded = checkFetchArgs(cik, userAgent, fetchImpl);
  const submissionsUrl = `https://data.sec.gov/submissions/CIK${padded}.json`;
  const submissions = await get(fetchImpl, submissionsUrl, userAgent, 'json');
  const filing = select13F(filingsFromSubmissions(submissions), { asOf, period });
  const table = await fetchFilingTable(padded, filing, userAgent, fetchImpl);
  return {
    cik: padded, manager: submissions.name ?? null,
    ...filingSummary(filing, table.valueUnit),
    concentration: concentration(aggregate(table.rows)),
    provenance: { submissionsUrl, ...table.provenance, pinnedAsOf: asOf ?? null,
      method: 'latest report period public on/before asOf; latest filing within period (amendment supersedes); unit by filing date (dollars from 2023-01-03)' },
  };
}

/** Fetch two periods for one CIK from EDGAR and diff them.
 *
 * One submissions fetch selects both filings (select13FPair), then the
 * two information tables are fetched sequentially — SEC fair access
 * asks for modest request rates, and a diff is two documents, so there
 * is nothing to gain from a parallel burst. Each side's value unit is
 * keyed on its own filing date, so a diff crossing 2023-01-03 (prev in
 * thousands, curr in dollars) is scaled correctly on both sides; a
 * single shared unit would misstate one side by 1000x. A non-adjacent
 * period gap is flagged in `warnings` rather than presented as a
 * quarter-over-quarter move. */
export async function fetch13FDiff(cik, { asOf, fromPeriod, toPeriod, userAgent, fetchImpl = globalThis.fetch } = {}) {
  const padded = checkFetchArgs(cik, userAgent, fetchImpl);
  const submissionsUrl = `https://data.sec.gov/submissions/CIK${padded}.json`;
  const submissions = await get(fetchImpl, submissionsUrl, userAgent, 'json');
  const { prev, curr } = select13FPair(filingsFromSubmissions(submissions), { asOf, fromPeriod, toPeriod });
  const prevTable = await fetchFilingTable(padded, prev, userAgent, fetchImpl);
  const currTable = await fetchFilingTable(padded, curr, userAgent, fetchImpl);
  const periodGapDays = Math.round(
    (Date.parse(`${curr.reportDate}T00:00:00Z`) - Date.parse(`${prev.reportDate}T00:00:00Z`)) / 86_400_000);
  const warnings = [];
  if (periodGapDays > 100 || periodGapDays < 60)
    warnings.push(`periods are ${periodGapDays} days apart, not adjacent quarters; do not present this as a quarter-over-quarter change`);
  return {
    cik: padded, manager: submissions.name ?? null,
    prev: filingSummary(prev, prevTable.valueUnit),
    curr: filingSummary(curr, currTable.valueUnit),
    periodGapDays, warnings,
    diff: diff13F(prevTable.rows, currTable.rows),
    provenance: { submissionsUrl, pinnedAsOf: asOf ?? null,
      prev: prevTable.provenance, curr: currTable.provenance,
      method: 'both periods pinned to the same asOf; latest filing within each period (amendment supersedes); value unit keyed independently on each filing date (dollars from 2023-01-03); diff is as known on asOf, not as first reported' },
  };
}

/** Fetch exactly one filing by accession number — no date pinning,
 * no amendment supersession.
 *
 * `fetch13F` answers "what was authoritative on date D?"; this answers
 * "what did THIS cited filing say?" A claim that names an accession
 * must be re-verifiable against that document even after a 13F-HR/A
 * supersedes it, so selection never substitutes a newer filing.
 * Honesty cuts both ways: if a later filing for the same period has
 * superseded this one, that is reported in `supersededBy` rather
 * than hidden, so an exact-but-stale verdict cannot be passed off
 * as current. The accession must appear in this CIK's submissions
 * and be a holdings report (13F-NT has no table; other forms are a
 * caller error) — never fetch an unverified accession/CIK pairing,
 * which could attribute one manager's book to another. Value unit
 * is keyed on this filing's date, as everywhere else. */
export async function fetch13FByAccession(cik, accession, { userAgent, fetchImpl = globalThis.fetch } = {}) {
  const padded = checkFetchArgs(cik, userAgent, fetchImpl);
  const wanted = normaliseAccession(accession);
  const submissionsUrl = `https://data.sec.gov/submissions/CIK${padded}.json`;
  const submissions = await get(fetchImpl, submissionsUrl, userAgent, 'json');
  const filings = filingsFromSubmissions(submissions);
  const filing = filings.find(f => {
    try { return f.accessionNumber && normaliseAccession(f.accessionNumber) === wanted; }
    catch { return false; }
  });
  if (!filing) throw new Error(`accession ${wanted} not found in submissions for CIK ${padded}`);
  if (filing.form !== '13F-HR' && filing.form !== '13F-HR/A')
    throw new Error(`accession ${wanted} is form ${filing.form}, not a 13F holdings report (13F-HR or 13F-HR/A)`);
  if (!DATE.test(filing.filingDate ?? ''))
    throw new Error(`accession ${wanted} has no valid filing date; cannot key value unit`);
  const later = filings
    .filter(f => f !== filing && (f.form === '13F-HR' || f.form === '13F-HR/A') &&
      f.reportDate && f.reportDate === filing.reportDate &&
      DATE.test(f.filingDate ?? '') && f.filingDate > filing.filingDate)
    .sort((a, b) => b.filingDate.localeCompare(a.filingDate) ||
      String(b.accessionNumber).localeCompare(String(a.accessionNumber)));
  const table = await fetchFilingTable(padded, filing, userAgent, fetchImpl);
  return {
    cik: padded, manager: submissions.name ?? null,
    form: filing.form, isAmendment: filing.form.endsWith('/A'),
    accessionNumber: wanted, filingDate: filing.filingDate,
    reportDate: filing.reportDate, valueUnit: table.valueUnit,
    supersededBy: later.length
      ? { form: later[0].form, accessionNumber: later[0].accessionNumber, filingDate: later[0].filingDate }
      : null,
    concentration: concentration(aggregate(table.rows)),
    provenance: { submissionsUrl, ...table.provenance, pinnedAsOf: null,
      method: 'exact accession as cited; no asOf pinning and no amendment substitution; supersededBy reports any later filing for the same period; unit by filing date (dollars from 2023-01-03)' },
  };
}
