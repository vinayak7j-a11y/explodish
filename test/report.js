// Report test (step 2.8). Run with: node test/report.js (also part of npm test)
const { spawn } = require('child_process');
const os = require('os'), path = require('path'), fs = require('fs');

const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = 'http://localhost:' + PORT;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'explodish-report-'));
const DB = path.join(tmp, 't.db');
let passed = 0, failed = 0, n = 0;
const stamp = Date.now();
function check(name, ok, detail) {
  if (ok) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}
async function api(method, url, o) {
  o = o || {};
  const headers = {};
  if (o.json !== undefined) headers['Content-Type'] = 'application/json';
  if (o.cookie) headers.Cookie = o.cookie;
  const res = await fetch(BASE + url, { method, headers, body: o.json !== undefined ? JSON.stringify(o.json) : undefined });
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: res.status, json, text, cookie: sc.length ? sc.map(c => c.split(';')[0]).join('; ') : '' };
}
const burger = {
  name: 'Report Burger', mode: 'A', basePrice: 149, category: 'Burgers', image: null,
  removalRefund: false, dietary: 'veg', jainFriendly: false,
  ingredients: [
    { id: 'b1', name: 'Bun top', included: true, mandatory: true, unitPrice: 0, maxQty: 1, allergens: [] },
    { id: 'b2', name: 'Lettuce', included: true, mandatory: false, unitPrice: 10, maxQty: 2, allergens: [] },
    { id: 'b4', name: 'Cheese slice', included: true, mandatory: false, unitPrice: 20, maxQty: 3, allergens: ['Dairy'] },
    { id: 'b5', name: 'Veg patty', included: true, mandatory: true, unitPrice: 40, maxQty: 2, allergens: [] }
  ],
  modifiers: [{ id: 'mod-spice', name: 'Spice', options: [{ label: 'Regular', priceDelta: 0 }, { label: 'Spicy', priceDelta: 0 }] }]
};
const withAddon = (dish, cid) => ({ table: '4', clientId: cid, items: [{ dishId: dish.id, dishName: dish.name, price: 169, config: [{ id: 'b1', qty: 1 }, { id: 'b2', qty: 1 }, { id: 'b4', qty: 2 }, { id: 'b5', qty: 1 }], modifierChoices: { 'mod-spice': 0 }, mods: ['+1 Cheese slice'], deltas: [{ label: '+ Cheese slice', amount: 20, noChange: false }] }] });
const plain = (dish, cid) => ({ table: '5', clientId: cid, items: [{ dishId: dish.id, dishName: dish.name, price: 149, config: [{ id: 'b1', qty: 1 }, { id: 'b2', qty: 1 }, { id: 'b4', qty: 1 }, { id: 'b5', qty: 1 }], modifierChoices: { 'mod-spice': 0 }, mods: [], deltas: [] }] });
const daysAgo = k => new Date(Date.now() - k * 86400000).toISOString();

