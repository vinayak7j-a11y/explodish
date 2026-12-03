// Password change, founder reset and payment log test (step 2.3c). Run with: node test/account.js (also part of npm test)
const { spawn } = require('child_process');
const os = require('os'), path = require('path'), fs = require('fs');

const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = 'http://localhost:' + PORT;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'explodish-account-'));
const DB = path.join(tmp, 't.db');
let passed = 0, failed = 0, n = 0, ipCounter = 0;
const stamp = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
function check(name, ok, detail) {
  if (ok) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : '')); }
}
async function api(method, url, o) {
  o = o || {};
  const headers = { 'X-Forwarded-For': '10.7.' + Math.floor(++ipCounter / 250) + '.' + (ipCounter % 250 + 1) }; // a different address each time, so the login limiter does not get in the way of this test
  if (o.json !== undefined) headers['Content-Type'] = 'application/json';
  if (o.cookie) headers.Cookie = o.cookie;
  const res = await fetch(BASE + url, { method, headers, body: o.json !== undefined ? JSON.stringify(o.json) : undefined });
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: res.status, json, text, cache: res.headers.get('cache-control') || '', cookie: sc.length ? sc.map(c => c.split(';')[0]).join('; ') : '' };
}
const today = () => new Date().toISOString().slice(0, 10);

