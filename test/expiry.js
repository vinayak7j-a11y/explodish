// Plan expiry test (step 2.7). Run with: node test/expiry.js (also part of npm test)
const { spawn } = require('child_process');
const os = require('os'), path = require('path'), fs = require('fs');

const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = 'http://localhost:' + PORT;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'explodish-expiry-'));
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
  name: 'Plan Burger', mode: 'A', basePrice: 149, category: 'Burgers', image: null,
  removalRefund: false, dietary: 'veg', jainFriendly: false,
  ingredients: [
    { id: 'b1', name: 'Bun top', included: true, mandatory: true, unitPrice: 0, maxQty: 1, allergens: [] },
    { id: 'b2', name: 'Lettuce', included: true, mandatory: false, unitPrice: 10, maxQty: 2, allergens: [] },
    { id: 'b4', name: 'Cheese slice', included: true, mandatory: false, unitPrice: 20, maxQty: 3, allergens: ['Dairy'] },
    { id: 'b5', name: 'Veg patty', included: true, mandatory: true, unitPrice: 40, maxQty: 2, allergens: [] }
  ],
  modifiers: [{ id: 'mod-spice', name: 'Spice', options: [{ label: 'Regular', priceDelta: 0 }, { label: 'Spicy', priceDelta: 0 }] }]
};
const orderFor = (dish, clientId) => ({
  table: '4', clientId,
  items: [{ dishId: dish.id, dishName: dish.name, price: 169, config: [{ id: 'b1', qty: 1 }, { id: 'b2', qty: 1 }, { id: 'b4', qty: 2 }, { id: 'b5', qty: 1 }], modifierChoices: { 'mod-spice': 0 }, mods: ['+1 Cheese slice'], deltas: [{ label: '+ Cheese slice', amount: 20, noChange: false }] }]
});
const day = k => new Date(Date.now() + k * 86400000).toISOString().slice(0, 10);
const dayDiff = (a, b) => Math.abs((new Date(a + 'T00:00:00Z') - new Date(b + 'T00:00:00Z')) / 86400000);

