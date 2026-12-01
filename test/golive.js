// Go live test (step 2.6). Run with: node test/golive.js (also part of npm test)
const { spawn } = require('child_process');
const os = require('os'), path = require('path'), fs = require('fs');

const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = 'http://localhost:' + PORT;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'explodish-golive-'));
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
  return { status: res.status, json, text, type: res.headers.get('content-type') || '', cookie: sc.length ? sc.map(c => c.split(';')[0]).join('; ') : '' };
}
const burger = {
  name: 'Live Burger', mode: 'A', basePrice: 149, category: 'Burgers', image: null,
  removalRefund: false, dietary: 'veg', jainFriendly: false,
  ingredients: [
    { id: 'b1', name: 'Bun top', included: true, mandatory: true, unitPrice: 0, maxQty: 1, allergens: [] },
    { id: 'b2', name: 'Lettuce', included: true, mandatory: false, unitPrice: 10, maxQty: 2, allergens: [] },
    { id: 'b4', name: 'Cheese slice', included: true, mandatory: false, unitPrice: 20, maxQty: 3, allergens: ['Dairy'] },
    { id: 'b5', name: 'Veg patty', included: true, mandatory: true, unitPrice: 40, maxQty: 2, allergens: [] }
  ],
  modifiers: [{ id: 'mod-spice', name: 'Spice', options: [{ label: 'Regular', priceDelta: 0 }, { label: 'Spicy', priceDelta: 0 }] }]
};
const orderFor = dish => ({
  table: '4',
  items: [{ dishId: dish.id, dishName: dish.name, price: 169, config: [{ id: 'b1', qty: 1 }, { id: 'b2', qty: 1 }, { id: 'b4', qty: 2 }, { id: 'b5', qty: 1 }], modifierChoices: { 'mod-spice': 0 }, mods: ['+1 Cheese slice'], deltas: [{ label: '+ Cheese slice', amount: 20, noChange: false }] }]
});
const dayDiff = (a, b) => Math.abs((new Date(a + 'T00:00:00Z') - new Date(b + 'T00:00:00Z')) / 86400000);
const inDays = k => new Date(Date.now() + k * 86400000).toISOString().slice(0, 10);

