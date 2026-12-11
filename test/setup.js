// Setup checklist test (step 2.9). Run with: node test/setup.js (also part of npm test)
const { spawn } = require('child_process');
const os = require('os'), path = require('path'), fs = require('fs');

const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = 'http://localhost:' + PORT;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'explodish-setup-'));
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
const dish = (name, extra) => ({
  name, mode: 'A', basePrice: 99, category: 'Burgers', image: null, removalRefund: false, dietary: 'veg', jainFriendly: false,
  ingredients: [{ id: 'b1', name: 'Bun top', included: true, mandatory: true, unitPrice: 0, maxQty: 1, allergens: [] }], modifiers: [], ...(extra || {})
});

async function run() {
  const ops = (await api('POST', '/api/ops/login', { json: { password: 'test-ops-pass' } })).cookie;
  const signup = async () => { n++; return api('POST', '/api/auth/register', { json: { name: 'Setup Cafe ' + n, email: 's' + n + '-' + stamp + '@test.dev', password: 'testpass123' } }); };
  const A = await signup();
  const setup = cookie => api('GET', '/api/setup', { cookie });

  console.log('\nAccess');
  check('the checklist data needs a login (401)', (await api('GET', '/api/setup')).status === 401);
  check('the ops login cannot read it (401)', (await setup(ops)).status === 401);

  console.log('\nA brand new restaurant');
  let s = (await setup(A.cookie)).json;
  check('nothing is done yet', s.dishes === 0 && s.needsReview === 0 && s.alertsOn === false && s.testOrderSent === false && s.live === false, JSON.stringify(s));

  console.log('\nMenu and ingredients');
  const d1 = (await api('POST', '/api/dishes', { json: dish('One'), cookie: A.cookie })).json;
  await api('POST', '/api/dishes', { json: dish('Two'), cookie: A.cookie });
  const d3 = (await api('POST', '/api/dishes', { json: dish('Three', { needsReview: true }), cookie: A.cookie })).json;
  s = (await setup(A.cookie)).json;
  check('3 dishes are counted, one needs its ingredients checked', s.dishes === 3 && s.needsReview === 1, JSON.stringify(s));
  const fixed = await api('PUT', '/api/dishes/' + d3.id, { json: { ...dish('Three'), needsReview: false }, cookie: A.cookie });
  s = (await setup(A.cookie)).json;
  check('after marking it checked, nothing needs review', fixed.status === 200 && s.needsReview === 0, JSON.stringify({ status: fixed.status, s }));

  console.log('\nKitchen alerts');
  const Database = require('better-sqlite3');
  const db = new Database(DB);
  db.prepare('INSERT INTO telegram_links (restaurant_id, chat_id, linked_at) VALUES (?, ?, ?)').run(A.json.id, '12345', new Date().toISOString());
  s = (await setup(A.cookie)).json;
  check('a connected Telegram counts as alerts on', s.alertsOn === true);
  db.prepare('DELETE FROM telegram_links WHERE restaurant_id = ?').run(A.json.id);
  check('disconnecting turns it off again', (await setup(A.cookie)).json.alertsOn === false);
  db.prepare('INSERT INTO push_subscriptions (restaurant_id, endpoint, p256dh, auth, label, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(A.json.id, 'https://push.example.test/abc', 'k', 'a', 'Test phone', new Date().toISOString());
  check('a lock-screen notification device also counts', (await setup(A.cookie)).json.alertsOn === true);
  db.close();

  console.log('\nTest order and going live');
  check('no test order yet', (await setup(A.cookie)).json.testOrderSent === false);
  const t = await api('POST', '/api/orders/test', { json: {}, cookie: A.cookie });
  check('after sending a test order it is ticked', t.status === 201 && (await setup(A.cookie)).json.testOrderSent === true);
  check('not live while waiting', (await setup(A.cookie)).json.live === false);
  await api('POST', '/api/ops/restaurants/' + A.json.id + '/go-live', { json: {}, cookie: ops });
  check('live once the founder opens it', (await setup(A.cookie)).json.live === true);
  await api('PUT', '/api/ops/restaurants/' + A.json.id, { json: { status: 'expired' }, cookie: ops });
  check('still ticked if the plan later expires (it was live)', (await setup(A.cookie)).json.live === true);

  console.log('\nOther restaurants are not mixed in');
  const B = await signup();
  s = (await setup(B.cookie)).json;
  check('a second restaurant starts from nothing', s.dishes === 0 && s.alertsOn === false && s.testOrderSent === false && s.live === false);

  const js = await fetch(BASE + '/app.js').then(r => r.text());
  check('the owner tools have the checklist', /Get ready for your first customers/.test(js) && /loadSetupCard/.test(js));
}

(async () => {
  const server = spawn('node', ['server.js'], { env: { ...process.env, PORT: String(PORT), DB_FILE: DB, UPLOADS_DIR: path.join(tmp, 'up'), OPS_PASSWORD: 'test-ops-pass' }, stdio: ['ignore', 'pipe', 'pipe'], cwd: path.join(__dirname, '..') });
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