async function run() {
  const ops = (await api('POST', '/api/ops/login', { json: { password: 'test-ops-pass' } })).cookie;
  const put = (id, json) => api('PUT', '/api/ops/restaurants/' + id, { json, cookie: ops });
  const goLive = (id, json) => api('POST', '/api/ops/restaurants/' + id + '/go-live', { json: json || {}, cookie: ops });
  n++;
  const reg = await api('POST', '/api/auth/register', { json: { name: 'Plan Cafe', email: 'x' + n + '-' + stamp + '@test.dev', password: 'testpass123', plan: 'monthly' } });
  const owner = reg.cookie, id = reg.json.id, slug = reg.json.slug;
  const dish = (await api('POST', '/api/dishes', { json: burger, cookie: owner })).json;
  const me = () => api('GET', '/api/auth/me', { cookie: owner }).then(r => r.json);
  const menu = () => api('GET', '/api/r/' + slug);
  const order = cid => api('POST', '/api/r/' + slug + '/orders', { json: orderFor(dish, cid) });

  await goLive(id, { paidUntil: day(30) });
  console.log('\nPlenty of time left');
  let m = await me();
  check('the owner sees phase live and about 30 days left', m.phase === 'live' && Math.abs(m.daysLeft - 30) <= 1, JSON.stringify(m));
  let pub = await menu();
  check('the public page is the normal one (no plain menu)', pub.status === 200 && !pub.json.plain);
  check('orders work', (await order()).status === 201);

  console.log('\nEnding soon');
  await put(id, { paidUntil: day(5) });
  m = await me();
  check('5 days left is "ending", with days left and the grace end date', m.phase === 'ending' && m.daysLeft === 5 && dayDiff(m.graceEndsOn, day(12)) <= 1, JSON.stringify(m));
  check('it works as normal while ending', !(await menu()).json.plain && (await order()).status === 201);
  await put(id, { paidUntil: day(0) });
  m = await me();
  check('the last day is still "ending" with 0 days left', m.phase === 'ending' && m.daysLeft === 0);

  console.log('\nGrace period');
  await put(id, { paidUntil: day(-1) });
  m = await me();
  check('the day after is "grace"', m.phase === 'grace' && m.daysLeft === -1, JSON.stringify(m));
  check('during grace the menu and ordering work as normal', !(await menu()).json.plain && (await order()).status === 201);
  await put(id, { paidUntil: day(-7) });
  check('7 days after is still grace', (await me()).phase === 'grace' && (await order()).status === 201);

  console.log('\nExpired: plain menu, no ordering');
  await put(id, { paidUntil: day(-8) });
  m = await me();
  check('8 days after the plan is expired', m.phase === 'expired' && m.status === 'live', JSON.stringify(m));
  pub = await menu();
  check('the public menu address still opens (QR codes do not die)', pub.status === 200 && pub.json.name === 'Plan Cafe');
  check('the page is told to show a plain menu', pub.json.plain === true);
  const dishes = await api('GET', '/api/r/' + slug + '/dishes');
  check('the dishes are still listed', dishes.status === 200 && dishes.json.length === 1 && dishes.json[0].name === 'Plan Burger');
  const refused = await order('expired-try-0001');
  check('a new order is refused (409, ordering_unavailable)', refused.status === 409 && refused.json.code === 'ordering_unavailable', JSON.stringify(refused.json));
  check('the owner can still open the kitchen list', (await api('GET', '/api/orders', { cookie: owner })).status === 200);
  const list = await api('GET', '/api/ops/restaurants', { cookie: ops });
  const row = list.json.find(r => r.id === id);
  check('the founder sees phase expired and days left in the queue', row.phase === 'expired' && row.daysLeft === -8 && row.status === 'live');

  console.log('\nRenewing');
  const renew = await goLive(id);
  check('renewing from expired starts from today (30 days for monthly)', renew.status === 200 && renew.json.status === 'live' && renew.json.phase === 'live' && dayDiff(renew.json.paidUntil, day(30)) <= 1, JSON.stringify(renew.json));
  check('the plain menu is gone and orders work again', !(await menu()).json.plain && (await order()).status === 201);
  await put(id, { paidUntil: day(10) });
  const early = await goLive(id);
  check('renewing early adds to the days already paid (10 + 30)', dayDiff(early.json.paidUntil, day(40)) <= 1, JSON.stringify(early.json));
  await put(id, { paidUntil: day(-9) });
  check('a new paid-until date by hand also renews it', (await me()).phase === 'expired');
  await put(id, { paidUntil: day(20) });
  check('and fixes it again', (await me()).phase === 'live' && !(await menu()).json.plain);

  console.log('\nOther cases');
  await put(id, { status: 'expired' });
  m = await me();
  check('setting the status to expired by hand also gives the plain menu and no orders', m.phase === 'expired' && (await menu()).json.plain === true && (await order()).status === 409);
  await goLive(id, { paidUntil: null });
  m = await me();
  check('a free pilot (no end date) never expires', m.phase === 'live' && m.daysLeft === null && !(await menu()).json.plain && (await order()).status === 201);
  n++;
  const w = await api('POST', '/api/auth/register', { json: { name: 'Waiting Cafe', email: 'x' + n + '-' + stamp + '@test.dev', password: 'testpass123' } });
  const wm = await api('GET', '/api/auth/me', { cookie: w.cookie });
  check('a restaurant that is not live yet reports its own status as the phase', wm.json.phase === 'waiting' && wm.json.daysLeft === null);
  await put(id, { paidUntil: day(-20) });
  await put(id, { status: 'live' });
  n++;
  const p = await api('POST', '/api/auth/register', { json: { name: 'Preview Plan Cafe', email: 'x' + n + '-' + stamp + '@test.dev', password: 'testpass123' } });
  await api('POST', '/api/dishes', { json: burger, cookie: p.cookie });
  const pv = await api('POST', '/api/ops/restaurants/' + p.json.id + '/preview', { json: {}, cookie: ops });
  const pdish = (await api('GET', '/api/preview/' + pv.json.previewToken + '/dishes')).json[0];
  const practice = await api('POST', '/api/preview/' + pv.json.previewToken + '/orders', { json: orderFor(pdish) });
  check('practice orders in a private preview are not affected', practice.status === 201 && practice.json.test === true);

  const js = await fetch(BASE + '/app.js').then(r => r.text());
  check('the customer script has the plain menu and the owner reminders', /renderPlainMenu/.test(js) && /Your plan ends soon/.test(js));
  const opsjs = await fetch(BASE + '/ops.js').then(r => r.text());
  check('the ops script has Needs attention, Renew and the renewal message', /Needs attention/.test(opsjs) && /Renew until this date/.test(opsjs) && /Renewal reminder/.test(opsjs));
}

(async () => {
  const server = spawn('node', ['server.js'], { env: { ...process.env, PORT: String(PORT), DB_FILE: path.join(tmp, 't.db'), UPLOADS_DIR: path.join(tmp, 'up'), OPS_PASSWORD: 'test-ops-pass' }, stdio: ['ignore', 'pipe', 'pipe'], cwd: path.join(__dirname, '..') });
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