async function run() {
  const signup = async extra => { n++; const r = await api('POST', '/api/auth/register', { json: { name: 'Live Cafe ' + n, email: 'g' + n + '-' + stamp + '@test.dev', password: 'testpass123', ...(extra || {}) } }); return r; };
  const ops = (await api('POST', '/api/ops/login', { json: { password: 'test-ops-pass' } })).cookie;
  const goLive = (id, json, cookie) => api('POST', '/api/ops/restaurants/' + id + '/go-live', { json: json || {}, cookie: cookie === undefined ? ops : cookie });

  const A = await signup({ plan: 'monthly' });
  const dish = (await api('POST', '/api/dishes', { json: burger, cookie: A.cookie })).json;
  const slug = A.json.slug;

  console.log('\nNot live yet: closed to the public');
  check('a new sign-up (waiting) is closed to the public', (await api('GET', '/api/r/' + slug)).status === 404 && (await api('GET', '/api/r/' + slug + '/dishes')).status === 404);
  check('the public cannot order from it', (await api('POST', '/api/r/' + slug + '/orders', { json: orderFor(dish) })).status === 404);
  check('the owner still sees their own menu', (await api('GET', '/api/r/' + slug, { cookie: A.cookie })).status === 200);
  await api('PUT', '/api/ops/restaurants/' + A.json.id, { json: { status: 'building' }, cookie: ops });
  check('a restaurant being built is closed too', (await api('GET', '/api/r/' + slug)).status === 404);
  check('the customer page itself still opens (it shows the friendly message)', (await api('GET', '/r/' + slug)).status === 200);

  console.log('\nGo live: access and dates');
  check('it needs the ops login (401)', (await goLive(A.json.id, {}, '')).status === 401);
  check('an owner login cannot do it (401)', (await goLive(A.json.id, {}, A.cookie)).status === 401);
  check('an unknown restaurant gives 404', (await goLive('nope')).status === 404);
  check('a date in the past is refused (400)', (await goLive(A.json.id, { paidUntil: '2020-01-01' })).status === 400);
  check('a date in words is refused (400)', (await goLive(A.json.id, { paidUntil: 'soon' })).status === 400);
  check('an impossible date is refused with 400, not a crash', (await goLive(A.json.id, { paidUntil: '2030-13-45' })).status === 400 && (await goLive(A.json.id, { paidUntil: '2030-02-30' })).status === 400);
  check('the same impossible date is refused in the paid-until box too (400)', (await api('PUT', '/api/ops/restaurants/' + A.json.id, { json: { paidUntil: '2030-13-45' }, cookie: ops })).status === 400);
  check('after all those refusals it is still closed', (await api('GET', '/api/r/' + slug)).status === 404);

  console.log('\nGo live: it opens');
  const g = await goLive(A.json.id);
  check('a monthly restaurant goes live for about 30 days', g.status === 200 && g.json.status === 'live' && dayDiff(g.json.paidUntil, inDays(30)) <= 1, JSON.stringify(g.json));
  check('the public menu is open', (await api('GET', '/api/r/' + slug)).status === 200 && (await api('GET', '/api/r/' + slug + '/dishes')).json.length === 1);
  const real = await api('POST', '/api/r/' + slug + '/orders', { json: orderFor(dish) });
  check('a real order works and gets order number 1', real.status === 201 && !real.json.test && real.json.number === 1, JSON.stringify(real.json));
  const me = await api('GET', '/api/auth/me', { cookie: A.cookie });
  check('the owner sees status live and the paid-until date', me.json.status === 'live' && me.json.paidUntil === g.json.paidUntil);

  const B = await signup({ plan: 'yearly' });
  const gb = await goLive(B.json.id);
  check('a yearly restaurant goes live for about 365 days', gb.status === 200 && dayDiff(gb.json.paidUntil, inDays(365)) <= 1, JSON.stringify(gb.json));
  const C = await signup();
  const gc = await goLive(C.json.id);
  check('with no plan it defaults to about 30 days', gc.status === 200 && dayDiff(gc.json.paidUntil, inDays(30)) <= 1);
  const gc2 = await goLive(C.json.id, { paidUntil: '2030-01-31' });
  check('the founder can choose the date (and extend a live restaurant)', gc2.status === 200 && gc2.json.paidUntil === '2030-01-31' && gc2.json.status === 'live');
  const D = await signup();
  const gd = await goLive(D.json.id, { paidUntil: null });
  check('a free pilot goes live with no end date', gd.status === 200 && gd.json.status === 'live' && gd.json.paidUntil === null && (await api('GET', '/api/r/' + D.json.slug)).status === 200);

  console.log('\nPreview, then live');
  const E = await signup();
  const pv = await api('POST', '/api/ops/restaurants/' + E.json.id + '/preview', { json: {}, cookie: ops });
  const token = pv.json.previewToken;
  const meE = await api('GET', '/api/auth/me', { cookie: E.cookie });
  check('in preview the owner sees when it ends, but never the secret', meE.json.status === 'preview' && !!meE.json.previewUntil && !/previewToken|[a-f0-9]{24}/.test(meE.text.replace(E.json.id, '')));
  check('in preview the link works and the public address is closed', (await api('GET', '/api/preview/' + token)).status === 200 && (await api('GET', '/api/r/' + E.json.slug)).status === 404);
  await goLive(E.json.id);
  check('going live opens the public address and closes the preview link', (await api('GET', '/api/r/' + E.json.slug)).status === 200 && (await api('GET', '/api/preview/' + token)).status === 404);

  console.log('\nExpired stays open for now');
  await api('PUT', '/api/ops/restaurants/' + A.json.id, { json: { status: 'expired' }, cookie: ops });
  check('an expired restaurant keeps its public menu until step 2.7', (await api('GET', '/api/r/' + slug)).status === 200);

  const js = await fetch(BASE + '/app.js').then(r => r.text());
  check('the owner tools have the status card and the QR notice', /statusCardHtml/.test(js) && /qrClosedNoticeHtml/.test(js));
  const opsjs = await fetch(BASE + '/ops.js').then(r => r.text());
  check('the ops screen has Go live and the "You are live" message', /Go live until this date/.test(opsjs) && /You are live/.test(opsjs));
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
