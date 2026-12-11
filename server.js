const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const QRCode = require('qrcode');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const store = require('./db');
const telegram = require('./telegram');
const push = require('./push');

const app = express();
const PORT = process.env.PORT || 3000;
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);

/* Change this in production — a committed default is fine for local/dev
   use, but anyone who can read this file can forge login tokens if it's
   still the default when this actually goes live. */
const DEV_SECRET = 'explodish-dev-secret-change-in-production';
const JWT_SECRET = process.env.JWT_SECRET || DEV_SECRET;
if (JWT_SECRET === DEV_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: JWT_SECRET must be set to a real secret in production.');
    process.exit(1);
  }
  console.warn('WARNING: using the insecure dev JWT secret. Set JWT_SECRET before deploying.');
}
const COOKIE_NAME = 'explodish_auth';
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10); // keeps login timing the same for unknown emails

/* ---------- Basic hardening ---------- */
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN'); // only this site may frame itself (the owner's menu preview); other sites still cannot
  res.set('Referrer-Policy', 'same-origin');
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains'); // only over https
  next();
});
app.use(cookieParser());
/* Dish routes carry base64 photos, so they get a big body limit, but only
   after the caller is logged in. Everything else is capped at 100kb. */
app.use('/api/dishes', requireAuth, express.json({ limit: '12mb' }));
app.use(express.json({ limit: '100kb' }));
/* Photo reading (Tesseract.js) is served from node_modules, so there is nothing to copy. */
const OCR_OPTS = { maxAge: '30d', fallthrough: true };
app.use('/vendor/ocr/core', express.static(path.join(__dirname, 'node_modules', 'tesseract.js-core'), OCR_OPTS));
app.use('/vendor/ocr/lang', express.static(path.join(__dirname, 'node_modules', '@tesseract.js-data', 'eng', '4.0.0_best_int'), OCR_OPTS));
app.use('/vendor/ocr', express.static(path.join(__dirname, 'node_modules', 'tesseract.js', 'dist'), OCR_OPTS));
/* The service worker must never be cached, so a fix reaches phones quickly. */
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.set('Service-Worker-Allowed', '/');
  res.type('application/javascript').sendFile(path.join(__dirname, 'public', 'sw.js'));
});
app.use(express.static(path.join(__dirname, 'public')));

/* Tiny in-memory rate limiter (per IP + route). Set TRUST_PROXY=1 when
   deployed behind a proxy so the real client IP is used. */
const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const key = req.ip + ' ' + req.path;
    const now = Date.now();
    let e = hits.get(key);
    if (!e || e.reset < now) { e = { count: 0, reset: now + windowMs }; hits.set(key, e); }
    e.count++;
    if (e.count > max) {
      res.set('Retry-After', String(Math.ceil((e.reset - now) / 1000)));
      return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    }
    next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, e] of hits) if (e.reset < now) hits.delete(k); }, 60000).unref();

/* ---------- Helpers ---------- */
function uid() { return crypto.randomBytes(5).toString('hex'); }

function signToken(restaurantId) {
  return jwt.sign({ restaurantId }, JWT_SECRET, { expiresIn: '30d' });
}
function setAuthCookie(res, restaurantId) {
  res.cookie(COOKIE_NAME, signToken(restaurantId), {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 30 * 24 * 60 * 60 * 1000
  });
}

/* Every admin route goes through this — it's the entire boundary between
   "public menu visitor" and "logged-in restaurant owner". It also checks the
   restaurant still exists and is active, so deactivating an account (for
   billing, say) cuts off access immediately. Sets req.restaurantId. */
function requireAuth(req, res, next) {
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch (e) {
    return res.status(401).json({ error: 'Session expired — please log in again' });
  }
  const restaurant = store.findById(payload.restaurantId);
  if (!restaurant || !restaurant.active) return res.status(401).json({ error: 'Account not available' });
  req.restaurantId = restaurant.id;
  req.viaOps = payload.viaOps === true;
  // a password change or reset signs out every login made before it
  if (restaurant.pwChangedAt && payload.iat < Math.floor(Date.parse(restaurant.pwChangedAt) / 1000)) {
    return res.status(401).json({ error: 'Your password was changed. Please log in again' });
  }
  next();
}

// What the logged-in owner sees about their own account.
function ownerRestaurant(r) {
  return { id: r.id, slug: r.slug, name: r.name, email: r.email, active: r.active, createdAt: r.createdAt, status: r.status, plan: r.plan, whatsapp: r.whatsapp, paidUntil: r.paidUntil, previewUntil: r.previewUntil, mustChangePassword: !!r.mustChangePassword, ...billingOf(r) };
}
// What the public (customers scanning a QR code) sees. No email, no dates.
function customerRestaurant(r) {
  return { id: r.id, slug: r.slug, name: r.name, active: r.active, orderingPaused: !!r.orderingPaused };
}

/* Cleans untrusted JSON: only plain values, limited depth/size, no odd keys. */
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function cleanValue(v, depth, o) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') return v.slice(0, o.maxStr);
  if (depth >= o.maxDepth) return undefined;
  if (Array.isArray(v)) return v.slice(0, o.maxArr).map(x => cleanValue(x, depth + 1, o)).filter(x => x !== undefined);
  if (typeof v === 'object') {
    const out = {};
    Object.keys(v).slice(0, 40).forEach(k => {
      if (BAD_KEYS.has(k) || !/^[A-Za-z0-9_-]{1,40}$/.test(k)) return;
      const c = cleanValue(v[k], depth + 1, o);
      if (c !== undefined) out[k] = c;
    });
    return out;
  }
  return undefined;
}

