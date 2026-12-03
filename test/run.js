// node test/run.js — zero-dependency tests
const assert = require('assert');
const { execFileSync } = require('child_process');
const path = require('path');
const zlib = require('zlib');
const { signToken, verifyToken } = require('../lib/sign');
const { parse, arr } = require('../lib/xml');
const { buildItems, todayBangkok } = require('../lib/creatives');
const { readZip, entryHtml } = require('../lib/zip');
const { clean } = require('../api/sign');

let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('token round-trip + tamper + expiry', () => {
  const tok = signToken('s3cret', { exp: Math.floor(Date.now() / 1000) + 60, i: [{ s: 'sticky' }] });
  assert.deepStrictEqual(verifyToken('s3cret', tok).i, [{ s: 'sticky' }]);
  assert.strictEqual(verifyToken('wrong', tok), null);
  assert.strictEqual(verifyToken('s3cret', tok.slice(0, -2) + 'xx'), null);
  assert.strictEqual(verifyToken('s3cret', signToken('s3cret', { exp: 1 })), null);
});

t('PHP plugin accepts token signed by Node, rejects bad one', () => {
  const items = [{ s: 'leaderboard', t: 'img', w: 970, h: 250, u: 'https://tpc.googlesyndication.com/x.jpg', c: 'https://ex.com/' },
                 { s: 'bogus', t: 'img', w: 1, h: 1, u: 'https://x/y' }];
  const tok = signToken('k', { exp: Math.floor(Date.now() / 1000) + 60, i: items });
  const php = `
    define('ABSPATH', '/'); define('DN_AD_PREVIEW_SECRET', 'k');
    function add_action(){} function wp_unslash($s){return $s;} function esc_url_raw($u){return $u;}
    require '${path.join(__dirname, '../wp/dn-ad-preview.php')}';
    $_GET['dn_mock'] = $argv[1];
    echo json_encode(dn_ad_preview_items());`;
  const out = JSON.parse(execFileSync('php', ['-r', php, '--', tok]).toString());
  assert.deepStrictEqual(Object.keys(out), ['div-ads-leaderboard']);
  assert.strictEqual(out['div-ads-leaderboard'].w, 970);
  const bad = execFileSync('php', ['-r', php, '--', tok + 'x']).toString();
  assert.strictEqual(bad, 'null');
});

t('xml parser: namespaces, arrays, xsi:type', () => {
  const x = `<soap:Envelope xmlns:soap="s"><soap:Body><getCreativesByStatementResponse xmlns="ns"><rval>
    <totalResultSetSize>2</totalResultSetSize>
    <results xsi:type="ImageCreative" xmlns:xsi="x"><id>1</id><name>A &amp; B</name><size><width>970</width><height>250</height></size><primaryImageAsset><assetUrl>https://i/1.jpg</assetUrl></primaryImageAsset></results>
    <results xsi:type="Html5Creative"><id>2</id><name>H</name></results>
  </rval></getCreativesByStatementResponse></soap:Body></soap:Envelope>`;
  const rv = parse(x).Envelope.Body.getCreativesByStatementResponse.rval;
  const r = arr(rv.results);
  assert.strictEqual(r.length, 2);
  assert.strictEqual(r[0]._type, 'ImageCreative');
  assert.strictEqual(r[0].name, 'A & B');
  assert.strictEqual(r[0].size.width, '970');
  assert.strictEqual(r[1]._type, 'Html5Creative');
});