async function run() {
  const ops = (await api('POST', '/api/ops/login', { json: { password: 'test-ops-pass' } })).cookie;
  const signup = async () => { n++; const email = 'a' + n + '-' + stamp + '@test.dev'; const r = await api('POST', '/api/auth/register', { json: { name: 'Account Cafe ' + n, email, password: 'firstpass123' } }); return { ...r, email, id: r.json.id }; };
  const login = (email, password) => api('POST', '/api/auth/login', { json: { email, password } });

  console.log('\nOwner changes their own password');
  const A = await signup();
  check('changing it needs a login (401)', (await api('POST', '/api/auth/change-password', { json: { currentPassword: 'firstpass123', newPassword: 'secondpass456' } })).status === 401);
  check('the ops login cannot change an owner password (401)', (await api('POST', '/api/auth/change-password', { json: { currentPassword: 'firstpass123', newPassword: 'secondpass456' }, cookie: ops })).status === 401);
  const cp = (cookie, cur, nw) => api('POST', '/api/auth/change-password', { json: { currentPassword: cur, newPassword: nw }, cookie });
  check('a wrong current password is refused (400)', (await cp(A.cookie, 'wrongpass123', 'secondpass456')).status === 400);
  check('a new password under 8 characters is refused (400)', (await cp(A.cookie, 'firstpass123', 'short')).status === 400);
  check('a new password over 72 characters is refused (400)', (await cp(A.cookie, 'firstpass123', 'x'.repeat(73))).status === 400);
  check('the same password again is refused (400)', (await cp(A.cookie, 'firstpass123', 'firstpass123')).status === 400);
  check('missing or non-text fields are refused (400)', (await api('POST', '/api/auth/change-password', { json: { currentPassword: 'firstpass123' }, cookie: A.cookie })).status === 400 && (await api('POST', '/api/auth/change-password', { json: { currentPassword: 1, newPassword: 2 }, cookie: A.cookie })).status === 400);
  check('after all those refusals the old password still works', (await login(A.email, 'firstpass123')).status === 200);

  await sleep(1100);
  const second = await login(A.email, 'firstpass123'); // a second login on another "device"
  await sleep(1100); // logins made in the very same second as the change are not signed out, so leave a gap
  const change = await cp(second.cookie, 'firstpass123', 'secondpass456');
  check('the right current password changes it (200)', change.status === 200 && change.json.ok === true);
  check('the old password no longer works and the new one does', (await login(A.email, 'firstpass123')).status === 401 && (await login(A.email, 'secondpass456')).status === 200);
  check('this login carries on', (await api('GET', '/api/auth/me', { cookie: change.cookie })).status === 200);
  check('every other login made earlier is signed out (401)', (await api('GET', '/api/auth/me', { cookie: A.cookie })).status === 401 && (await api('GET', '/api/auth/me', { cookie: second.cookie })).status === 401);

  console.log('\nFounder resets a password');
  const B = await signup();
  const bOld = (await login(B.email, 'firstpass123')).cookie;
  check('resetting needs the ops login (401)', (await api('POST', '/api/ops/restaurants/' + B.id + '/reset-password')).status === 401 && (await api('POST', '/api/ops/restaurants/' + B.id + '/reset-password', { cookie: B.cookie })).status === 401);
  check('an unknown restaurant gives 404', (await api('POST', '/api/ops/restaurants/nope/reset-password', { cookie: ops })).status === 404);
  await sleep(1100);
  const r1 = await api('POST', '/api/ops/restaurants/' + B.id + '/reset-password', { cookie: ops });
  const temp = r1.json && r1.json.tempPassword;
  check('a temporary password is made: two groups of 5 easy letters and digits', r1.status === 200 && /^[abcdefghjkmnpqrstuvwxyz2-9]{5}-[abcdefghjkmnpqrstuvwxyz2-9]{5}$/.test(temp), String(temp));
  check('the answer is never stored by the browser', /no-store/.test(r1.cache));
  const r2 = await api('POST', '/api/ops/restaurants/' + B.id + '/reset-password', { cookie: ops });
  check('every reset gives a different password', r2.json.tempPassword !== temp);
  const temp2 = r2.json.tempPassword;
  check('the previous temporary password and the old password no longer work', (await login(B.email, temp)).status === 401 && (await login(B.email, 'firstpass123')).status === 401);
  const tl = await login(B.email, temp2);
  check('the latest temporary password logs in and is marked "must change"', tl.status === 200 && tl.json.mustChangePassword === true, JSON.stringify(tl.json));
  check('logins made before the reset are signed out', (await api('GET', '/api/auth/me', { cookie: bOld })).status === 401 && (await api('GET', '/api/auth/me', { cookie: B.cookie })).status === 401);
  check('the dashboard tells the owner a new password is needed', (await api('GET', '/api/auth/me', { cookie: tl.cookie })).json.mustChangePassword === true);
  const Database = require('better-sqlite3');
  const d = new Database(DB, { readonly: true });
  const row = d.prepare('SELECT password_hash FROM restaurants WHERE id = ?').get(B.id);
  d.close();
  check('the temporary password is stored only as a hash', /^\$2[aby]\$/.test(row.password_hash) && !row.password_hash.includes(temp2));
  const chosen = await cp(tl.cookie, temp2, 'ownchosen789');
  check('the owner chooses their own password and the flag clears', chosen.status === 200 && (await login(B.email, 'ownchosen789')).json.mustChangePassword === false);
  check('the temporary password stops working once replaced', (await login(B.email, temp2)).status === 401);

  console.log('\nFounder view cannot change the owner password');
  const C = await signup();
  const open = await api('POST', '/api/ops/restaurants/' + C.id + '/open-as-owner', { cookie: ops });
  const fv = await cp(open.cookie, 'firstpass123', 'founderchose123');
  check('a founder session is refused (403)', fv.status === 403);
  check('and the owner password is unchanged', (await login(C.email, 'firstpass123')).status === 200);

  console.log('\nPayment log');
  const pay = (id, json, cookie) => api('POST', '/api/ops/restaurants/' + id + '/payments', { json, cookie: cookie === undefined ? ops : cookie });
  check('recording needs the ops login (401)', (await pay(C.id, { amount: 500 }, '')).status === 401 && (await pay(C.id, { amount: 500 }, C.cookie)).status === 401);
  check('an owner cannot read the payments (401)', (await api('GET', '/api/ops/restaurants/' + C.id + '/payments', { cookie: C.cookie })).status === 401);
  check('an unknown restaurant gives 404', (await pay('nope', { amount: 500 })).status === 404);
  for (const bad of [0, -5, 1.5, 'abc', null, 1000001, undefined]) {
    check('amount ' + JSON.stringify(bad) + ' is refused (400)', (await pay(C.id, { amount: bad })).status === 400);
  }
  check('an impossible date is refused (400)', (await pay(C.id, { amount: 500, paidOn: '2026-13-45' })).status === 400);
  check('a date in the future is refused (400)', (await pay(C.id, { amount: 500, paidOn: '2099-01-01' })).status === 400);
  check('an unknown method is refused (400)', (await pay(C.id, { amount: 500, method: 'crypto' })).status === 400);
  check('a note that is too long or not text is refused (400)', (await pay(C.id, { amount: 500, note: 'x'.repeat(201) })).status === 400 && (await pay(C.id, { amount: 500, note: { a: 1 } })).status === 400);
  check('nothing was recorded by all those refusals', (await api('GET', '/api/ops/restaurants/' + C.id + '/payments', { cookie: ops })).json.length === 0);

  const p1 = await pay(C.id, { amount: 499, paidOn: '2026-11-28', method: 'upi', note: 'November plan' });
  check('a payment is recorded (201) with a running total', p1.status === 201 && p1.json.amount === 499 && p1.json.paymentsTotal === 499 && p1.json.paymentsCount === 1 && p1.json.lastPaymentOn === '2026-11-28', JSON.stringify(p1.json));
  const p2 = await pay(C.id, { amount: 1500 });
  check('date and method default to today and UPI', p2.status === 201 && p2.json.paidOn === today() && p2.json.method === 'upi' && p2.json.paymentsTotal === 1999 && p2.json.lastPaymentOn === today());
  const list = await api('GET', '/api/ops/restaurants/' + C.id + '/payments', { cookie: ops });
  check('the list shows both, newest first', list.json.length === 2 && list.json[0].amount === 1500 && list.json[1].note === 'November plan');
  const queue = await api('GET', '/api/ops/restaurants', { cookie: ops });
  const qrow = queue.json.find(r => r.id === C.id), arow = queue.json.find(r => r.id === A.id);
  check('the queue shows each restaurant\'s total and last payment date', qrow.paymentsTotal === 1999 && qrow.paymentsCount === 2 && arow.paymentsTotal === 0 && arow.lastPaymentOn === null);
  const sum = await api('GET', '/api/ops/summary', { cookie: ops });
  check('the month summary counts this month only', sum.json.month === today().slice(0, 7) && sum.json.monthTotal === 1500 && sum.json.monthCount === 1 && sum.json.allTime === 1999, JSON.stringify(sum.json));
  check('the summary needs the ops login (401)', (await api('GET', '/api/ops/summary')).status === 401);
  check('an owner never sees payment data in their own details', !/payments|paymentsTotal/.test((await api('GET', '/api/auth/me', { cookie: C.cookie })).text));

  const other = await signup();
  check('another restaurant cannot delete this payment (404)', (await api('DELETE', '/api/ops/restaurants/' + other.id + '/payments/' + p1.json.id, { cookie: ops })).status === 404);
  check('deleting needs the ops login (401)', (await api('DELETE', '/api/ops/restaurants/' + C.id + '/payments/' + p1.json.id)).status === 401);
  const del = await api('DELETE', '/api/ops/restaurants/' + C.id + '/payments/' + p1.json.id, { cookie: ops });
  check('a payment record can be deleted and the totals follow', del.status === 200 && del.json.paymentsTotal === 1500 && del.json.paymentsCount === 1);
  check('deleting it again says not found (404)', (await api('DELETE', '/api/ops/restaurants/' + C.id + '/payments/' + p1.json.id, { cookie: ops })).status === 404);

  const js = await fetch(BASE + '/app.js').then(r => r.text());
  check('the owner tools have the password card', /accountCardHtml/.test(js) && /Choose a new password/.test(js));
  const opsjs = await fetch(BASE + '/ops.js').then(r => r.text());
  check('the ops screen has Payments and Reset password', /Add payment/.test(opsjs) && /Reset password/.test(opsjs));
}

(async () => {
  const server = spawn('node', ['server.js'], { env: { ...process.env, PORT: String(PORT), DB_FILE: DB, UPLOADS_DIR: path.join(tmp, 'up'), OPS_PASSWORD: 'test-ops-pass', TRUST_PROXY: '1' }, stdio: ['ignore', 'pipe', 'pipe'], cwd: path.join(__dirname, '..') });
  let up = false, log = '';
  server.stdout.on('data', d => { log += d; if (/running at/.test(log)) up = true; });
  server.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 60 && !up; i++) await sleep(100);
  if (!up) { console.log('FAIL  server did not start\n' + log); process.exit(1); }
  try { await run(); } catch (e) { failed++; console.log('  FAIL  test crashed: ' + e.message); }
  const leaked = /tempPassword|firstpass123|secondpass456|ownchosen789/.test(log);
  check('no password ever appears in the server log', !leaked);
  server.kill();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\n' + (failed === 0 ? 'PASS' : 'FAIL') + ': ' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed === 0 ? 0 : 1);
})();
