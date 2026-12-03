// Search line items for reports (any status, including completed), by name / advertiser / order and end-date range.
const { requireAuth } = require('../lib/auth');
const { query, byIds } = require('../lib/gam');
const { creativesForLineItems } = require('../lib/creatives');

const pql = (s) => String(s).replace(/['\\%_]/g, '').trim().slice(0, 80);
const ymd = (dt) => (dt && dt.date ? `${dt.date.year}-${String(dt.date.month).padStart(2, '0')}-${String(dt.date.day).padStart(2, '0')}` : null);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

// กลุ่มสถานะในตัวกรอง → สถานะใน GAM (เรียงตามลำดับที่แสดง)
const GROUPS = {
  completed: ['COMPLETED'],
  running: ['DELIVERING'],
  paused: ['PAUSED', 'PAUSED_INVENTORY_RELEASED'],
  upcoming: ['READY'],
};
const GROUP_ORDER = Object.keys(GROUPS);
const groupOf = (status) => GROUP_ORDER.find((g) => GROUPS[g].includes(status)) || 'running';

async function search({ q, from, to, groups }) {
  const want = (groups || []).filter((g) => GROUPS[g]);
  const statuses = (want.length ? want : ['completed']).flatMap((g) => GROUPS[g]);
  const cond = [`status IN (${statuses.map((x) => `'${x}'`).join(',')})`];
  if (isDate(from)) cond.push(`endDateTime >= '${from}T00:00:00'`);
  if (isDate(to)) cond.push(`startDateTime <= '${to}T23:59:59'`);
  const base = 'WHERE ' + cond.join(' AND ');
  const term = pql(q || '');
  const LIMIT = ' LIMIT 200';

  let lineItems;
  if (!term) {
    lineItems = await query('LineItemService', 'getLineItemsByStatement', base + LIMIT, { single: true });
  } else {
    // match line item name, order name, or advertiser name
    const [byName, companies, orders] = await Promise.all([
      query('LineItemService', 'getLineItemsByStatement', `${base} AND name LIKE '%${term}%'${LIMIT}`, { single: true }),
      query('CompanyService', 'getCompaniesByStatement', `WHERE type = 'ADVERTISER' AND name LIKE '%${term}%' LIMIT 50`, { single: true }),
      query('OrderService', 'getOrdersByStatement', `WHERE name LIKE '%${term}%' LIMIT 100`, { single: true }),
    ]);
    const orderIds = new Set(orders.map((o) => String(o.id)));
    if (companies.length) {
      const advOrders = await query('OrderService', 'getOrdersByStatement',
        `WHERE advertiserId IN (${companies.map((c) => c.id).join(',')}) LIMIT 500`, { single: true });
      advOrders.forEach((o) => orderIds.add(String(o.id)));
    }
    const viaOrders = orderIds.size
      ? await query('LineItemService', 'getLineItemsByStatement', `${base} AND orderId IN (${[...orderIds].slice(0, 400).join(',')})${LIMIT}`, { single: true })
      : [];
    const seen = new Map();
    for (const li of [...byName, ...viaOrders]) seen.set(String(li.id), li);
    lineItems = [...seen.values()];
  }

  const orders = lineItems.length ? await byIds('OrderService', 'getOrdersByStatement', lineItems.map((l) => l.orderId)) : [];
  const companies = orders.length ? await byIds('CompanyService', 'getCompaniesByStatement', orders.map((o) => o.advertiserId)) : [];
  const orderById = new Map(orders.map((o) => [String(o.id), o]));
  const coById = new Map(companies.map((c) => [String(c.id), c]));

  return lineItems.map((li) => {
    const o = orderById.get(String(li.orderId)) || {};
    const goal = li.primaryGoal || {};
    return {
      id: String(li.id),
      name: li.name,
      status: li.status,
      group: groupOf(li.status),
      start: ymd(li.startDateTime),
      end: String(li.unlimitedEndDateTime) === 'true' ? null : ymd(li.endDateTime),
      orderName: o.name || '',
      advertiser: (coById.get(String(o.advertiserId)) || {}).name || '',
      goalType: goal.unitType || '',
      goalUnits: +goal.units > 0 ? +goal.units : null,
    };
  }).sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group)
    || (b.end || '9999').localeCompare(a.end || '9999'));
}

module.exports = async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const { q = '', from = '', to = '', status = 'completed' } = req.query || {};
    const items = await search({ q, from, to, groups: String(status).split(',') });
    let creatives = {}, creativesError = null;
    if (items.length) {
      try { creatives = await creativesForLineItems(items.map((i) => i.id), { h5Secret: process.env.MOCK_SECRET }); }
      catch (e) { creativesError = String(e.message || e); } // ภาพเสริม: ดึงไม่ได้ก็ยังส่งผลค้นหา แต่บอกสาเหตุ
    }
    res.end(JSON.stringify({ items, creatives, creativesError }));
  } catch (e) {
    res.statusCode = 502;
    res.end(JSON.stringify({ error: String(e.message || e) }));
  }
};

module.exports.search = search;
module.exports.groupOf = groupOf;