t('buildItems: slot by ad unit ID, date filter, guessed slot, categories', () => {
  const today = '2026-11-11';
  const d = (y, m, dd) => ({ date: { year: y, month: m, day: dd } });
  const items = buildItems({
    today, h5Secret: 'k',
    lineItems: [
      { id: '10', orderId: '5', name: 'LI LB', status: 'DELIVERING', startDateTime: d(2026, 11, 1), endDateTime: d(2026, 11, 30),
        targeting: { inventoryTargeting: { targetedAdUnits: [{ adUnitId: '90751040' }, { adUnitId: '23196688839' }] },
                     customTargeting: { children: { children: { keyId: '1', valueIds: '9', _x: 'crime' } } } } },
      { id: '11', orderId: '5', name: 'LI parent', status: 'DELIVERING', startDateTime: d(2026, 11, 1), endDateTime: d(2026, 11, 30),
        targeting: { inventoryTargeting: { targetedAdUnits: { adUnitId: '999' } } } },
      { id: '12', orderId: '5', name: 'LI soon', status: 'READY', startDateTime: d(2026, 12, 1), endDateTime: d(2026, 12, 30), targeting: {} },
      { id: '13', orderId: '5', name: 'LI far', status: 'READY', startDateTime: d(2027, 2, 1), endDateTime: d(2027, 2, 28), targeting: {} },
    ],
    licas: [{ lineItemId: '10', creativeId: '100' }, { lineItemId: '11', creativeId: '101' }, { lineItemId: '12', creativeId: '100' }, { lineItemId: '13', creativeId: '100' }],
    creatives: [
      { id: '100', name: 'Banner', _type: 'ImageCreative', size: { width: '970', height: '250' }, primaryImageAsset: { assetUrl: 'https://i/1.jpg' }, destinationUrl: 'https://c' },
      { id: '101', name: 'Rect', _type: 'Html5Creative', size: { width: '300', height: '250' }, html5Asset: { assetUrl: 'https://z' } },
    ],
    orders: [{ id: '5', name: 'Order', advertiserId: '7' }],
    companies: [{ id: '7', name: 'ลูกค้า A' }],
  });
  assert.strictEqual(items.length, 3); // far-future (>30 days) dropped
  assert.strictEqual(items.find((i) => i.lineItemId === '12').upcoming, true);
  assert.strictEqual(items.find((i) => i.lineItemId === '10').upcoming, false);
  const lb = items.find((i) => i.lineItemId === '10');
  assert.deepStrictEqual(lb.slots, ['leaderboard', 'postarticle']);
  assert.strictEqual(lb.slotGuessed, false);
  assert.deepStrictEqual(lb.categories, ['crime']);
  assert.strictEqual(lb.advertiser, 'ลูกค้า A');
  const h5 = items.find((i) => i.lineItemId === '11');
  assert.strictEqual(h5.type, 'html5');
  assert.deepStrictEqual(h5.slots, ['sticky']);
  assert.strictEqual(h5.slotGuessed, true);
  assert.match(h5.url, /^\/h5\/101\/[\w-]{22}\/$/);
});

t('todayBangkok uses UTC+7', () => {
  assert.strictEqual(todayBangkok(new Date('2026-11-10T17:30:00Z')), '2026-11-11');
});

t('sign.clean: one per slot, https only, html5 made absolute', () => {
  const out = clean([
    { slot: 'sticky', type: 'img', url: 'https://a/1.jpg', w: 300, h: 250, clickUrl: 'javascript:alert(1)' },
    { slot: 'sticky', type: 'img', url: 'https://a/2.jpg' },
    { slot: 'leaderboard', type: 'img', url: 'http://insecure' },
    { slot: 'postarticle', type: 'html5', url: '/h5/1/abc/' },
  ], 'https://app.vercel.app');
  assert.deepStrictEqual(out.map((o) => o.s), ['sticky', 'postarticle']);
  assert.strictEqual(out[0].c, '');
  assert.strictEqual(out[1].u, 'https://app.vercel.app/h5/1/abc/');
});