/* Explodish is vegetarian-only: reject anything that names meat, fish or egg. */
const NONVEG_RE = /\b(chicken|mutton|lamb|beef|pork|bacon|ham|fish|prawns?|shrimps?|crabs?|lobsters?|squid|calamari|salmon|tuna|keema|kheema|eggs?|omelette|omelet|meat|sausages?|salami|pepperoni|gelatin|oysters?|mussels?|anchov(?:y|ies))\b/i;
function nonVegWord(text) {
  const t = String(text == null ? '' : text)
    .replace(/egg[- ]?(free|less)|meat[- ]?(free|less)|oyster mushrooms?/gi, ' ');
  const m = NONVEG_RE.exec(t);
  return m ? m[0] : null;
}
const IMG_RE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
function sanitizeDish(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Invalid dish' };
  const name = String(b.name || '').trim().slice(0, 80);
  const basePrice = Number(b.basePrice);
  if (!name) return { error: 'name and basePrice are required' };
  if (!Number.isFinite(basePrice) || basePrice <= 0 || basePrice > 100000) {
    return { error: 'name and basePrice are required (basePrice must be a positive number)' };
  }
  if (b.dietary && b.dietary !== 'veg') return { error: 'Only vegetarian dishes can be added to Explodish' };
  const badWord = [name, b.category]
    .concat(Array.isArray(b.ingredients) ? b.ingredients.slice(0, 60).map(i => i && i.name) : [])
    .map(nonVegWord).find(Boolean);
  if (badWord) return { error: '"' + badWord + '" is not vegetarian. Explodish only allows vegetarian dishes.' };
  let image = null;
  if (b.image) {
    if (typeof b.image !== 'string' || b.image.length > 4500000 || !IMG_RE.test(b.image)) {
      return { error: 'Photo must be a JPG, PNG, GIF or WebP image under 3MB' };
    }
    image = b.image;
  }
  const lim = { maxDepth: 4, maxStr: 200, maxArr: 60 };
  return {
    dish: {
      name,
      mode: b.mode === 'B' ? 'B' : 'A',
      basePrice,
      category: String(b.category || '').trim().slice(0, 40),
      image,
      removalRefund: !!b.removalRefund,
      dietary: 'veg',
      jainFriendly: !!b.jainFriendly,
      needsReview: !!b.needsReview,
      ingredients: Array.isArray(b.ingredients) ? cleanValue(b.ingredients, 0, lim) : [],
      modifiers: Array.isArray(b.modifiers) ? cleanValue(b.modifiers, 0, lim) : []
    }
  };
}

/* ---------- Auth ---------- */

app.post('/api/auth/register', rateLimit(10, 60 * 60 * 1000), async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password) {
    return res.status(400).json({ error: 'name, email, and password are all required' });
  }
  if ([name, email, password].some(v => typeof v !== 'string')) {
    return res.status(400).json({ error: 'name, email, and password must be text' });
  }
  const cleanName = name.trim();
  const emailNorm = email.trim().toLowerCase();
  if (cleanName.length < 2 || cleanName.length > 80) {
    return res.status(400).json({ error: 'Restaurant name must be 2 to 80 characters' });
  }
  if (emailNorm.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailNorm)) {
    return res.status(400).json({ error: 'Please enter a valid email address' });
  }
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  if (Buffer.byteLength(password) > 72) return res.status(400).json({ error: 'Password must be 72 bytes or fewer' });

  let plan = null, whatsapp = null;
  const planRaw = req.body.plan, waRaw = req.body.whatsapp;
  if (planRaw !== undefined && planRaw !== null && planRaw !== '') {
    if (planRaw !== 'monthly' && planRaw !== 'yearly') return res.status(400).json({ error: 'Please choose the monthly or the yearly plan' });
    plan = planRaw;
  }
  if (waRaw !== undefined && waRaw !== null && waRaw !== '') {
    const wa = typeof waRaw === 'string' ? waRaw.replace(/[\s\-().]/g, '') : '';
    if (!/^\+?\d{10,15}$/.test(wa)) return res.status(400).json({ error: 'Please enter a valid WhatsApp number (10 to 15 digits)' });
    whatsapp = wa;
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const restaurant = store.createRestaurant({
    id: uid(), name: cleanName, email: emailNorm, passwordHash,
    active: true, status: 'waiting', // self-serve for now — no billing gate yet, see PROJECT_CONTEXT.md
    createdAt: new Date().toISOString()
  });
  if (!restaurant) return res.status(409).json({ error: 'An account with that email already exists' });
  if (plan || whatsapp) store.setLifecycle(restaurant.id, { plan, whatsapp });
  setAuthCookie(res, restaurant.id);
  res.status(201).json(ownerRestaurant(store.findById(restaurant.id)));
});

app.post('/api/auth/login', rateLimit(10, 15 * 60 * 1000), async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
  if (typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'email and password must be text' });
  }
  const restaurant = store.findByEmail(email.trim().toLowerCase());
  const ok = await bcrypt.compare(password, restaurant ? restaurant.passwordHash : DUMMY_HASH);
  if (!restaurant || !ok) return res.status(401).json({ error: 'Incorrect email or password' });
  if (!restaurant.active) return res.status(403).json({ error: 'This account is not active' });
  setAuthCookie(res, restaurant.id);
  res.json(ownerRestaurant(restaurant));
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie(COOKIE_NAME);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ ...ownerRestaurant(store.findById(req.restaurantId)), viaOps: req.viaOps === true });
});

/* ---------- Menu files (step 2.2) ---------- */
/* At sign-up the owner can upload photos or a PDF of their paper menu. The files are kept on disk, not in the
   database, in one folder per restaurant. The file type comes from the first bytes of the file, never from its name. */
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(__dirname, 'data', 'uploads');
const MAX_MENU_FILE = 10 * 1024 * 1024;
const MAX_MENU_FILES = 5;
const MENU_FILE_NAME = /^[a-z0-9]{6,12}-[a-f0-9]{8}\.(png|jpg|webp|pdf)$/;
function menuFileType(b) {
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (b.length > 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  return null;
}
function menuDir(rid) { return path.join(UPLOADS_DIR, String(rid)); }
function listMenuFiles(rid) {
  let names = [];
  try { names = fs.readdirSync(menuDir(rid)); } catch (e) { return []; }
  return names.filter(n => MENU_FILE_NAME.test(n)).map(n => {
    const st = fs.statSync(path.join(menuDir(rid), n));
    return { name: n, type: n.split('.').pop(), size: st.size, time: st.mtime.toISOString() };
  }).sort((a, b) => a.time.localeCompare(b.time) || a.name.localeCompare(b.name));
}
app.get('/api/menu-files', requireAuth, (req, res) => res.json(listMenuFiles(req.restaurantId)));
app.post('/api/menu-files', requireAuth, rateLimit(60, 10 * 60 * 1000), express.raw({ type: () => true, limit: MAX_MENU_FILE }), async (req, res, next) => {
  try {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: 'No file received' });
    const ext = menuFileType(buf);
    if (!ext) return res.status(400).json({ error: 'Please upload a JPG, PNG or WEBP photo, or a PDF' });
    if (listMenuFiles(req.restaurantId).length >= MAX_MENU_FILES) return res.status(409).json({ error: 'You can upload up to ' + MAX_MENU_FILES + ' menu files' });
    const name = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + '.' + ext;
    await fs.promises.mkdir(menuDir(req.restaurantId), { recursive: true });
    await fs.promises.writeFile(path.join(menuDir(req.restaurantId), name), buf, { flag: 'wx' });
    res.status(201).json({ name, type: ext, size: buf.length });
  } catch (e) { next(e); }
});
app.delete('/api/menu-files/:name', requireAuth, (req, res) => {
  const name = String(req.params.name);
  if (!MENU_FILE_NAME.test(name)) return res.status(400).json({ error: 'Invalid file name' });
  try { fs.unlinkSync(path.join(menuDir(req.restaurantId), name)); } catch (e) { return res.status(404).json({ error: 'File not found' }); }
  res.json({ ok: true });
});

