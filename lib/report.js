// GAM ReportService: run a per-line-item daily report (Impressions, Clicks, CTR, Viewable, % Viewable).
const zlib = require('zlib');
const { call } = require('./gam');

const COLUMNS = [
  'AD_SERVER_IMPRESSIONS',
  'AD_SERVER_CLICKS',
  'AD_SERVER_ACTIVE_VIEW_VIEWABLE_IMPRESSIONS',
  'AD_SERVER_ACTIVE_VIEW_MEASURABLE_IMPRESSIONS',
];
const DIMENSIONS = ['DATE', 'LINE_ITEM_ID', 'LINE_ITEM_NAME'];

const dateXml = (tag, ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return `<${tag}><year>${y}</year><month>${m}</month><day>${d}</day></${tag}>`;
};

// Element order follows the ReportQuery xsd sequence (SOAP is strict about it).
function reportJobXml({ ids, start, end }) {
  return `<reportJob><reportQuery>`
    + DIMENSIONS.map((d) => `<dimensions>${d}</dimensions>`).join('')
    + COLUMNS.map((c) => `<columns>${c}</columns>`).join('')
    + dateXml('startDate', start) + dateXml('endDate', end)
    + `<dateRangeType>CUSTOM_DATE</dateRangeType>`
    + `<statement><query>WHERE LINE_ITEM_ID IN (${ids.join(',')})</query></statement>`
    + `<timeZoneType>PUBLISHER</timeZoneType>`
    + `</reportQuery></reportJob>`;
}

// Minimal RFC4180 CSV parser
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// CSV_DUMP headers look like "Dimension.DATE" / "Column.AD_SERVER_IMPRESSIONS"
function rowsFromCsv(text) {
  const [head, ...body] = parseCsv(text.replace(/^﻿/, ''));
  if (!head) return [];
  const key = (h) => h.replace(/^(Dimension|Column|DimensionAttribute)\./, '');
  const idx = Object.fromEntries(head.map((h, i) => [key(h), i]));
  const num = (r, k) => +(r[idx[k]] || 0) || 0;
  return body.map((r) => ({
    date: r[idx.DATE],
    lineItemId: String(r[idx.LINE_ITEM_ID]),
    lineItemName: r[idx.LINE_ITEM_NAME] || '',
    impressions: num(r, 'AD_SERVER_IMPRESSIONS'),
    clicks: num(r, 'AD_SERVER_CLICKS'),
    viewable: num(r, 'AD_SERVER_ACTIVE_VIEW_VIEWABLE_IMPRESSIONS'),
    measurable: num(r, 'AD_SERVER_ACTIVE_VIEW_MEASURABLE_IMPRESSIONS'),
  }));
}

const ratio = (a, b) => (b ? a / b : 0);
function withRates(r) {
  return { ...r, ctr: ratio(r.clicks, r.impressions), viewableRate: ratio(r.viewable, r.measurable) };
}

// Group rows by line item, add totals and rates.
function summarize(rows) {
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.lineItemId)) by.set(r.lineItemId, { lineItemId: r.lineItemId, lineItemName: r.lineItemName, days: [] });
    by.get(r.lineItemId).days.push(withRates(r));
  }
  return [...by.values()].map((g) => {
    g.days.sort((a, b) => a.date.localeCompare(b.date));
    const t = g.days.reduce((s, d) => ({ impressions: s.impressions + d.impressions, clicks: s.clicks + d.clicks,
      viewable: s.viewable + d.viewable, measurable: s.measurable + d.measurable }), { impressions: 0, clicks: 0, viewable: 0, measurable: 0 });
    g.total = withRates(t);
    return g;
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runReport({ ids, start, end, deadlineMs = 50000 }) {
  const job = await call('ReportService', 'runReportJob', reportJobXml({ ids, start, end }));
  const jobId = job && job.id;
  if (!jobId) throw new Error('runReportJob: no job id');
  const until = Date.now() + deadlineMs;
  for (let wait = 1000; ; wait = Math.min(wait * 1.5, 5000)) {
    const status = await call('ReportService', 'getReportJobStatus', `<reportJobId>${jobId}</reportJobId>`);
    if (status === 'COMPLETED') break;
    if (status === 'FAILED') throw new Error('GAM report failed');
    if (Date.now() + wait > until) throw new Error('รีพอร์ตใช้เวลานานเกินไป ลองลดช่วงวันที่หรือจำนวน line item');
    await sleep(wait);
  }
  const url = await call('ReportService', 'getReportDownloadUrlWithOptions',
    `<reportJobId>${jobId}</reportJobId><reportDownloadOptions><exportFormat>CSV_DUMP</exportFormat>`
    + `<includeReportProperties>false</includeReportProperties><includeTotalsRow>false</includeTotalsRow>`
    + `<useGzipCompression>true</useGzipCompression></reportDownloadOptions>`);
  const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
  const text = (buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf).toString('utf8');
  return summarize(rowsFromCsv(text));
}

module.exports = { runReport, reportJobXml, rowsFromCsv, summarize, parseCsv };
