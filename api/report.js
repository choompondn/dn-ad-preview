// POST { ids: [lineItemId...], start: 'YYYY-MM-DD', end: 'YYYY-MM-DD' } → per line item daily rows + totals
const { requireAuth } = require('../lib/auth');
const { runReport } = require('../lib/report');
const { creativesForLineItems } = require('../lib/creatives');

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

module.exports = async (req, res) => {
  if (!requireAuth(req, res)) return;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') { res.statusCode = 405; return res.end('{}'); }
  const body = typeof req.body === 'object' && req.body ? req.body : JSON.parse(req.body || '{}');
  const ids = [...new Set((body.ids || []).map(String).filter((x) => /^\d+$/.test(x)))].slice(0, 50);
  const { start, end } = body;
  if (!ids.length || !isDate(start) || !isDate(end) || start > end) {
    res.statusCode = 400;
    return res.end(JSON.stringify({ error: 'ต้องเลือก line item และช่วงวันที่ให้ถูกต้อง' }));
  }
  try {
    const [lineItems, creatives] = await Promise.all([
      runReport({ ids, start, end }),
      creativesForLineItems(ids, { h5Secret: process.env.MOCK_SECRET }).catch(() => ({})), // ภาพเสริม: ดึงไม่ได้ก็ยังส่งรีพอร์ต
    ]);
    res.end(JSON.stringify({ start, end, lineItems, creatives }));
  } catch (e) {
    res.statusCode = 502;
    res.end(JSON.stringify({ error: String(e.message || e) }));
  }
};