async function run() {
  const ops = (await api('POST', '/api/ops/login', { json: { password: 'test-ops-pass' } })).cookie;
  const reg = await api('POST', '/api/auth/register', { json: { name: 'Report Cafe', email: 'r-' + stamp + '@test.dev', password: 'testpass123' } });
  const owner = reg.cookie, id = reg.json.id, slug = reg.json.slug;
  await api('POST', '/api/ops/restaurants/' + id + '/go-live', { json: {}, cookie: ops });
  const dish = (await api('POST', '/api/dishes', { json: burger, cookie: owner })).json;
  const place = async body => { const r = await api('POST', '/api/r/' + slug + '/orders', { json: body }); if (r.status !== 201) throw new Error('order failed: ' + r.status + ' ' + r.text); return r.json; };

  const A = [await place(withAddon(dish, 'rep-a-0001')), await place(withAddon(dish, 'rep-a-0002')), await place(withAddon(dish, 'rep-a-0003'))];
  await place(plain(dish, 'rep-p-0001')); await place(plain(dish, 'rep-p-0002'));
  const cancelled = await place(withAddon(dish, 'rep-c-0001'));
  await api('POST', '/api/r/' + slug + '/orders/' + cancelled.id + '/cancel');
  const pv = await api('POST', '/api/ops/restaurants/' + id + '/preview', { json: {}, cookie: ops });
  const pdish = (await api('GET', '/api/preview/' + pv.json.previewToken + '/dishes')).json[0];
  await api('POST', '/api/preview/' + pv.json.previewToken + '/orders', { json: withAddon(pdish, 'rep-t-0001') });
  await api('PUT', '/api/ops/restaurants/' + id, { json: { status: 'live' }, cookie: ops });
  const six = await place(withAddon(dish, 'rep-a-0004'));
  const eight = await place(plain(dish, 'rep-p-0003'));
  const twenty = await place(withAddon(dish, 'rep-a-0005'));
  // move three orders back in time (the order's time lives in two places in the database)
  const Database = require('better-sqlite3');
  const d = new Database(DB);
  for (const [o, k] of [[six, 6], [eight, 8], [twenty, 20]]) d.prepare("UPDATE orders SET time = ?, data = json_set(data, '$.time', ?) WHERE id = ?").run(daysAgo(k), daysAgo(k), o.id);
  d.close();

  const rep = days => api('GET', '/api/ops/restaurants/' + id + '/report' + (days === undefined ? '' : '?days=' + days), { cookie: ops });

  console.log('\nAccess');
  check('the report needs the ops login (401)', (await api('GET', '/api/ops/restaurants/' + id + '/report')).status === 401);
  check('an owner login cannot read it (401)', (await api('GET', '/api/ops/restaurants/' + id + '/report', { cookie: owner })).status === 401);
  check('an unknown restaurant gives 404', (await api('GET', '/api/ops/restaurants/nope/report', { cookie: ops })).status === 404);
  for (const bad of ['0', '91', 'x', '2.5', '-3', '1e2', '']) check('days = "' + bad + '" is refused (400)', (await rep(bad)).status === 400);

  console.log('\nLast 7 days');
  const w = (await rep()).json;
  check('the default is 7 days and counts today plus the 6 days before', w.days === 7 && w.from < w.to);
  check('orders: today\'s 5 plus the one from 6 days ago; not the 8-day-old one, not cancelled, not practice', w.orders === 6, JSON.stringify(w));
  check('sales add up (4 x 169 + 2 x 149 = 974) and the average is 162', w.revenue === 974 && w.avgOrder === 162);
  check('orders with an add-on: 4 of 6 = 67%, worth 80', w.withAddon === 4 && w.addonShare === 67 && w.addonRevenue === 80);
  check('the cancelled order is counted as cancelled, not as an order', w.cancelled === 1);
  check('the most popular add-on is listed without the plus sign', w.topAddons.length === 1 && w.topAddons[0].name === 'Cheese slice' && w.topAddons[0].count === 4, JSON.stringify(w.topAddons));

  console.log('\nOther periods');
  const one = (await rep(1)).json;
  check('1 day is today only (5 orders, 805)', one.orders === 5 && one.revenue === 805 && one.withAddon === 3);
  const m = (await rep(30)).json;
  check('30 days adds the 8-day-old and the 20-day-old orders (8 orders, 1292)', m.orders === 8 && m.revenue === 1292, JSON.stringify(m));
  check('30 days: 5 with an add-on = 63%, worth 100, average 162', m.withAddon === 5 && m.addonShare === 63 && m.addonRevenue === 100 && m.avgOrder === 162);

  console.log('\nNothing to report, and other restaurants');
  n++;
  const empty = await api('POST', '/api/auth/register', { json: { name: 'Quiet Cafe', email: 'q-' + stamp + '@test.dev', password: 'testpass123' } });
  const e = (await api('GET', '/api/ops/restaurants/' + empty.json.id + '/report', { cookie: ops })).json;
  check('a restaurant with no orders gets zeros and no percentages', e.orders === 0 && e.revenue === 0 && e.avgOrder === null && e.addonShare === null && e.topAddons.length === 0 && e.cancelled === 0);
  check('its report does not include another restaurant\'s orders', e.withAddon === 0 && e.addonRevenue === 0);

  const js = await fetch(BASE + '/ops.js').then(r => r.text());
  check('the ops screen has the Report section and the WhatsApp report', /WhatsApp: send report/.test(js) && /Last ' \+ n \+ ' days/.test(js));
}

(async () => {
  const server = spawn('node', ['server.js'], { env: { ...process.env, PORT: String(PORT), DB_FILE: DB, UPLOADS_DIR: path.join(tmp, 'up'), OPS_PASSWORD: 'test-ops-pass', REPORT_TZ: 'Asia/Kolkata' }, stdio: ['ignore', 'pipe', 'pipe'], cwd: path.join(__dirname, '..') });
  let up = false, log = '';
  server.stdout.on('data', d => { log += d; if (/running at/.test(log)) up = true; });
  server.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 60 && !up; i++) await new Promise(r => setTimeout(r, 100));
  if (!up) { console.log('FAIL  server did not start\n' + log); process.exit(1); }
  try { await run(); } catch (e) { failed++; console.log('  FAIL  test crashed: ' + e.message); }
  server.kill();
  await new Promise(r => setTimeout(r, 200));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n' + (failed === 0 ? 'PASS' : 'FAIL') + ': ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed === 0 ? 0 : 1);
})();
