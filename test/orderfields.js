// Order fields test. Run with: node test/orderfields.js (also part of npm test)
// A customer's phone may send extra fields. Only the items, the table and the retry id may be used.
const { spawn } = require('child_process');
const os = require('os'), path = require('path'), fs = require('fs');

const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = 'http://localhost:' + PORT;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'explodish-orderfields-'));
let passed = 0, failed = 0;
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
  name: 'Field Burger', mode: 'A', basePrice: 149, category: 'Burgers', image: null,
  removalRefund: false, dietary: 'veg', jainFriendly: false,
  ingredients: [
    { id: 'b1', name: 'Bun top', included: true, mandatory: true, unitPrice: 0, maxQty: 1, allergens: [] },
    { id: 'b2', name: 'Lettuce', included: true, mandatory: false, unitPrice: 10, maxQty: 2, allergens: [] },
    { id: 'b4', name: 'Cheese slice', included: true, mandatory: false, unitPrice: 20, maxQty: 3, allergens: ['Dairy'] },
    { id: 'b5', name: 'Veg patty', included: true, mandatory: true, unitPrice: 40, maxQty: 2, allergens: [] }
  ],
  modifiers: [{ id: 'mod-spice', name: 'Spice', options: [{ label: 'Regular', priceDelta: 0 }, { label: 'Spicy', priceDelta: 0 }] }]
};
const item = dish => ({ dishId: dish.id, dishName: dish.name, price: 169, config: [{ id: 'b1', qty: 1 }, { id: 'b2', qty: 1 }, { id: 'b4', qty: 2 }, { id: 'b5', qty: 1 }], modifierChoices: { 'mod-spice': 0 }, mods: ['+1 Cheese slice'], deltas: [{ label: '+ Cheese slice', amount: 20, noChange: false }] });

async function run() {
  const reg = await api('POST', '/api/auth/register', { json: { name: 'Fields Cafe', email: 'of-' + stamp + '@test.dev', password: 'testpass123' } });
  const owner = reg.cookie, slug = reg.json.slug;
  const ops = (await api('POST', '/api/ops/login', { json: { password: 'test-ops-pass' } })).cookie;
  await api('POST', '/api/ops/restaurants/' + reg.json.id + '/go-live', { json: {}, cookie: ops });
  const dish = (await api('POST', '/api/dishes', { json: burger, cookie: owner })).json;

  console.log('\nExtra fields from a phone are ignored');
  const sneaky = {
    table: '4', clientId: 'fields-try-0001', items: [item(dish)],
    test: true, number: 999, status: 'delivered', id: 'my-own-id', restaurantId: 'someone-else', time: '2000-01-01T00:00:00.000Z',
    total: 1, upsell: 5000, preparingAt: '2000-01-01', acceptedAt: '2000-01-01', paid: true, junk: 'x'
  };
  const o = await api('POST', '/api/r/' + slug + '/orders', { json: sneaky });
  check('the order is accepted (201)', o.status === 201, JSON.stringify(o.json));
  const s = o.json || {};
  check('it is NOT a test order', !s.test);
  check('the order number comes from the server (1, not 999)', s.number === 1);
  check('the status starts as new', s.status === 'new');
  check('the id and restaurant are the server\'s own', s.id !== 'my-own-id' && s.restaurantId === reg.json.id);
  check('the time is the server\'s own, not the phone\'s', Math.abs(Date.now() - new Date(s.time).getTime()) < 60000);
  check('the total and extras are worked out by the server', s.total === 169 && s.upsell === 20, JSON.stringify({ total: s.total, upsell: s.upsell }));
  check('no other made-up fields are kept', !('junk' in s) && !('paid' in s) && !('preparingAt' in s) && !('acceptedAt' in s));
  check('the items and table are kept', s.table === '4' && s.items.length === 1 && s.items[0].dishName === 'Field Burger');
  const kitchen = await api('GET', '/api/orders', { cookie: owner });
  const seen = kitchen.json.find(x => x.id === s.id);
  check('the kitchen sees a normal order, not a test', !!seen && !seen.test && seen.number === 1);

  console.log('\nOther things still work');
  const again = await api('POST', '/api/r/' + slug + '/orders', { json: sneaky });
  check('sending the same order again returns the first one (retry safety)', again.status === 200 && again.json.id === s.id);
  const t = await api('POST', '/api/r/' + slug + '/orders', { json: { table: 'bad table!!', items: [item(dish)] } });
  check('a junk table is stored as "no table"', t.status === 201 && t.json.table === null && t.json.number === 2);
  const none = await api('POST', '/api/r/' + slug + '/orders', { json: { test: true, number: 5 } });
  check('an order with no items is still refused (400)', none.status === 400);
  const pv = await api('POST', '/api/ops/restaurants/' + reg.json.id + '/preview', { json: {}, cookie: ops });
  const pdish = (await api('GET', '/api/preview/' + pv.json.previewToken + '/dishes')).json[0];
  const practice = await api('POST', '/api/preview/' + pv.json.previewToken + '/orders', { json: { table: '9', items: [item(pdish)], test: false, number: 77 } });
  check('a practice order from the private preview is still a test order, with no number', practice.status === 201 && practice.json.test === true && practice.json.table === 'TEST' && practice.json.number === null);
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