/* ---------- Ops back-office (step 2.3a) ---------- */
/* The founder's own area. It has its own password (OPS_PASSWORD) and its own cookie. A restaurant owner's login
   never opens it, and the ops login never opens an owner's area. Without OPS_PASSWORD it is switched off in
   production; for local development it uses a printed dev password. */
const OPS_COOKIE = 'explodish_ops';
const OPS_DEV_PASSWORD = 'ops-dev-password';
const OPS_PASSWORD = process.env.OPS_PASSWORD || (process.env.NODE_ENV !== 'production' ? OPS_DEV_PASSWORD : '');
const OPS_OFF = { error: 'Ops is switched off. Set OPS_PASSWORD on the server to turn it on.' };
const MENU_FILE_MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', pdf: 'application/pdf' };
function sameText(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
function requireOps(req, res, next) {
  if (!OPS_PASSWORD) return res.status(503).json(OPS_OFF);
  const token = req.cookies && req.cookies[OPS_COOKIE];
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  try {
    const p = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    if (p.ops !== true) throw new Error('not an ops token');
  } catch (e) {
    return res.status(401).json({ error: 'Session expired. Please log in again' });
  }
  next();
}
function opsRestaurant(r) {
  return {
    id: r.id, name: r.name, slug: r.slug, email: r.email, whatsapp: r.whatsapp, plan: r.plan, status: r.status,
    active: r.active, paidUntil: r.paidUntil, createdAt: r.createdAt, dishCount: r.dishCount || 0, fileCount: listMenuFiles(r.id).length,
    previewToken: r.previewToken, previewUntil: r.previewUntil, ...billingOf(r), ...store.paymentSummary(r.id)
  };
}
app.post('/api/ops/login', rateLimit(10, 15 * 60 * 1000), (req, res) => {
  if (!OPS_PASSWORD) return res.status(503).json(OPS_OFF);
  const pw = req.body && req.body.password;
  if (typeof pw !== 'string' || !sameText(pw, OPS_PASSWORD)) return res.status(401).json({ error: 'Incorrect password' });
  res.cookie(OPS_COOKIE, jwt.sign({ ops: true }, JWT_SECRET, { expiresIn: '12h' }), {
    httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', maxAge: 12 * 60 * 60 * 1000
  });
  res.json({ ok: true });
});
app.post('/api/ops/logout', (req, res) => {
  res.clearCookie(OPS_COOKIE);
  res.json({ ok: true });
});
app.get('/api/ops/me', requireOps, (req, res) => {
  res.json({ ok: true, publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, '') });
});
app.get('/api/ops/restaurants', requireOps, (req, res) => {
  res.json(store.listRestaurants().map(opsRestaurant));
});
app.put('/api/ops/restaurants/:id', requireOps, (req, res) => {
  const r = store.findById(String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  const b = req.body || {};
  const f = {};
  if ('status' in b) {
    if (!store.STATUSES.includes(b.status)) return res.status(400).json({ error: 'Unknown status' });
    f.status = b.status;
  }
  if ('plan' in b) {
    if (b.plan !== null && b.plan !== 'monthly' && b.plan !== 'yearly') return res.status(400).json({ error: 'Plan must be monthly or yearly' });
    f.plan = b.plan;
  }
  if ('paidUntil' in b) {
    if (b.paidUntil !== null) {
      const s = b.paidUntil;
      const ok = realDay(s);
      if (!ok) return res.status(400).json({ error: 'Paid-until must be a real date like 2026-12-31' });
    }
    f.paidUntil = b.paidUntil;
  }
  if (f.status === 'preview') { // choosing "preview" always leaves a working private link
    if (!r.previewToken) f.previewToken = newPreviewToken();
    if (!r.previewUntil || new Date(r.previewUntil).getTime() <= Date.now()) f.previewUntil = new Date(Date.now() + 7 * 86400000).toISOString();
  }
  if (!Object.keys(f).length) return res.status(400).json({ error: 'Nothing to change' });
  store.setLifecycle(r.id, f);
  const fresh = store.findById(r.id);
  res.json(opsRestaurant({ ...fresh, dishCount: store.listDishes(r.id).length }));
});
/* ---------- Setup checklist for the owner (step 2.9) ---------- */
/* What is already done, worked out from the data. The owner's page turns it into a checklist. */
app.get('/api/setup', requireAuth, (req, res) => {
  const rid = req.restaurantId;
  const dishes = store.listDishes(rid);
  const r = store.findById(rid);
  res.json({
    dishes: dishes.length,
    needsReview: dishes.filter(d => d.needsReview).length,
    alertsOn: store.listPushSubs(rid).length > 0 || !!store.getTelegramChat(rid),
    testOrderSent: store.listOrders(rid).some(o => o.test),
    live: !!r && (r.status === 'live' || r.status === 'expired')
  });
});

/* ---------- Password change and founder reset (step 2.3c) ---------- */
const TEMP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alike characters (no i, l, o, 0, 1)
function newTempPassword() {
  const part = () => Array.from(crypto.randomBytes(5), b => TEMP_ALPHABET[b % TEMP_ALPHABET.length]).join('');
  return part() + '-' + part();
}
app.post('/api/auth/change-password', requireAuth, rateLimit(10, 15 * 60 * 1000), async (req, res) => {
  if (req.viaOps) return res.status(403).json({ error: "The founder view cannot change the owner's password" });
  const b = req.body || {};
  if (typeof b.currentPassword !== 'string' || typeof b.newPassword !== 'string' || !b.currentPassword || !b.newPassword) {
    return res.status(400).json({ error: 'Please fill in both passwords' });
  }
  if (b.newPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  if (b.newPassword.length > 72) return res.status(400).json({ error: 'Password can be at most 72 characters' });
  if (b.newPassword === b.currentPassword) return res.status(400).json({ error: 'Please choose a different password from the current one' });
  const r = store.findById(req.restaurantId);
  if (!(await bcrypt.compare(b.currentPassword, r.passwordHash))) return res.status(400).json({ error: 'Your current password is not correct' });
  store.setPassword(r.id, await bcrypt.hash(b.newPassword, 10), false);
  setAuthCookie(res, r.id); // this login carries on; every older one is signed out
  res.json({ ok: true });
});
/* The founder makes a one-time temporary password. The owner must choose their own at once.
   The password itself is shown once to the founder and is never written to the log. */
app.post('/api/ops/restaurants/:id/reset-password', requireOps, rateLimit(30, 15 * 60 * 1000), async (req, res) => {
  const r = store.findById(String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  const temp = newTempPassword();
  store.setPassword(r.id, await bcrypt.hash(temp, 10), true);
  console.log('[ops] password reset for ' + r.name + ' (' + r.id + ')');
  res.set('Cache-Control', 'no-store');
  res.json({ tempPassword: temp });
});

/* ---------- Payment log (step 2.3c): payments the founder has received, recorded by hand ---------- */
const PAY_METHODS = ['upi', 'cash', 'bank', 'other'];
app.get('/api/ops/summary', requireOps, (req, res) => {
  res.json(store.paymentsByMonth(new Date().toISOString().slice(0, 7)));
});
app.get('/api/ops/restaurants/:id/payments', requireOps, (req, res) => {
  const r = store.findById(String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  res.json(store.listPayments(r.id));
});
app.post('/api/ops/restaurants/:id/payments', requireOps, (req, res) => {
  const r = store.findById(String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  const b = req.body || {};
  if (!Number.isInteger(b.amount) || b.amount < 1 || b.amount > 1000000) {
    return res.status(400).json({ error: 'Amount must be a whole number of rupees from 1 to 1000000' });
  }
  const today = new Date().toISOString().slice(0, 10);
  const paidOn = b.paidOn === undefined || b.paidOn === null || b.paidOn === '' ? today : b.paidOn;
  if (!realDay(paidOn)) return res.status(400).json({ error: 'Date must be a real date like 2026-12-31' });
  if (paidOn > today) return res.status(400).json({ error: 'The payment date cannot be in the future' });
  const method = b.method === undefined ? 'upi' : b.method;
  if (!PAY_METHODS.includes(method)) return res.status(400).json({ error: 'Method must be UPI, cash, bank or other' });
  let note = null;
  if (b.note !== undefined && b.note !== null && b.note !== '') {
    if (typeof b.note !== 'string' || b.note.length > 200) return res.status(400).json({ error: 'Note must be text up to 200 characters' });
    note = b.note.trim() || null;
  }
  const id = crypto.randomBytes(6).toString('hex');
  store.addPayment({ id, restaurantId: r.id, amount: b.amount, paidOn, method, note });
  console.log('[ops] payment of Rs ' + b.amount + ' recorded for ' + r.name + ' (' + r.id + ')');
  res.status(201).json({ id, amount: b.amount, paidOn, method, note, ...store.paymentSummary(r.id) });
});
app.delete('/api/ops/restaurants/:id/payments/:pid', requireOps, (req, res) => {
  const r = store.findById(String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  if (!store.deletePayment(r.id, String(req.params.pid))) return res.status(404).json({ error: 'Payment not found' });
  console.log('[ops] a payment record was deleted for ' + r.name + ' (' + r.id + ')');
  res.json({ ok: true, ...store.paymentSummary(r.id) });
});

/* ---------- Report for one restaurant (step 2.8) ---------- */
/* Same rules as the owner's dashboard: test orders and cancelled orders are not counted. A "day" is a calendar day in REPORT_TZ.
   The last N days include today. */
const reportDayKey = d => new Date(d).toLocaleDateString('en-CA', { timeZone: REPORT_TZ });
function buildReport(rid, days) {
  const from = reportDayKey(Date.now() - (days - 1) * 86400000), to = reportDayKey(Date.now());
  const all = store.listOrders(rid).filter(o => !o.test && reportDayKey(o.time) >= from && reportDayKey(o.time) <= to);
  const valid = all.filter(o => o.status !== 'cancelled');
  const revenue = valid.reduce((s, o) => s + (o.total || 0), 0);
  const addonRevenue = valid.reduce((s, o) => s + (o.upsell || 0), 0);
  const withAddon = valid.filter(o => o.upsell > 0).length;
  const counts = new Map();
  valid.forEach(o => (o.items || []).forEach(it => (it.deltas || []).forEach(d => {
    if (d && d.amount > 0) {
      const name = String(d.label || '').replace(/^\+\s*(\d+\s+)?/, '').trim();
      if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
  })));
  const topAddons = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([name, count]) => ({ name, count }));
  return {
    days, from, to, orders: valid.length, revenue,
    avgOrder: valid.length ? Math.round(revenue / valid.length) : null,
    withAddon, addonShare: valid.length ? Math.round(withAddon * 100 / valid.length) : null,
    addonRevenue, cancelled: all.length - valid.length, topAddons
  };
}
app.get('/api/ops/restaurants/:id/report', requireOps, (req, res) => {
  const r = store.findById(String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  const raw = req.query.days === undefined ? '7' : String(req.query.days);
  const days = /^\d{1,3}$/.test(raw) ? Number(raw) : 0;
  if (days < 1 || days > 90) return res.status(400).json({ error: 'Days must be a whole number from 1 to 90' });
  res.json(buildReport(r.id, days));
});

/* true only for a real calendar day written like 2026-12-31 */
function realDay(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
/* Go live: the restaurant's public menu opens. Paid-until defaults to 30 days from today (monthly, or no plan) or
   365 days (yearly). The founder can pass a date, or null for a free pilot with no end date. */
app.post('/api/ops/restaurants/:id/go-live', requireOps, (req, res) => {
  const r = store.findById(String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  const b = req.body || {};
  let paidUntil;
  if (b.paidUntil === undefined) {
    const today = new Date().toISOString().slice(0, 10);
    const cur = r.status === 'live' ? dayOf(r.paidUntil) : null;
    const from = cur && cur > today ? cur : today; // renewing early adds to the days already paid
    paidUntil = new Date(new Date(from + 'T00:00:00Z').getTime() + (r.plan === 'yearly' ? 365 : 30) * 86400000).toISOString().slice(0, 10);
  } else if (b.paidUntil === null) {
    paidUntil = null;
  } else {
    if (!realDay(b.paidUntil)) return res.status(400).json({ error: 'Paid-until must be a real date like 2026-12-31' });
    if (b.paidUntil < new Date().toISOString().slice(0, 10)) return res.status(400).json({ error: 'Paid-until cannot be in the past' });
    paidUntil = b.paidUntil;
  }
  store.setLifecycle(r.id, { status: 'live', paidUntil });
  console.log('[ops] ' + r.name + ' (' + r.id + ') went live, paid until ' + (paidUntil || 'no end date'));
  res.json(opsRestaurant({ ...store.findById(r.id), dishCount: store.listDishes(r.id).length }));
});
function newPreviewToken() { return crypto.randomBytes(12).toString('hex'); }
/* Start (or restart) a private preview: status becomes 'preview', the link keeps working for 1 to 30 days (7 by default). */
app.post('/api/ops/restaurants/:id/preview', requireOps, (req, res) => {
  const r = store.findById(String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  const days = (req.body && req.body.days !== undefined) ? req.body.days : 7;
  if (!Number.isInteger(days) || days < 1 || days > 30) return res.status(400).json({ error: 'Days must be a whole number from 1 to 30' });
  const token = r.previewToken || newPreviewToken();
  store.setLifecycle(r.id, { status: 'preview', previewToken: token, previewUntil: new Date(Date.now() + days * 86400000).toISOString() });
  const base = (process.env.PUBLIC_URL || (req.protocol + '://' + req.get('host'))).replace(/\/+$/, '');
  res.json({ ...opsRestaurant({ ...store.findById(r.id), dishCount: store.listDishes(r.id).length }), previewUrl: base + '/p/' + token });
});
/* The founder opens a restaurant's own menu editor. It is a normal owner session with a mark on it (viaOps) and a
   3-hour life. The mark is not "ops", so it never opens the ops area. */
app.post('/api/ops/restaurants/:id/open-as-owner', requireOps, (req, res) => {
  const r = store.findById(String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  res.cookie(COOKIE_NAME, jwt.sign({ restaurantId: r.id, viaOps: true }, JWT_SECRET, { expiresIn: '3h' }), {
    httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 3 * 60 * 60 * 1000
  });
  console.log('[ops] founder opened the editor of ' + r.name + ' (' + r.id + ')');
  res.json({ ok: true, url: '/admin' });
});
app.get('/api/ops/restaurants/:id/files', requireOps, (req, res) => {
  if (!store.findById(String(req.params.id))) return res.status(404).json({ error: 'Restaurant not found' });
  res.json(listMenuFiles(String(req.params.id)));
});
app.get('/api/ops/restaurants/:id/files/:name', requireOps, (req, res) => {
  const name = String(req.params.name);
  if (!MENU_FILE_NAME.test(name)) return res.status(400).json({ error: 'Invalid file name' });
  const r = store.findById(String(req.params.id));
  if (!r) return res.status(404).json({ error: 'Restaurant not found' });
  const file = path.join(menuDir(r.id), name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'File not found' });
  res.set({ 'Content-Type': MENU_FILE_MIME[name.split('.').pop()], 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=300' });
  res.sendFile(file);
});

/* ---------- Dishes ---------- */
/* Two access paths: the public one a QR-scanning customer hits (read-only,
   scoped by restaurant slug, no login), and the admin one the owner tools
   UI uses (requires login, always scoped to the logged-in restaurant —
   there is no dish route that lets you touch another restaurant's menu). */

/* Step 2.5: private preview. A restaurant whose status is 'preview' is closed to the public at /r/<slug>.
   It is reachable at its private link /p/<secret> for a limited time, where orders are only practice orders.
   Its own owner (and the founder, in founder view) can still see the menu from the dashboard. */
/* Step 2.7: plan dates. A live restaurant with a paid-until date keeps working for GRACE_DAYS after that date,
   then customers get a plain menu (no exploding dishes, no ordering). The phase is worked out from the date every
   time, so no background job is needed. Dates are UTC days. A live restaurant with no date (free pilot) never ends. */
const GRACE_DAYS = 7;
const ENDING_SOON_DAYS = 7;
const dayOf = s => (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s)) ? s.slice(0, 10) : null;
const dayNumber = s => Math.floor(new Date(s + 'T00:00:00Z').getTime() / 86400000);
function billingOf(r) {
  if (!r) return { phase: 'live', daysLeft: null, graceEndsOn: null };
  if (r.status !== 'live') return { phase: r.status, daysLeft: null, graceEndsOn: null }; // waiting, building, preview, expired
  const paid = dayOf(r.paidUntil);
  if (!paid) return { phase: 'live', daysLeft: null, graceEndsOn: null };
  const daysLeft = dayNumber(paid) - dayNumber(new Date().toISOString().slice(0, 10));
  const graceEndsOn = new Date((dayNumber(paid) + GRACE_DAYS) * 86400000).toISOString().slice(0, 10);
  if (daysLeft >= 0) return { phase: daysLeft <= ENDING_SOON_DAYS ? 'ending' : 'live', daysLeft, graceEndsOn };
  if (-daysLeft <= GRACE_DAYS) return { phase: 'grace', daysLeft, graceEndsOn };
  return { phase: 'expired', daysLeft, graceEndsOn };
}
function isExpired(r) { return billingOf(r).phase === 'expired'; }
function ownerIdFromCookie(req) {
  try {
    const t = req.cookies && req.cookies[COOKIE_NAME];
    return t ? jwt.verify(t, JWT_SECRET, { algorithms: ['HS256'] }).restaurantId || null : null;
  } catch (e) { return null; }
}
function previewOpen(r) {
  return !!(r && r.status === 'preview' && r.previewUntil && new Date(r.previewUntil).getTime() > Date.now());
}
/* The restaurant a customer-side request is about, or null. Works for /api/r/:slug/... and /api/preview/:token/... */
function restaurantForCustomer(req) {
  if (req.params.token !== undefined) {
    const t = String(req.params.token);
    const r = /^[A-Za-z0-9]{8,64}$/.test(t) ? store.findByPreviewToken(t) : null;
    if (!r || !r.active || !previewOpen(r)) return null;
    req.previewTest = true;
    return r;
  }
  const r = activeBySlug(req.params.slug);
  if (r && ['waiting', 'building', 'preview'].includes(r.status) && ownerIdFromCookie(req) !== r.id) return null; // not live yet: closed to the public
  return r;
}
function activeBySlug(slug) {
  const r = store.findBySlug(slug);
  return r && r.active ? r : null;
}

app.get(['/api/r/:slug', '/api/preview/:token'], (req, res) => {
  const restaurant = restaurantForCustomer(req);
  if (!restaurant) return res.status(404).json({ error: 'Restaurant not found' });
  const payload = req.previewTest ? { ...customerRestaurant(restaurant), preview: { until: restaurant.previewUntil } } : customerRestaurant(restaurant);
  if (!req.previewTest && isExpired(restaurant)) payload.plain = true; // plan ended: the page shows a plain menu
  res.json(payload);
});

app.get(['/api/r/:slug/dishes', '/api/preview/:token/dishes'], (req, res) => {
  const restaurant = restaurantForCustomer(req);
  if (!restaurant) return res.status(404).json({ error: 'Restaurant not found' });
  res.json(store.listDishes(restaurant.id).filter(d => !d.dietary || d.dietary === 'veg')); // hide any old non-veg dishes
});

app.get('/api/dishes', requireAuth, (req, res) => {
  res.json(store.listDishes(req.restaurantId));
});

app.post('/api/dishes', requireAuth, (req, res) => {
  const { error, dish } = sanitizeDish(req.body);
  if (error) return res.status(400).json({ error });
  dish.id = uid();
  dish.restaurantId = req.restaurantId;
  store.insertDish(dish);
  res.status(201).json(dish);
});

app.put('/api/dishes/:id', requireAuth, (req, res) => {
  const existing = store.getDish(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Dish not found' });
  if (existing.restaurantId !== req.restaurantId) {
    return res.status(403).json({ error: 'Not your dish to edit' });
  }
  const { error, dish } = sanitizeDish(req.body);
  if (error) return res.status(400).json({ error });
  dish.id = existing.id;
  dish.soldOut = !!existing.soldOut; // only the sold-out switch changes this, never a normal edit
  dish.restaurantId = req.restaurantId;
  store.updateDish(dish);
  res.json(dish);
});

app.patch('/api/dishes/:id/soldout', requireAuth, (req, res) => {
  const existing = store.getDish(req.params.id);
  if (!existing || existing.restaurantId !== req.restaurantId) {
    return res.status(404).json({ error: 'Dish not found' });
  }
  if (!req.body || typeof req.body.soldOut !== 'boolean') {
    return res.status(400).json({ error: 'soldOut must be true or false' });
  }
  existing.soldOut = req.body.soldOut;
  store.updateDish(existing);
  res.json(existing);
});

app.delete('/api/dishes/:id', requireAuth, (req, res) => {
  const existing = store.getDish(req.params.id);
  if (existing && existing.restaurantId !== req.restaurantId) {
    return res.status(403).json({ error: 'Not your dish to delete' });
  }
  res.json({ deleted: existing ? store.deleteDish(req.params.id, req.restaurantId) : 0 });
});

/* Works out what one cart item should cost from the saved menu. Mirrors the
   price rules in the customer page. Returns null if the item doesn't fit the dish. */
function priceItem(dish, it) {
  if (!Array.isArray(it.config)) return null;
  const choices = it.modifierChoices && typeof it.modifierChoices === 'object' ? it.modifierChoices : {};
  const ings = Array.isArray(dish.ingredients) ? dish.ingredients : [];
  let total = Number(dish.basePrice);
  if (dish.mode === 'A') {
    for (const ing of ings) {
      const c = it.config.find(x => x && x.id === ing.id);
      if (!c || !Number.isInteger(c.qty) || c.qty < 0) return null;
      if (Number.isFinite(ing.maxQty) && c.qty > ing.maxQty) return null;
      if (ing.mandatory && c.qty < 1) return null;
      const diff = c.qty - (ing.included ? 1 : 0);
      const unit = Number(ing.unitPrice) || 0;
      total += diff >= 0 ? diff * unit : (dish.removalRefund ? diff * unit : 0);
    }
  } else {
    for (let i = 0; i < ings.length; i++) {
      const ing = ings[i];
      if (!ing.swappable) continue;
      const c = it.config.find(x => x && x.index === i);
      if (!c) return null;
      const opt = Array.isArray(ing.swapOptions) ? ing.swapOptions[c.swapChoice] : null;
      if (opt) total += Number(opt.price) || 0;
    }
  }
  for (const mod of dish.modifiers || []) {
    if (!Array.isArray(mod.options) || !mod.options.length) continue;
    const oi = choices[mod.id];
    if (!Number.isInteger(oi) || oi < 0 || oi >= mod.options.length) return null;
    total += Number(mod.options[oi].priceDelta) || 0;
  }
  return total;
}

/* ---------- Orders ---------- */

app.post(['/api/r/:slug/orders', '/api/preview/:token/orders'], rateLimit(200, 10 * 60 * 1000), (req, res) => {
  const restaurant = restaurantForCustomer(req);
  if (!restaurant) return res.status(404).json({ error: 'Restaurant not found' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ error: 'Invalid order' });
  }
  const sent = cleanValue(req.body, 0, { maxDepth: 8, maxStr: 500, maxArr: 200 });
  // Only these three things are ever taken from the phone. Everything else (test, number, status, times, id, total...)
  // is decided by the server, so a phone cannot mark its own order as a test order or invent other fields.
  const order = { items: sent.items, table: sent.table, clientId: sent.clientId };
  // The kitchen screen assumes a clean shape, so never store anything else.
  if (!Array.isArray(order.items) || order.items.length === 0 || order.items.length > 50) {
    return res.status(400).json({ error: 'Your order is empty' });
  }
  const itemsOk = order.items.every(it => it && typeof it.dishName === 'string' && it.dishName.trim() &&
    Number.isFinite(it.price) && it.price >= 0 && it.price < 100000);
  if (!itemsOk) return res.status(400).json({ error: 'One of the items in the order is invalid' });
  order.items.forEach(it => {
    it.mods = Array.isArray(it.mods) ? it.mods.filter(m => typeof m === 'string').slice(0, 30) : [];
    it.deltas = Array.isArray(it.deltas)
      ? it.deltas.filter(d => d && typeof d.label === 'string' && Number.isFinite(d.amount)).slice(0, 60)
      : [];
  });
  order.total = order.items.reduce((s, it) => s + it.price, 0); // the server adds it up, not the phone
  order.upsell = order.items.reduce((s, it) => s + it.deltas.reduce((a, d) => a + Math.max(d.amount, 0), 0), 0);
  { const t = order.table == null ? '' : String(order.table).trim(); order.table = /^[A-Za-z0-9-]{1,8}$/.test(t) ? t : null; }

  // Retry safety: the same order sent twice (after a bad connection) gets the first order back, never a second one.
  const cid = typeof order.clientId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(order.clientId) ? order.clientId : null;
  if (cid) {
    order.clientId = cid;
    const prior = store.findOrderByClientId(restaurant.id, cid);
    if (prior) return res.status(200).json(prior);
  } else {
    delete order.clientId;
  }

  // Plan ended: customers see a plain menu and cannot order (step 2.7). Practice orders from the private preview are not affected.
  if (!req.previewTest && isExpired(restaurant)) {
    return res.status(409).json({ error: 'Online ordering is not available right now. Please order at the counter.', code: 'ordering_unavailable' });
  }

  // Kitchen paused ordering (checked after the retry check, so an order sent just before the pause still succeeds)
  if (restaurant.orderingPaused) {
    return res.status(409).json({ error: 'The kitchen is not taking new orders right now. Please ask a waiter.', code: 'ordering_paused' });
  }

  // Re-price every item from the saved menu. The phone's price is never trusted.
  const menu = new Map(store.listDishes(restaurant.id).map(d => [d.id, d]));
  for (const it of order.items) {
    const dish = typeof it.dishId === 'string' ? menu.get(it.dishId) : null;
    const expected = dish ? priceItem(dish, it) : null;
    if (expected === null || Math.abs(expected - it.price) > 0.01) {
      return res.status(409).json({
        code: 'menu_changed',
        error: 'The menu changed while you were ordering. Please add your items again.'
      });
    }
    it.dishName = dish.name; // use our own dish name, not the phone's
  }
  // Refuse orders that contain a dish the owner has marked sold out.
  const soldOutDishes = store.listDishes(restaurant.id).filter(d => d.soldOut);
  if (soldOutDishes.length && Array.isArray(order.items)) {
    const ids = new Set(soldOutDishes.map(d => d.id));
    const names = new Set(soldOutDishes.map(d => d.name));
    const blocked = [...new Set(order.items
      .filter(it => it && (ids.has(it.dishId) || names.has(it.dishName)))
      .map(it => it.dishName || 'an item'))];
    if (blocked.length) return res.status(409).json({ error: 'Some items just sold out', soldOut: blocked });
  }
  if (JSON.stringify(order).length > 60000) return res.status(413).json({ error: 'Order is too large' });
  order.id = uid();
  order.restaurantId = restaurant.id;
  order.time = new Date().toISOString();
  order.status = 'new'; // always starts as new, whatever the client sent
  if (req.previewTest) { order.test = true; order.table = 'TEST'; } // orders from the private preview are practice orders
  order.number = req.previewTest ? null : store.nextOrderNumber(restaurant.id, REPORT_TZ);
  store.insertOrder(order);
  notifyOrders(restaurant.id, 'new');
  telegram.notifyNewOrder(order, restaurant);
  push.notifyNewOrder(order, restaurant);
  res.status(201).json(order);
});

app.patch('/api/orders/:id/status', requireAuth, (req, res) => {
  const status = req.body && req.body.status;
  if (!['new', 'preparing', 'ready', 'done', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  const order = store.setOrderStatus(req.params.id, req.restaurantId, status);
  if (order) notifyOrders(req.restaurantId, 'status');
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json(order);
});

/* Owner setting: how many minutes the kitchen usually needs (shown to customers). */
app.get('/api/settings', requireAuth, (req, res) => {
  res.json({ prepMinutes: store.getPrepMinutes(req.restaurantId) });
});
app.put('/api/settings', requireAuth, (req, res) => {
  const v = req.body && req.body.prepMinutes;
  if (v === null) { store.setPrepMinutes(req.restaurantId, null); return res.json({ prepMinutes: null }); }
  const n = Number(v);
  if (v === '' || typeof v === 'boolean' || !Number.isInteger(n) || n < 1 || n > 120) {
    return res.status(400).json({ error: 'Enter whole minutes between 1 and 120' });
  }
  store.setPrepMinutes(req.restaurantId, n);
  res.json({ prepMinutes: n });
});

/* Hosting: a health check for the host's monitor, and the public address for QR codes. */
app.get('/healthz', (req, res) => {
  try { store.restaurantCount(); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ ok: false }); }
});
app.get('/api/config', requireAuth, (req, res) => {
  res.json({ publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, '') });
});

/* Kitchen switch: pause ordering during a rush. Customers keep browsing; new orders are refused. */
app.get('/api/ordering', requireAuth, (req, res) => {
  res.json({ paused: store.getOrderingPaused(req.restaurantId) });
});
app.put('/api/ordering', requireAuth, (req, res) => {
  const p = req.body && req.body.paused;
  if (typeof p !== 'boolean') return res.status(400).json({ error: 'paused must be true or false' });
  store.setOrderingPaused(req.restaurantId, p);
  res.json({ paused: p });
});

/* A customer can check how their own order is going (no login; needs the order's random id). */
app.get(['/api/r/:slug/orders/:id/status', '/api/preview/:token/orders/:id/status'], rateLimit(200, 10 * 60 * 1000), (req, res) => {
  const restaurant = restaurantForCustomer(req);
  const order = restaurant && store.getOrder(req.params.id);
  if (!order || order.restaurantId !== restaurant.id) return res.status(404).json({ error: 'Order not found' });
  const now = Date.now();
  const secs = t => (t ? Math.max(0, Math.floor((now - new Date(t).getTime()) / 1000)) : null);
  res.json({
    status: order.status || 'new',
    number: order.number || null,
    ageSec: secs(order.time),
    preparingAgeSec: secs(order.preparingAt),
    prepMinutes: store.getPrepMinutes(restaurant.id),
    waiterAfterSec: Number(process.env.WAITER_AFTER_SEC) || 180
  });
});

/* A customer can cancel their own order, but only before the kitchen starts it. */
app.post(['/api/r/:slug/orders/:id/cancel', '/api/preview/:token/orders/:id/cancel'], rateLimit(60, 10 * 60 * 1000), (req, res) => {
  const restaurant = restaurantForCustomer(req);
  const order = restaurant && store.getOrder(req.params.id);
  if (!order || order.restaurantId !== restaurant.id) return res.status(404).json({ error: 'Order not found' });
  const status = order.status || 'new';
  if (status === 'cancelled') return res.json({ status: 'cancelled' });
  if (status !== 'new') return res.status(409).json({ error: 'The kitchen has already started this order' });
  store.setOrderStatus(order.id, restaurant.id, 'cancelled');
  notifyOrders(restaurant.id, 'cancelled');
  res.json({ status: 'cancelled' });
});

/* Order history as a spreadsheet file. Optional ?from= and ?to= (ISO timestamps). */
const REPORT_TZ = process.env.REPORT_TZ || 'Asia/Kolkata';
function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stops spreadsheet formulas typed by customers from running
  return '"' + s.replace(/"/g, '""') + '"';
}
app.get('/api/orders.csv', requireAuth, (req, res) => {
  const from = req.query.from ? new Date(String(req.query.from)) : null;
  const to = req.query.to ? new Date(String(req.query.to)) : null;
  if ((from && isNaN(from)) || (to && isNaN(to))) return res.status(400).send('Invalid date');
  const rows = store.listOrders(req.restaurantId)
    .filter(o => !o.test && (!from || new Date(o.time) >= from) && (!to || new Date(o.time) <= to));
  const lines = [['Order ID', 'Date', 'Time', 'Table', 'Status', 'Items', 'Total (INR)', 'Add-on revenue (INR)'].map(csvCell).join(',')];
  rows.forEach(o => {
    const d = new Date(o.time);
    const items = (o.items || []).map(it => it.dishName + (it.mods && it.mods.length ? ' (' + it.mods.join(', ') + ')' : '')).join(' | ');
    lines.push([
      o.id,
      d.toLocaleDateString('en-CA', { timeZone: REPORT_TZ }),
      d.toLocaleTimeString('en-GB', { timeZone: REPORT_TZ, hour12: false }),
      o.table || '', o.status || 'new', items, o.total, o.upsell
    ].map(csvCell).join(','));
  });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="explodish-orders.csv"');
  res.send('\ufeff' + lines.join('\r\n') + '\r\n');
});

/* Step 1.8: "Send a test order". A practice run through the real alert path (sound, tickets, Telegram, lock screen).
   Marked test: it never counts in stats, history or the CSV, and does not use an order number. */
app.post('/api/orders/test', requireAuth, rateLimit(30, 10 * 60 * 1000), (req, res) => {
  const restaurant = store.findById(req.restaurantId);
  if (!restaurant) return res.status(404).json({ error: 'Restaurant not found' });
  const order = {
    id: uid(), restaurantId: restaurant.id, time: new Date().toISOString(), status: 'new',
    table: 'TEST', test: true, number: null, total: 0, upsell: 0,
    items: [{ dishName: 'Sample Burger (practice)', price: 0, mods: ['No onion', '+ Extra cheese', 'Less spicy'], deltas: [], dishId: 'test', config: null, modifierChoices: [] }]
  };
  store.insertOrder(order);
  notifyOrders(restaurant.id, 'new');
  telegram.notifyNewOrder(order, restaurant);
  push.notifyNewOrder(order, restaurant);
  res.status(201).json(order);
});

telegram.mount(app, { requireAuth, rateLimit });
push.mount(app, { requireAuth, rateLimit });

/* Live order updates: every logged-in kitchen screen keeps one open connection.
   When an order is placed, changed or cancelled, we tell that restaurant's screens to refresh. */
const orderStreams = new Map(); // restaurantId -> Set of open responses
function notifyOrders(restaurantId, kind) {
  const set = orderStreams.get(restaurantId);
  if (!set) return;
  for (const res of set) { try { res.write(`event: orders\ndata: ${JSON.stringify({ kind })}\n\n`); } catch (e) {} }
}
app.get('/api/orders/stream', requireAuth, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  res.write('event: hello\ndata: {}\n\n');
  let set = orderStreams.get(req.restaurantId);
  if (!set) { set = new Set(); orderStreams.set(req.restaurantId, set); }
  set.add(res);
  const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 25000);
  req.on('close', () => { clearInterval(beat); set.delete(res); if (!set.size) orderStreams.delete(req.restaurantId); });
});

app.get('/api/orders', requireAuth, (req, res) => {
  res.json(store.listOrders(req.restaurantId));
});

/* ---------- QR codes (table entry point) ---------- */
/* Renders a QR PNG for whatever URL the caller supplies — the frontend
   builds the actual table URL (using its own origin, so this works behind
   any proxy/domain without the server needing to guess its own address)
   and just asks this endpoint to turn it into a scannable image. */
app.get('/api/qr', async (req, res) => {
  const text = req.query.text;
  if (!text || typeof text !== 'string') return res.status(400).json({ error: 'text query param is required' });
  if (text.length > 500) return res.status(400).json({ error: 'text is too long' });
  const size = Math.min(Math.max(parseInt(req.query.size) || 300, 100), 1000);
  try {
    const png = await QRCode.toBuffer(text, {
      type: 'png', width: size, margin: 1,
      color: { dark: '#241C15', light: '#FBF6E9' }
    });
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(png);
  } catch (e) {
    res.status(500).json({ error: 'Could not generate QR code' });
  }
});

/* ---------- Client-side routes ---------- */
/* These paths aren't real files — express.static won't match them, so we
   explicitly hand back index.html and let the frontend JS decide what to
   render based on window.location. Everything under /r/:slug is the public
   customer menu; /admin is the owner login + dashboard. */
app.get('/ops', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'ops.html'));
});
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('/p/:token', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('/r/:slug', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

/* ---------- Errors: always JSON, never a stack trace ---------- */
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large' });
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) return res.status(400).json({ error: 'Invalid JSON' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

/* Dev convenience only: a fresh database gets the demo owner account. */
if (store.restaurantCount() === 0 && process.env.NODE_ENV !== 'production') {
  store.createRestaurant({
    id: 'rest-demo', name: 'Demo Kitchen', email: 'owner@demo.test',
    passwordHash: bcrypt.hashSync('demo12345', 10), active: true, createdAt: new Date().toISOString()
  });
  console.log('Created demo account: owner@demo.test / demo12345');
}

const server = app.listen(PORT, () => {
  console.log(`Explodish menu app running at http://localhost:${PORT}`);
  if (!process.env.OPS_PASSWORD) console.log(process.env.NODE_ENV === 'production' ? 'WARNING: OPS_PASSWORD is not set, so /ops is switched off.' : 'Ops back-office: http://localhost:' + PORT + '/ops  (dev password: ' + OPS_DEV_PASSWORD + ')');
  if (process.env.NODE_ENV === 'production' && !process.env.PUBLIC_URL) console.warn('WARNING: PUBLIC_URL is not set. QR codes will use whatever address the owner opens admin from.');
  telegram.start();
  push.start();
  require('./backup').startSchedule();
});

/* Stop cleanly when the host restarts or updates the app: close live connections, then the database. */
let stopping = false;
function shutdown(signal) {
  if (stopping) return; stopping = true;
  console.log(signal + ': shutting down');
  for (const set of orderStreams.values()) for (const r of set) { try { r.end(); } catch (e) {} }
  server.close(() => { try { store.close(); } catch (e) {} process.exit(0); });
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', e => console.error('Unhandled rejection:', e));