t('zip reader: deflate + stored, entry html', () => {
  // build a tiny zip by hand
  const files = [['banner/index.html', Buffer.from('<html>hi</html>'), 8], ['banner/a.js', Buffer.from('x=1'), 0]];
  const locals = [], centrals = []; let off = 0;
  for (const [name, raw, method] of files) {
    const data = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const nb = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(method, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, data); centrals.push(ch, nb); off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  const z = readZip(Buffer.concat([...locals, cd, e]));
  assert.strictEqual(entryHtml(z.names), 'banner/index.html');
  assert.strictEqual(z.get('banner/index.html').toString(), '<html>hi</html>');
  assert.strictEqual(z.get('banner/a.js').toString(), 'x=1');
});

t('report: SOAP query order + CSV_DUMP parse + totals', () => {
  const { reportJobXml, rowsFromCsv, summarize } = require('../lib/report');
  const x = reportJobXml({ ids: ['1', '2'], start: '2026-11-01', end: '2026-11-30' });
  const order = ['<dimensions>', '<columns>', '<startDate>', '<endDate>', '<dateRangeType>', '<statement>', '<timeZoneType>'].map((k) => x.indexOf(k));
  assert.deepStrictEqual(order, [...order].sort((a, b) => a - b));
  assert.match(x, /<startDate><year>2026<\/year><month>11<\/month><day>1<\/day><\/startDate>/);
  const csv = 'Dimension.DATE,Dimension.LINE_ITEM_ID,Dimension.LINE_ITEM_NAME,Column.AD_SERVER_IMPRESSIONS,Column.AD_SERVER_CLICKS,Column.AD_SERVER_ACTIVE_VIEW_VIEWABLE_IMPRESSIONS,Column.AD_SERVER_ACTIVE_VIEW_MEASURABLE_IMPRESSIONS\n'
    + '2026-11-02,1,"แคมเปญ ""A""",1000,5,600,900\n2026-11-01,1,"แคมเปญ ""A""",3000,10,1800,2700\n2026-11-01,2,B,50,0,0,0\n';
  const g = summarize(rowsFromCsv(csv));
  const a = g.find((x) => x.lineItemId === '1');
  assert.strictEqual(a.lineItemName, 'แคมเปญ "A"');
  assert.deepStrictEqual(a.days.map((d) => d.date), ['2026-11-01', '2026-11-02']);
  assert.strictEqual(a.total.impressions, 4000);
  assert.strictEqual(a.total.ctr, 15 / 4000);
  assert.strictEqual(a.total.viewableRate, 2400 / 3600);
  assert.strictEqual(g.find((x) => x.lineItemId === '2').total.viewableRate, 0);
});

(async () => {
  // end-to-end runReport with a stubbed network (OAuth → runReportJob → status → download gz)
  const { generateKeyPairSync } = require('crypto');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.GAM_KEY = JSON.stringify({ client_email: 'sa@x.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  process.env.GAM_NETWORK = '123';
  const calls = []; let polls = 0;
  const env = (m, inner) => `<?xml version="1.0"?><soap:Envelope xmlns:soap="s"><soap:Body><${m}Response xmlns="ns">${inner}</${m}Response></soap:Body></soap:Envelope>`;
  global.fetch = async (url, opts = {}) => {
    const body = String(opts.body || '');
    const m = (body.match(/<soapenv:Body><(\w+)>/) || [])[1];
    calls.push(m || url);
    const text = (t) => ({ ok: true, status: 200, text: async () => t });
    if (url.includes('oauth2')) return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
    if (m === 'runReportJob') { assert.match(body, /LINE_ITEM_ID IN \(9\)/); return text(env(m, '<rval><id>77</id></rval>')); }
    if (m === 'getReportJobStatus') return text(env(m, `<rval>${++polls < 2 ? 'IN_PROGRESS' : 'COMPLETED'}</rval>`));
    if (m === 'getReportDownloadUrlWithOptions') return text(env(m, '<rval>https://dl/report.csv.gz</rval>'));
    if (url === 'https://dl/report.csv.gz') {
      const gz = zlib.gzipSync('Dimension.DATE,Dimension.LINE_ITEM_ID,Dimension.LINE_ITEM_NAME,Column.AD_SERVER_IMPRESSIONS,Column.AD_SERVER_CLICKS,Column.AD_SERVER_ACTIVE_VIEW_VIEWABLE_IMPRESSIONS,Column.AD_SERVER_ACTIVE_VIEW_MEASURABLE_IMPRESSIONS\n2026-11-01,9,X,100,1,50,80\n');
      return { ok: true, arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.length) };
    }
    throw new Error('unexpected ' + url);
  };
  const { runReport } = require('../lib/report');
  const out = await runReport({ ids: ['9'], start: '2026-11-01', end: '2026-11-01' });
  assert.strictEqual(out[0].total.impressions, 100);
  assert.deepStrictEqual(calls.filter((c) => !String(c).startsWith('http')), ['runReportJob', 'getReportJobStatus', 'getReportJobStatus', 'getReportDownloadUrlWithOptions']);
  n++; console.log('ok - runReport end-to-end with stubbed GAM');
  // lineitems: status filter → PQL, and group ordering จบแล้ว → กำลังวิ่ง → หยุดชั่วคราว
  {
    const gam = require('../lib/gam');
    const seen = [];
    const d = (day) => ({ date: { year: 2026, month: 11, day } });
    gam.query = async (svc, m, where) => {
      seen.push(where);
      if (svc === 'LineItemService') return [
        { id: '1', orderId: '5', name: 'P', status: 'PAUSED', startDateTime: d(1), endDateTime: d(30) },
        { id: '2', orderId: '5', name: 'R', status: 'DELIVERING', startDateTime: d(1), endDateTime: d(30) },
        { id: '3', orderId: '5', name: 'C1', status: 'COMPLETED', startDateTime: d(1), endDateTime: d(10) },
        { id: '4', orderId: '5', name: 'C2', status: 'COMPLETED', startDateTime: d(1), endDateTime: d(20) },
      ];
      return [];
    };
    gam.byIds = async () => [];
    delete require.cache[require.resolve('../api/lineitems')];
    const { search } = require('../api/lineitems');
    const out = await search({ q: '', groups: ['paused', 'running', 'completed'] });
    assert.deepStrictEqual(out.map((x) => x.name), ['C2', 'C1', 'R', 'P']);
    seen.length = 0; await search({ q: '' });
    assert.match(seen[0], /status IN \('COMPLETED'\)/);
    seen.length = 0; await search({ q: '', groups: ['running', 'bogus'] });
    assert.match(seen[0], /status IN \('DELIVERING'\)/);
    seen.length = 0; await search({ q: '', groups: ['upcoming'] });
    assert.match(seen[0], /status IN \('READY'\)/);
    n++; console.log('ok - lineitems status filter + group order');
  }
  // creativesForLineItems: groups creatives by line item, html5 signed url, inactive flag
  {
    const gam = require('../lib/gam');
    gam.query = async (svc, m, where) => {
      assert.match(where, /^WHERE lineItemId IN \(1,2\)/); assert.doesNotMatch(where, /DELETED/);
      return [{ lineItemId: '1', creativeId: '10', status: 'ACTIVE' }, { lineItemId: '1', creativeId: '11', status: 'INACTIVE' }, { lineItemId: '2', creativeId: '10', status: 'ACTIVE' }, { lineItemId: '2', creativeId: '11', status: 'DELETED' }];
    };
    gam.byIds = async () => [
      { id: '10', name: 'Img', _type: 'ImageCreative', size: { width: '970', height: '250' }, primaryImageAsset: { assetUrl: 'https://i/10.jpg' } },
      { id: '11', name: 'H5', _type: 'Html5Creative', size: { width: '300', height: '250' } },
    ];
    delete require.cache[require.resolve('../lib/creatives')];
    const { creativesForLineItems } = require('../lib/creatives');
    const out = await creativesForLineItems(['1', '2'], { h5Secret: 'k' });
    assert.deepStrictEqual(out['1'].map((c) => [c.id, c.type, c.active]), [['10', 'img', true], ['11', 'html5', false]]);
    assert.match(out['1'][1].url, /^\/h5\/11\/[\w-]{22}\/$/);
    assert.strictEqual(out['2'][0].url, 'https://i/10.jpg');
    assert.strictEqual(out['2'].length, 1); // deleted association skipped
    n++; console.log('ok - creativesForLineItems');
  }
  console.log(`\n${n} tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
