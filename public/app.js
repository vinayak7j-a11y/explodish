
/* ---------------- API helpers ---------------- */
/* Two families: public ones (a QR-scanning customer, no login, scoped to
   one restaurant by slug) and admin ones (cookie-authenticated, always
   scoped server-side to whichever restaurant is logged in — there's no
   admin call that takes a restaurant id, on purpose). */
async function apiGetRestaurant(slug){
  const r = await fetch(custBase(slug));
  if(!r.ok) return null;
  return r.json();
}
async function apiGetPublicDishes(slug){
  const r = await fetch(custBase(slug) + '/dishes');
  if(!r.ok) return [];
  return r.json();
}
async function apiCreatePublicOrder(slug, order){
  /* step 1.5: a timeout and clear error kinds, so the customer can always retry safely */
  const ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  const timer = ctl ? setTimeout(()=>ctl.abort(), 20000) : null;
  let r;
  try{
    r = await fetch(custBase(slug) + '/orders', {
      method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(order), signal: ctl ? ctl.signal : undefined
    });
  }catch(e){
    const err = new Error('Could not reach the server'); err.network = true; throw err;
  }finally{ if(timer) clearTimeout(timer); }
  if(!r.ok){
    const body = await r.json().catch(()=>({}));
    const err = new Error(body.error || 'Failed to place order');
    err.soldOut = body.soldOut;
    err.code = body.code;
    err.status = r.status;
    throw err;
  }
  try{ return await r.json(); }
  catch(e){ const err = new Error('The reply was cut off'); err.network = true; throw err; }
}

async function apiSetOrderStatus(id, status){
  const r = await fetch(`/api/orders/${id}/status`, {
    method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({status})
  });
  if(!r.ok) throw new Error('Failed to update order');
  return r.json();
}
async function apiSetSoldOut(id, soldOut){
  const r = await fetch(`/api/dishes/${id}/soldout`, {
    method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({soldOut})
  });
  if(!r.ok) throw new Error('Failed to update dish');
  return r.json();
}
async function apiMe(){
  const r = await fetch('/api/auth/me');
  if(!r.ok) return null;
  return r.json();
}
async function apiLogin(email, password){
  const r = await fetch('/api/auth/login', {
    method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({email, password})
  });
  const data = await r.json();
  if(!r.ok) throw new Error(data.error || 'Login failed');
  return data;
}
async function apiRegister(name, email, password, whatsapp, plan){
  const r = await fetch('/api/auth/register', {
    method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({name, email, password, whatsapp, plan})
  });
  const data = await r.json();
  if(!r.ok) throw new Error(data.error || 'Registration failed');
  return data;
}
async function apiLogout(){
  await fetch('/api/auth/logout', { method:'POST' });
}

async function apiGetDishes(){
  const r = await fetch('/api/dishes');
  return r.json();
}
async function apiCreateDish(dish){
  const r = await fetch('/api/dishes', {
    method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(dish)
  });
  if(!r.ok) throw new Error('Failed to save dish');
  return r.json();
}
async function apiUpdateDish(id, dish){
  const r = await fetch(`/api/dishes/${id}`, {
    method:'PUT', headers:{'Content-Type':'application/json'}, body: JSON.stringify(dish)
  });
  if(!r.ok) throw new Error('Failed to update dish');
  return r.json();
}
async function apiDeleteDish(id){
  const r = await fetch(`/api/dishes/${id}`, { method:'DELETE' });
  return r.json();
}
async function apiGetOrders(){
  const r = await fetch('/api/orders');
  return r.json();
}

function uid(){ return Math.random().toString(36).slice(2,10); }
function fmt(n){ return '₹' + Math.round(n).toLocaleString('en-IN'); }

/* ---------------- app state ---------------- */
let DISHES = [];
let ORDERS = [];
let CART = loadCart(); // restored from this phone if the page was refreshed
let activeTab = 'owner'; // admin route only — 'owner' | 'kitchen'
/* ---- Dish templates (free, no AI): pre-fill the owner form ---- */
const L = (name, unitPrice, maxQty, allergens, o) => Object.assign({ name, included:true, mandatory:false, unitPrice, maxQty, allergens: allergens||[] }, o||{});
const X = (name, unitPrice, allergens) => L(name, unitPrice, 2, allergens, { included:false });
const EXPLODISH_TEMPLATES = [
  { key:'veg-burger', label:'Veg burger', mode:'A', dietary:'veg', category:'Burgers', ingredients:[
    L('Bun', 0, 1, ['Gluten','Sesame'], {mandatory:true}), L('Veg patty', 40, 2, ['Gluten']), L('Lettuce', 10, 2), L('Tomato', 10, 2),
    L('Onion rings', 10, 2), L('Cheese slice', 20, 3, ['Dairy']), L('Eggless mayo sauce', 10, 2), X('Extra patty', 40, ['Gluten']), X('Jalapeños', 15) ] },
  { key:'paneer-wrap', label:'Paneer wrap', mode:'A', dietary:'veg', category:'Wraps', ingredients:[
    L('Wrap', 0, 1, ['Gluten'], {mandatory:true}), L('Paneer tikka', 40, 2, ['Dairy']), L('Onion', 5, 2), L('Capsicum', 5, 2),
    L('Mint chutney', 5, 2), X('Extra cheese', 20, ['Dairy']), X('Fries inside', 25) ] },
  { key:'sandwich', label:'Grilled sandwich', mode:'A', dietary:'veg', category:'Sandwiches', ingredients:[
    L('Bread', 0, 1, ['Gluten'], {mandatory:true}), L('Butter', 5, 2, ['Dairy']), L('Veg filling', 20, 2), L('Cheese slice', 20, 3, ['Dairy']),
    L('Green chutney', 5, 2), X('Extra cheese', 20, ['Dairy']), X('Corn', 15) ] },
  { key:'rice-bowl', label:'Rice bowl', mode:'A', dietary:'veg', category:'Bowls', ingredients:[
    L('Steamed rice', 20, 2, [], {mandatory:true}), L('Veg stir-fry', 30, 2, ['Soy']), L('Sauce', 10, 2, ['Soy']),
    X('Paneer cubes', 40, ['Dairy']) ] },
  { key:'paneer-curry', label:'Paneer curry', mode:'B', dietary:'veg', category:'Main course', ingredients:[
    {name:'Paneer', allergens:['Dairy']}, {name:'Tomato gravy', allergens:[]}, {name:'Cream', allergens:['Dairy']},
    {name:'Butter', allergens:['Dairy']}, {name:'Spices', allergens:[]}, {name:'Cashew paste', allergens:['Nuts']} ] },
  { key:'dal', label:'Dal tadka', mode:'B', dietary:'veg', category:'Main course', ingredients:[
    {name:'Yellow lentils', allergens:[]}, {name:'Ghee tadka', allergens:['Dairy']}, {name:'Onion & tomato', allergens:[]}, {name:'Spices', allergens:[]} ] },
  { key:'soup', label:'Soup', mode:'B', dietary:'veg', category:'Starters', ingredients:[
    {name:'Mixed vegetables', allergens:[]}, {name:'Vegetable stock', allergens:[]}, {name:'Black pepper', allergens:[]}, {name:'Butter', allergens:['Dairy']} ] },
  { key:'cold-drink', label:'Cold drink / shake', mode:'B', dietary:'veg', category:'Drinks', ingredients:[
    {name:'Fruit pulp', allergens:[]}, {name:'Milk', allergens:['Dairy']}, {name:'Sugar syrup', allergens:[]}, {name:'Ice', allergens:[]} ] },
  { key:'biryani', label:'Veg biryani', mode:'B', dietary:'veg', category:'Main course', ingredients:[
    {name:'Basmati rice', allergens:[]}, {name:'Mixed vegetables', allergens:[]}, {name:'Biryani masala', allergens:[]},
    {name:'Fried onions', allergens:[]}, {name:'Yogurt marinade', allergens:['Dairy']} ] }
];
/* ---- Allergen suggestions from ingredient names (free, no AI) ---- */
const ALLERGEN_RULES = [
  ['Dairy', /\b(milk|cheese|paneer|cream|butter|buttermilk|ghee|curd|yogh?urt|dahi|raita|lassi|malai|khoya|mawa|whey|kheer|kulfi|rabri|rabdi|mozzarella|cheddar|parmesan|ricotta|custard)\b/,
            /\b(coconut|almond|soy|soya|oat|rice|cashew) (milk|cream|butter)\b|\b(peanut|cocoa|shea) butter\b|\bbutter beans?\b|\bdairy[- ]free\b/g],
  ['Gluten', /\b(bun|buns|bread|breads|wrap|wraps|roti|chapati|chapatti|naan|paratha|parantha|kulcha|bhatura|bhature|puri|pav|pasta|noodles?|spaghetti|macaroni|maida|atta|wheat|tortilla|toast|croutons?|breadcrumbs?|breaded|batter|semolina|suji|rava|sooji|couscous|barley|seitan|samosa|soy sauce|brioche|pita|baguette|croissant|pizza base|pizza dough)\b/,
            /\b(rice|corn|ragi|jowar|bajra|glass|soba|millet) (noodles?|pasta|roti|bread|wraps?|bun|buns)\b|\blettuce wraps?\b|\bgluten[- ]free\b/g],
  ['Nuts', /\b(nuts?|cashews?|kaju|almonds?|badam|walnuts?|akhrot|pistachios?|pista|pecans?|hazelnuts?|macadamia|marzipan|praline|nutella)\b/,
           /\bnut[- ]free\b/g],
  ['Peanuts', /\b(peanuts?|groundnuts?|moongphali|mungfali|shengdana|satay)\b/, null],
  ['Soy', /\b(soy|soya|soybeans?|tofu|edamame|miso|tempeh)\b/, /\bsoy[- ]free\b/g],
  ['Sesame', /\b(sesame|til|tahini|gingelly|hummus)\b/, null],
  ['Mustard', /\b(mustard|kasundi)\b/, /\bmustard (greens?|leaves)\b/g]
];
function guessAllergens(name){
  const t = ' ' + String(name||'').toLowerCase().replace(/[^a-z0-9]+/g,' ') + ' ';
  const out = [];
  ALLERGEN_RULES.forEach(([allergen, include, exclude])=>{
    const s = exclude ? t.replace(exclude,' ') : t;
    if(include.test(s)) out.push(allergen);
  });
  return out;
}
const AUTO_ALLERGENS = new WeakMap(); // remembers what we suggested, so we never overwrite the owner's own edits
let allergenHintShown = false;
let ownerDraft = null; // dish being built in owner tab
let activeCategory = 'All'; // customer menu category filter
let activeDietary = 'All'; // 'All' | 'Veg' | 'Non-veg'
let jainOnly = false;
let excludedAllergens = new Set();
let tableQrCount = 12;
let showTableQrGrid = false;
let CURRENT_RESTAURANT = null; // set once logged in on the admin route
let PUBLIC_SLUG = null; // set on the customer route
let ORDERING_PAUSED = false; // the kitchen paused ordering (customer side)
const PREVIEW = new URLSearchParams(window.location.search).has('preview'); // owner's phone-frame preview: ordering is off

/* Table QR entry point: a table's QR code just links to this same page with
   ?table=N appended. Whatever table number is in the URL travels with any
   order placed this session, so the kitchen knows where it's going. */
const CURRENT_TABLE = (()=>{ const t = (new URLSearchParams(window.location.search).get('table') || '').trim(); return /^[A-Za-z0-9-]{1,8}$/.test(t) ? t : null; })();

/* ---------------- routing ----------------
   Three completely separate experiences share this one app.js:
   - /r/:slug   → public customer menu, no tabs, no admin UI exists here at all
   - /admin     → login form if not authenticated, else owner+kitchen tabs
   - anything else (/) → a tiny landing page pointing to /admin              */
function detectRoute(){
  const path = window.location.pathname;
  const m = path.match(/^\/r\/([a-z0-9-]+)\/?$/);
  const pm = path.match(/^\/p\/([A-Za-z0-9]{8,64})\/?$/);
  if(pm) return { type:'customer', preview:true, token:pm[1] };
  if(m) return { type:'customer', slug:m[1] };
  if(path === '/admin' || path.startsWith('/admin/')) return { type:'admin' };
  return { type:'landing' };
}
const ROUTE = detectRoute();
/* The customer-side API address: the normal one by restaurant slug, or the private preview one. */
function custBase(slug){ return ROUTE.preview ? '/api/preview/' + ROUTE.token : '/api/r/' + slug; }

function setMasthead(title, tag){
  const t = document.getElementById('mastheadTitle');
  const g = document.getElementById('mastheadTag');
  if(t) t.textContent = title;
  if(g) g.textContent = tag;
}
function showTableChip(){
  if(!CURRENT_TABLE) return;
  const tag = document.getElementById('mastheadTag');
  if(tag && !document.querySelector('.table-chip')){
    tag.insertAdjacentHTML('afterend', `<div class="table-chip">Table ${escapeHtml(CURRENT_TABLE)}</div>`);
  }
}

/* ---------------- init ---------------- */
(async function boot(){
  if(ROUTE.type === 'customer') return bootCustomer();
  if(ROUTE.type === 'admin') return bootAdmin();
  return bootLanding();
})();

function bootLanding(){
  setMasthead('Explodish', 'Digital menus that open up.');
  document.getElementById('panel').innerHTML = `
    <div class="landing">
      <p>This link doesn't point at a specific restaurant's menu — that
      usually means you scanned a table QR code meant for a different page,
      or typed the address by hand.</p>
      <a class="btn" href="/admin">Restaurant login</a>
    </div>
  `;
}

/* Private preview (the /p/<secret> link): a banner that says orders are practice orders and how long the link works. */
function showTokenPreviewBanner(restaurant){
  if(document.getElementById('previewBar')) return;
  const bar = document.createElement('div');
  bar.id = 'previewBar';
  bar.style.cssText = 'position:sticky;top:0;z-index:60;padding:8px 12px;background:#3a2a0a;color:#ffd866;font:600 13px/1.35 -apple-system,system-ui,sans-serif;border-bottom:1px solid #6b4b0f;text-align:center;';
  const until = restaurant.preview && restaurant.preview.until ? new Date(restaurant.preview.until) : null;
  const days = until ? Math.max(0, Math.ceil((until.getTime() - Date.now()) / 86400000)) : null;
  bar.textContent = 'PREVIEW for ' + restaurant.name + '. Orders placed here are practice orders and ring your own kitchen screen.'
    + (days !== null ? ' This private link works for ' + days + ' more day' + (days === 1 ? '' : 's') + '.' : '');
  document.body.prepend(bar);
}

/* Step 2.7: when a restaurant's plan has ended, customers still get its menu as a plain list (no exploding dishes, no ordering). */
function renderPlainMenu(restaurant){
  const groups = {};
  (DISHES || []).forEach(d=>{ const c = d.category || 'Menu'; (groups[c] = groups[c] || []).push(d); });
  const cats = Object.keys(groups);
  let html = '<div class="plain-menu" style="max-width:640px;margin:0 auto;padding:4px 4px 28px;">';
  if(!cats.length) html += '<div class="empty">The menu is empty right now.</div>';
  cats.forEach(c=>{
    html += '<h3 style="margin:22px 0 8px;font-size:15px;letter-spacing:.06em;text-transform:uppercase;color:var(--brass);">' + escapeHtml(c) + '</h3>';
    groups[c].forEach(d=>{
      const inc = (d.ingredients || []).filter(i=>i.included).map(i=>i.name);
      html += '<div style="display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid rgba(255,255,255,.08);">'
        + '<div style="min-width:0;"><div style="font-weight:700;">' + escapeHtml(d.name) + (d.soldOut ? ' <span style="font-weight:400;opacity:.7;">(sold out)</span>' : '') + '</div>'
        + (inc.length ? '<div style="font-size:12.5px;opacity:.7;margin-top:2px;">' + escapeHtml(inc.join(', ')) + '</div>' : '')
        + '</div><div style="font-weight:700;white-space:nowrap;">' + fmt(d.basePrice) + '</div></div>';
    });
  });
  html += '<div style="margin-top:22px;font-size:13px;opacity:.7;text-align:center;">Online ordering is not available right now. Please order at the counter.</div></div>';
  setMasthead(restaurant.name, 'Menu');
  document.getElementById('panel').innerHTML = html;
}

async function bootCustomer(){
  PUBLIC_SLUG = ROUTE.preview ? ROUTE.token : ROUTE.slug;
  const restaurant = await apiGetRestaurant(PUBLIC_SLUG);
  if(!restaurant && ROUTE.preview){
    setMasthead('Explodish', '');
    document.getElementById('panel').innerHTML =
      '<div class="empty">This preview link has ended or is not valid. Please ask Explodish for a new one.</div>';
    return;
  }
  if(!restaurant){
    setMasthead('Explodish', '');
    document.getElementById('panel').innerHTML =
      '<div class="empty">This menu isn\'t available right now. Please check with the restaurant.</div>';
    return;
  }
  setMasthead(restaurant.name, 'Open a dish. See inside it. Build it your way.');
  ORDERING_PAUSED = !!restaurant.orderingPaused; showPausedBanner();
  showTableChip();
  if(PREVIEW && typeof showPreviewBanner === 'function') showPreviewBanner();
  if(ROUTE.preview) showTokenPreviewBanner(restaurant);
  try{
    DISHES = await apiGetPublicDishes(PUBLIC_SLUG);
  }catch(e){
    document.getElementById('panel').innerHTML =
      '<div class="empty">Could not reach the server. Please try again in a moment.</div>';
    console.error(e);
    return;
  }
  if(restaurant.plain){ renderPlainMenu(restaurant); return; }
  renderCustomerPage();
}

/* "Get ready for your first customers": ticks itself from the data and disappears when everything is done. */
async function loadSetupCard(){
  const mount = document.getElementById('setupMount');
  if(!mount) return;
  let s;
  try{ const r = await fetch('/api/setup'); if(!r.ok) return; s = await r.json(); }catch(e){ return; }
  const n = Number(s.dishes) || 0, rev = Number(s.needsReview) || 0;
  const items = [
    { done: n >= 3, title: 'Add your menu', hint: n >= 3 ? n + ' dishes are on your menu.' : 'Add at least 3 dishes. Take a photo of your menu or paste it in "Add your menu" below.' },
    { done: n > 0 && rev === 0, title: 'Check the ingredients', hint: n === 0 ? 'Add your menu first.' : (rev ? rev + ' dish' + (rev === 1 ? ' needs' : 'es need') + ' its ingredients checked. Look for "Check ingredients" in the list below.' : 'All your dishes are checked.') },
    { done: !!s.alertsOn, title: 'Turn on kitchen alerts', hint: s.alertsOn ? 'Your phone will be told about every new order.' : 'So no order is missed, turn on lock-screen notifications or Telegram in Kitchen & dashboard.', go: !s.alertsOn },
    { done: !!s.testOrderSent, title: 'Send a test order', hint: s.testOrderSent ? 'You have seen an order arrive.' : 'In Kitchen & dashboard, press "Send a test order" and watch it arrive.', go: !s.testOrderSent },
    { done: !!s.live, title: 'Go live', hint: s.live ? 'Your menu is open to customers.' : 'Explodish opens your menu to customers after your private preview.' }
  ];
  const done = items.filter(i=>i.done).length;
  if(done === items.length){ mount.innerHTML = ''; return; }
  const rows = items.map(i=>
    '<div style="display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-top:1px solid rgba(255,255,255,.08);">'
    + '<div style="flex:0 0 22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;'
    + (i.done ? 'background:#2f7d4f;color:#fff;">&#10003;' : 'border:1.5px solid rgba(255,255,255,.35);">&nbsp;') + '</div>'
    + '<div style="min-width:0;flex:1;"><div style="font-weight:700;' + (i.done ? 'opacity:.7;' : '') + '">' + i.title + '</div>'
    + '<div style="font-size:13px;opacity:.75;margin-top:2px;">' + i.hint + '</div>'
    + (i.go ? '<button type="button" class="btn small secondary setup-go" style="margin-top:6px;">Open Kitchen &amp; dashboard</button>' : '')
    + '</div></div>').join('');
  mount.innerHTML = '<div class="section-card" id="setupCard"><h3>Get ready for your first customers</h3>'
    + '<div class="sc-desc" style="margin-bottom:6px;">' + done + ' of ' + items.length + ' done</div>' + rows + '</div>';
  mount.querySelectorAll('.setup-go').forEach(b=> b.addEventListener('click', ()=>{ activeTab = 'kitchen'; renderAdminTabs(); renderAdmin(); window.scrollTo(0, 0); }));
}

/* Change password. After a founder reset it opens by itself and asks for a new password (the temporary one is the "current" one). */
function accountCardHtml(){
  const r = CURRENT_RESTAURANT || {};
  if(r.viaOps) return '';
  const must = !!r.mustChangePassword;
  const box = 'width:100%;box-sizing:border-box;margin:4px 0 10px;padding:10px;border-radius:8px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.06);color:inherit;font-size:15px;';
  return '<div class="section-card" id="accountCard"><h3>' + (must ? 'Choose a new password' : 'Your password') + '</h3>'
    + '<div class="sc-desc">' + (must ? 'You are using a temporary password. Please choose your own now.' : 'Change the password you use to log in.') + '</div>'
    + (must ? '' : '<button class="btn secondary" id="pwToggle" type="button">Change password</button>')
    + '<div id="pwForm" style="display:' + (must ? 'block' : 'none') + ';margin-top:10px;">'
    + '<label style="font-size:13px;opacity:.8;">' + (must ? 'Temporary password' : 'Current password') + '</label><input type="password" id="pwCurrent" autocomplete="current-password" style="' + box + '">'
    + '<label style="font-size:13px;opacity:.8;">New password (at least 8 characters)</label><input type="password" id="pwNew" autocomplete="new-password" style="' + box + '">'
    + '<label style="font-size:13px;opacity:.8;">New password again</label><input type="password" id="pwNew2" autocomplete="new-password" style="' + box + '">'
    + '<div id="pwMsg" style="min-height:18px;font-size:13px;color:#ff9d8a;margin-bottom:8px;"></div>'
    + '<button class="btn" id="pwSave" type="button">Save new password</button></div></div>';
}
function wireAccountCard(){
  if(!document.getElementById('accountCard')) return;
  const form = document.getElementById('pwForm'), toggle = document.getElementById('pwToggle');
  if(toggle) toggle.addEventListener('click', ()=>{ form.style.display = form.style.display === 'none' ? 'block' : 'none'; });
  document.getElementById('pwSave').addEventListener('click', async ()=>{
    const msg = document.getElementById('pwMsg');
    msg.style.color = '#ff9d8a'; msg.textContent = '';
    const cur = document.getElementById('pwCurrent').value, n1 = document.getElementById('pwNew').value, n2 = document.getElementById('pwNew2').value;
    if(!cur || !n1){ msg.textContent = 'Please fill in all the boxes'; return; }
    if(n1 !== n2){ msg.textContent = 'The two new passwords are not the same'; return; }
    try{
      const r = await fetch('/api/auth/change-password', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ currentPassword: cur, newPassword: n1 }) });
      let data = {}; try{ data = await r.json(); }catch(e){}
      if(!r.ok) throw new Error(data.error || 'Could not change the password');
      msg.style.color = '#8fd19e'; msg.textContent = 'Password changed.';
      setTimeout(()=> window.location.reload(), 1200);
    }catch(e){ msg.textContent = e.message; }
  });
}

/* Where the restaurant is on its way to going live, shown at the top of the owner tools. */
function statusCardHtml(){
  const r = CURRENT_RESTAURANT || {};
  const st = r.status || 'live';
  const day = s => s ? new Date(s).toLocaleDateString(undefined, { day:'numeric', month:'short', year:'numeric' }) : '';
  let title = '', text = '';
  if(st === 'waiting'){
    title = 'We got your sign-up';
    text = 'We are getting your menu ready. You will get a private preview on WhatsApp. Until you go live, your menu is private and customers cannot open it.';
  }else if(st === 'building'){
    title = 'We are building your menu';
    text = 'You will get a private preview on WhatsApp when it is ready. Until you go live, your menu is private and customers cannot open it.';
  }else if(st === 'preview'){
    title = 'Your private preview is ready';
    text = 'Check your WhatsApp for the private link. Orders placed there are practice orders and ring your kitchen screen.'
      + (r.previewUntil ? ' The link works until ' + day(r.previewUntil) + '.' : '');
  }else if(r.phase === 'expired' || st === 'expired'){
    title = 'Your plan has ended';
    text = 'Customers now see a plain menu and cannot order. Message Explodish on WhatsApp to renew and switch the exploding menu and ordering back on.';
  }else if(r.phase === 'grace'){
    title = 'Your plan has ended: please renew';
    text = 'Your plan ended on ' + day(r.paidUntil) + '. Your menu and ordering keep working until ' + day(r.graceEndsOn) + '. Message Explodish on WhatsApp to renew.';
  }else if(r.phase === 'ending'){
    title = 'Your plan ends soon';
    text = 'Your plan ends on ' + day(r.paidUntil) + ' (' + (r.daysLeft === 0 ? 'today' : r.daysLeft + ' day' + (r.daysLeft === 1 ? '' : 's') + ' left') + '). Message Explodish on WhatsApp to renew.';
  }else if(r.paidUntil){
    title = 'You are live';
    text = 'Your menu is open to customers. Your plan is active until ' + day(r.paidUntil) + '.';
  }else{
    return '';
  }
  return '<div class="section-card" id="statusCard"><h3>' + title + '</h3><div class="sc-desc" style="margin-bottom:0;">' + text + '</div></div>';
}
function qrClosedNoticeHtml(){
  const st = (CURRENT_RESTAURANT && CURRENT_RESTAURANT.status) || 'live';
  if(['waiting','building','preview'].indexOf(st) === -1) return '';
  return '<div class="sc-desc" style="color:var(--rust);">Your menu is not live yet, so these codes will not open it for customers. Print them after you go live.</div>';
}

/* Founder view (opened from /ops): a banner on top, and a panel with the menu photos the owner uploaded. */
function renderOpsBanner(me){
  if(document.getElementById('opsBar')) return;
  function btn(text){
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = text;
    b.style.cssText = 'background:#f5a623;color:#2a1b08;border:0;border-radius:8px;padding:6px 12px;font-weight:700;font-size:13px;cursor:pointer;';
    return b;
  }
  const bar = document.createElement('div');
  bar.id = 'opsBar';
  bar.style.cssText = 'position:sticky;top:0;z-index:60;display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 12px;background:#3a2a0a;color:#ffd866;font:600 13px/1.3 -apple-system,system-ui,sans-serif;border-bottom:1px solid #6b4b0f;';
  const label = document.createElement('span');
  label.style.flex = '1';
  label.textContent = 'Founder view: you are editing ' + me.name;
  const photosBtn = btn('Menu photos');
  const backBtn = btn('Back to ops');
  bar.appendChild(label); bar.appendChild(photosBtn); bar.appendChild(backBtn);
  document.body.prepend(bar);

  const drawer = document.createElement('div');
  drawer.id = 'opsDrawer';
  drawer.style.cssText = 'display:none;position:fixed;top:46px;right:0;bottom:0;width:min(440px,92vw);z-index:70;background:#120c08;color:#f3e7d3;overflow:auto;padding:12px;box-shadow:-8px 0 24px rgba(0,0,0,.5);font:14px/1.4 -apple-system,system-ui,sans-serif;';
  const head = document.createElement('div');
  head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;';
  const title = document.createElement('strong');
  title.textContent = 'Menu photos from the owner';
  const closeBtn = btn('Close');
  head.appendChild(title); head.appendChild(closeBtn);
  const body = document.createElement('div');
  drawer.appendChild(head); drawer.appendChild(body);
  document.body.appendChild(drawer);

  let loaded = false;
  async function loadFiles(){
    body.textContent = 'Loading...';
    try{
      const r = await fetch('/api/ops/restaurants/' + encodeURIComponent(me.id) + '/files');
      if(!r.ok) throw new Error('Please log in to /ops again to see the photos');
      const files = await r.json();
      body.textContent = '';
      if(!files.length){ body.textContent = 'No files uploaded.'; return; }
      files.forEach((f, i)=>{
        const url = '/api/ops/restaurants/' + encodeURIComponent(me.id) + '/files/' + encodeURIComponent(f.name);
        const a = document.createElement('a');
        a.href = url; a.target = '_blank'; a.rel = 'noopener';
        a.style.cssText = 'display:block;margin-bottom:10px;color:#f5a623;font-weight:700;';
        if(f.type === 'pdf'){ a.textContent = 'Open PDF ' + (i + 1); }
        else{
          const img = document.createElement('img');
          img.src = url; img.alt = 'Menu photo ' + (i + 1);
          img.style.cssText = 'width:100%;border-radius:8px;border:1px solid #3b2d22;display:block;';
          a.appendChild(img);
        }
        body.appendChild(a);
      });
      loaded = true;
    }catch(e){ body.textContent = e.message; }
  }
  photosBtn.addEventListener('click', ()=>{
    const open = drawer.style.display === 'none';
    drawer.style.display = open ? 'block' : 'none';
    if(open && !loaded) loadFiles();
  });
  closeBtn.addEventListener('click', ()=>{ drawer.style.display = 'none'; });
  backBtn.addEventListener('click', async ()=>{
    try{ await fetch('/api/auth/logout', { method:'POST' }); }catch(e){}
    window.location.href = '/ops';
  });
}

async function bootAdmin(){
  const me = await apiMe();
  if(!me){
    setMasthead('Explodish', 'Restaurant admin');
    renderAuthGate();
    return;
  }
  CURRENT_RESTAURANT = me;
  setMasthead(me.name, 'Restaurant admin');
  if(me.viaOps){ renderOpsBanner(me); }
  renderAdminTabs();
  try{
    DISHES = await apiGetDishes();
    ORDERS = await apiGetOrders();
  }catch(e){
    document.getElementById('panel').innerHTML =
      '<div class="empty">Could not reach the server. Make sure <code>npm start</code> is running, then reload this page.</div>';
    console.error(e);
    return;
  }
  renderAdmin();
}

window.addEventListener('scroll', ()=>{
  document.body.classList.toggle('scrolled', window.scrollY > 8);
}, { passive:true });

document.addEventListener('keydown', (e)=>{
  if(e.key === 'Escape' && document.getElementById('detailOverlay')) closeDetail();
});

function triggerReflow(el){ void el.offsetWidth; }

/* Customer route: always the menu, no tab concept at all. */
function renderCustomerPage(){
  const panel = document.getElementById('panel');
  panel.innerHTML = customerView();
  attachCustomerHandlers();
  renderCartFab();
  panel.classList.remove('entering');
  triggerReflow(panel);
  panel.classList.add('entering');
  markImagesLoaded();
}

/* Admin route: switches between Owner tools and Kitchen — there is no
   "Menu" tab here on purpose; customers reach the menu only via /r/:slug. */
function renderAdminTabs(){
  const tabs = document.getElementById('tabs');
  tabs.style.display = 'flex';
  tabs.innerHTML = `
    <button class="tab ${activeTab==='owner'?'active':''}" data-tab="owner">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 20l9-9-9-9-9 9 9 9z"/><path d="M12 8v4l3 2"/></svg>
      Owner tools
    </button>
    <button class="tab ${activeTab==='kitchen'?'active':''}" data-tab="kitchen">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>
      Kitchen &amp; dashboard
    </button>
    <button class="tab" id="logoutTab" style="flex:0;">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>
    </button>
  `;
  tabs.querySelectorAll('.tab[data-tab]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      activeTab = btn.dataset.tab;
      renderAdminTabs();
      renderAdmin();
    });
  });
  document.getElementById('logoutTab').addEventListener('click', async ()=>{
    await apiLogout();
    window.location.reload();
  });
}

function renderAdmin(){
  const panel = document.getElementById('panel');
  syncNewCount();
  startKitchenPoll();
  if(activeTab==='owner'){ panel.dataset.manual = manualOpen() ? 'on' : 'off'; panel.innerHTML = ownerView(); attachOwnerHandlers(); }
  else { panel.innerHTML = kitchenView(); attachKitchenHandlers(); }
  panel.classList.remove('entering');
  triggerReflow(panel);
  panel.classList.add('entering');
  markImagesLoaded();
}

/* ---------------- auth gate (admin route, logged out) ---------------- */
function renderAuthGate(authMode){
  authMode = authMode || 'login';
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="auth-card">
      <div class="auth-tabs">
        <button class="auth-tab ${authMode==='login'?'active':''}" data-mode="login">Log in</button>
        <button class="auth-tab ${authMode==='register'?'active':''}" data-mode="register">Create account</button>
      </div>
      <div class="auth-error" id="authError" style="display:none;"></div>
      ${authMode==='register' ? `
        <div class="field"><label>Restaurant name</label><input type="text" id="authName" placeholder="e.g. Spice Route Kitchen"></div>
      ` : ''}
      <div class="field"><label>Email</label><input type="email" id="authEmail" placeholder="you@restaurant.com"></div>
      <div class="field"><label>Password</label><input type="password" id="authPassword" placeholder="${authMode==='register'?'At least 8 characters':''}"></div>
      ${authMode==='register' ? `
        <div class="field"><label>WhatsApp number</label><input type="tel" id="authWhatsapp" placeholder="e.g. 98765 43210" autocomplete="tel"></div>
        <div class="field"><label>Plan</label>
          <div class="auth-tabs" id="planPick" style="margin-bottom:0;">
            <button type="button" class="auth-tab active" data-plan="monthly">Monthly</button>
            <button type="button" class="auth-tab" data-plan="yearly">Yearly (discounted)</button>
          </div>
        </div>
        <div class="auth-hint" style="margin:0 0 12px;">Your private preview comes first. We send it to your WhatsApp.</div>
      ` : ''}
      <button class="btn" id="authSubmit" style="width:100%;margin-top:6px;">${authMode==='register'?'Create account':'Log in'}</button>
      ${authMode==='login' ? `<div class="auth-hint">Demo login: owner@demo.test / demo12345</div>` : ''}
    </div>
  `;
  panel.querySelectorAll('.auth-tab[data-mode]').forEach(btn=>{
    btn.addEventListener('click', ()=> renderAuthGate(btn.dataset.mode));
  });
  let chosenPlan = 'monthly';
  panel.querySelectorAll('#planPick .auth-tab').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      chosenPlan = btn.dataset.plan;
      panel.querySelectorAll('#planPick .auth-tab').forEach(b=> b.classList.toggle('active', b===btn));
    });
  });
  document.getElementById('authSubmit').addEventListener('click', async ()=>{
    const email = document.getElementById('authEmail').value.trim();
    const password = document.getElementById('authPassword').value;
    const errEl = document.getElementById('authError');
    errEl.style.display = 'none';
    try{
      if(authMode==='register'){
        const name = document.getElementById('authName').value.trim();
        if(!name){ throw new Error('Give your restaurant a name'); }
        const whatsapp = (document.getElementById('authWhatsapp').value || '').trim();
        if(!whatsapp){ throw new Error('Add your WhatsApp number so we can send your preview'); }
        await apiRegister(name, email, password, whatsapp, chosenPlan);
        renderSignupUpload();
        return;
      } else {
        await apiLogin(email, password);
      }
      window.location.reload();
    }catch(e){
      errEl.textContent = e.message;
      errEl.style.display = 'block';
    }
  });
}

/* ---------------- sign-up step 2: menu photo or PDF upload ---------------- */
function renderSignupUpload(){
  const MAX_BYTES = 10 * 1024 * 1024, MAX_FILES = 5;
  const OK_TYPES = ['image/jpeg','image/png','image/webp','application/pdf'];
  let done = 0;
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <div class="auth-card">
      <h2 style="margin:0 0 6px;font-size:18px;">Upload your menu</h2>
      <div class="auth-hint" style="text-align:left;margin:0 0 14px;opacity:1;">Take a clear photo of each menu page, or choose a PDF. Up to 5 files, 10 MB each. We build your menu from it and send you a private preview on WhatsApp.</div>
      <input type="file" id="menuFiles" accept="image/jpeg,image/png,image/webp,application/pdf" multiple style="display:none;">
      <button class="btn" id="menuPick" style="width:100%;">Choose photos or PDF</button>
      <div id="menuList" style="margin-top:12px;font-size:13px;"></div>
      <button class="btn secondary" id="menuDone" style="width:100%;margin-top:14px;">Skip for now</button>
    </div>`;
  const input = document.getElementById('menuFiles');
  const list = document.getElementById('menuList');
  const doneBtn = document.getElementById('menuDone');
  const pickBtn = document.getElementById('menuPick');
  function line(text, ok){
    const d = document.createElement('div');
    d.style.cssText = 'padding:6px 0;' + (ok === false ? 'color:#ff9d8a;' : ok === true ? 'color:#8fd19e;' : 'opacity:.8;');
    d.textContent = text;
    list.appendChild(d);
    return d;
  }
  function sizeText(n){ return n >= 1048576 ? (n/1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n/1024)) + ' KB'; }
  async function sendOne(file){
    if(done >= MAX_FILES){ line(file.name + ': you can upload up to 5 files', false); return; }
    if(file.size > MAX_BYTES){ line(file.name + ': bigger than 10 MB. Please choose a smaller photo or PDF', false); return; }
    if(file.type && !OK_TYPES.includes(file.type)){ line(file.name + ': please choose a JPG, PNG or WEBP photo, or a PDF', false); return; }
    const row = line('Uploading ' + file.name + ' ...');
    try{
      const r = await fetch('/api/menu-files', { method:'POST', headers:{'Content-Type': file.type || 'application/octet-stream'}, body: file });
      let data = {}; try{ data = await r.json(); }catch(e){}
      if(!r.ok) throw new Error(r.status === 413 ? 'bigger than 10 MB' : (data.error || 'upload failed'));
      done++;
      row.style.color = '#8fd19e';
      row.textContent = 'Uploaded ' + file.name + ' (' + sizeText(file.size) + ')';
      doneBtn.textContent = 'Continue to my dashboard';
    }catch(e){
      row.style.color = '#ff9d8a';
      row.textContent = file.name + ': ' + (e instanceof TypeError ? 'could not connect' : e.message) + '. Please try again';
    }
  }
  input.addEventListener('change', async ()=>{
    pickBtn.disabled = true; doneBtn.disabled = true;
    for(const f of Array.from(input.files)) await sendOne(f);
    input.value = ''; pickBtn.disabled = false; doneBtn.disabled = false;
  });
  pickBtn.addEventListener('click', ()=> input.click());
  doneBtn.addEventListener('click', ()=> window.location.reload());
}

function markImagesLoaded(){
  document.querySelectorAll('.dc-img, .detail-hero').forEach(img=>{
    if(img.complete) img.classList.add('loaded');
    else img.addEventListener('load', ()=> img.classList.add('loaded'), { once:true });
  });
}

let toastStack = null;
function toast(msg){
  if(!toastStack){
    toastStack = document.createElement('div');
    toastStack.className = 'toast-stack';
    toastStack.setAttribute('aria-live', 'polite');
    document.body.appendChild(toastStack);
  }
  const t = document.createElement('div');
  t.className='toast'; t.textContent = msg;
  toastStack.appendChild(t);
  setTimeout(()=>{
    t.classList.add('leaving');
    t.addEventListener('animationend', ()=> t.remove(), { once:true });
  }, 1800);
}

/* =========================================================
   CUSTOMER VIEW
   ========================================================= */

/* ---------------- Auto-rendered ingredient visuals ----------------
   Original artwork, not photography — a small set of glossy CSS-rendered
   "disc" shapes, auto-matched to whatever an owner types by keyword. No
   API, no cost, no copyright risk (unlike hotlinking real photos found on
   the web, which isn't licensed for use in a real product). Swappable
   later for real licensed photography per ingredient (e.g. via Unsplash's
   API, which does grant a commercial license) without touching the layout
   logic below — matchIngredientVisual() is the one seam that would change. */
const INGREDIENT_VISUALS = {
  bun:    { keywords:['bun','bread','bagel','bap','roll','tortilla','wrap','naan'], top:'#ffdc9e', mid:'#e8a94f', deep:'#b8792c' },
  patty:  { keywords:['patty','tikki','tikka','kebab','cutlet','falafel'], top:'#c9946a', mid:'#8a5a3c', deep:'#5c3c22' },
  cheese: { keywords:['cheese','cheddar','mozzarella','swiss','gouda'], top:'#ffe27a', mid:'#e8b93c', deep:'#b88a1f' },
  leafy:  { keywords:['lettuce','greens','spinach','basil','mint','herb','coriander','methi','cilantro'], top:'#c3d888', mid:'#8aa34f', deep:'#5c7331' },
  tomato: { keywords:['tomato','marinara','capsicum','bell pepper'], top:'#f28b7a', mid:'#d8543f', deep:'#a13a28' },
  onion:  { keywords:['onion','shallot'], top:'#f0e6d8', mid:'#d9c4a0', deep:'#b39a6e' },
  pickle: { keywords:['pickle','gherkin','jalape','olive'], top:'#a9c15a', mid:'#748a34', deep:'#4d5e20' },
  sauce:  { keywords:['sauce','mayo','ketchup','drizzle','dressing','aioli','chutney'], top:'#f2a35c', mid:'#d97a2e', deep:'#a8571c' },
  paneer: { keywords:['paneer','tofu','cottage cheese'], top:'#fdf6e6', mid:'#efe0bd', deep:'#d6c294' },
  cream:  { keywords:['cream','butter','ghee','malai','cashew'], top:'#fff6e0', mid:'#f5e2ad', deep:'#e0c576' },
  generic:{ keywords:[], top:'#e8dcc4', mid:'#c9b892', deep:'#a8945f' }
};
function matchIngredientVisual(name){
  const n = (name||'').toLowerCase();
  for(const key of Object.keys(INGREDIENT_VISUALS)){
    if(key==='generic') continue;
    if(INGREDIENT_VISUALS[key].keywords.some(k=>n.includes(k))) return key;
  }
  return 'generic';
}

/* Default ingredient quantities a dish starts with — shared by the card's
   assembled render, the detail overlay's live stack, and openDetail() so
   all three always agree on what "the default build" looks like. */
function defaultQtyConfig(dish){
  return dish.ingredients.map(ing=>({ id:ing.id, qty: ing.included?1:0 }));
}

/* Renders the exploded stack: a bun (if present) as bottom+top cap, every
   other present ingredient stacked between them by array order, each as a
   glossy disc. Fully derived from current qty state, so calling this again
   after a stepper click always reflects the live build — nothing to keep
   in sync by hand. Mode B dishes aren't "layered" by definition, so they
   get a simple bowl/glass icon instead of a stack. */
function renderExplodedStack(dish, config, opts){
  opts = opts || {};
  if(dish.mode!=='A') return renderModeBIcon(dish);

  const visible = dish.ingredients
    .map(ing=>({ ing, qty: (config.find(c=>c.id===ing.id)||{}).qty || 0 }))
    .filter(x=>x.qty>0);
  if(visible.length===0) return `<div class="stack-empty">Nothing on this build yet</div>`;

  let layers = visible.slice();
  const bunIdx = layers.findIndex(x=>matchIngredientVisual(x.ing.name)==='bun');
  let bunLayer = null;
  if(bunIdx>=0){ bunLayer = layers[bunIdx]; layers.splice(bunIdx,1); }

  const w = opts.compact ? 88 : 116;
  const baseH = opts.compact ? 15 : 19;
  const midH = Math.max(baseH-3, 9);
  /* layer-art v2 */
  let y = 0;
  const discs = [];
  const sc = w / 120;
  const put = (key, role, o)=>{
    const h = layerHeightV2(key, role, o.name) * sc, lw = layerWidthV2(key, role, o.name) * w;
    discs.push({ y, w: lw, h, name: o.name, id: o.id, qty: o.qty });
    y += h * 0.62;
  };
  if(bunLayer) put('bun', 'top', { name: bunLayer.ing.name, id: bunLayer.ing.id, qty: 1 });
  layers.forEach(x=> put(matchIngredientVisual(x.ing.name), '', { name: x.ing.name, id: x.ing.id, qty: x.qty }));
  if(bunLayer) put('bun', 'bottom', { name: bunLayer.ing.name, id: bunLayer.ing.id, qty: 1 });
  const totalH = y + discs[discs.length - 1].h * 0.38;

  const prev = (opts.interactive && window.__stackPrev && window.__stackPrev.id === dish.id) ? window.__stackPrev.q : null;
  const nowQ = {};
  const draggable = opts.interactive ? 'draggable-disc' : '';
  const inner = discs.map((L,i)=>{
    const v = INGREDIENT_VISUALS[matchIngredientVisual(L.name)];
    const badge = L.qty>1 ? `<span class="stack-badge">${L.qty}</span>` : '';
    nowQ[L.id] = L.qty;
    const isNew = opts.interactive && (!prev || (prev[L.id] || 0) < L.qty);
    return `<div class="stack-disc ${draggable}${isNew ? ' pop' : ''}" data-ing="${L.id}" style="--si:${i};--pd:${prev ? 0 : i * 55}ms;z-index:${discs.length - i};top:${L.y}px;left:${(w-L.w)/2}px;width:${L.w}px;height:${L.h}px;">${layerArt(L, v, i, discs.length)}${badge}</div>`;
  }).join('');
  if(opts.interactive) window.__stackPrev = { id: dish.id, q: nowQ };
  const fit = Math.max(1, Math.min(1.8, 282 / totalH));
  const cfit = Math.min(1.15, 112 / totalH); // menu card: shrink tall stacks so they are never cut off

  return `<div class="stack-wrap" style="height:${totalH}px;width:${w}px;--fit:${fit.toFixed(2)};--cfit:${cfit.toFixed(2)};">${inner}</div>`;
}

function renderModeBIcon(dish){
  const n = ((dish.category||'') + ' ' + (dish.name||'')).toLowerCase();
  const isDrink = /mocktail|drink|juice|cooler|shake|smoothie|lassi/.test(n);
  if(typeof modeBArtV2 === 'function') return `<div class="bowl-wrap">${modeBArtV2(dish)}</div>`;
  return `<div class="bowl-wrap">${isDrink ? '<div class="glass-icon"></div>' : '<div class="bowl-icon"></div>'}</div>`;
}

/* All allergens a dish carries by default — Mode A: only ingredients that
   start out included (a customer opting IN to an optional extra is making
   an aware choice, so it shouldn't count against the dish); Mode B: every
   listed ingredient, since those aren't optional. Used by the allergen
   exclude-filter below. */
function dishAllergens(dish){
  const set = new Set();
  dish.ingredients.forEach(ing=>{
    const counts = dish.mode==='A' ? ing.included : true;
    if(counts) (ing.allergens||[]).forEach(a=>set.add(a));
  });
  return set;
}

function dietaryDotHtml(dish){
  const cls = dish.dietary==='non-veg' ? 'dot-nonveg' : dish.dietary==='egg' ? 'dot-egg' : 'dot-veg';
  const title = dish.dietary==='non-veg' ? 'Non-veg' : dish.dietary==='egg' ? 'Contains egg' : 'Veg';
  return `<span class="diet-dot ${cls}" title="${title}"></span>`;
}

function customerView(){
  if(DISHES.length===0){
    return `<div class="empty">No dishes on the menu yet. Add one from Owner tools.</div>`;
  }

  const categories = ['All', ...new Set(DISHES.map(d=>d.category).filter(Boolean))];
  if(!categories.includes(activeCategory)) activeCategory = 'All';
  const allAllergens = [...new Set(DISHES.flatMap(d=>[...dishAllergens(d)]))].sort();

  const shown = DISHES.filter(d=>{
    if(activeCategory!=='All' && d.category!==activeCategory) return false;
    if(activeDietary==='Veg' && d.dietary==='non-veg') return false;
    if(activeDietary==='Non-veg' && d.dietary!=='non-veg') return false;
    if((jainOnly || excludedAllergens.size) && d.needsReview) return false; // unchecked imports cannot claim Jain or allergen-free
    if(jainOnly && !d.jainFriendly) return false;
    if(excludedAllergens.size){
      const da = dishAllergens(d);
      for(const a of excludedAllergens) if(da.has(a)) return false;
    }
    return true;
  });

  const pillsHtml = categories.length > 1 ? `<div class="category-bar">${
    categories.map(cat=>`<button class="cat-pill ${cat===activeCategory?'active':''}" data-cat="${escapeHtml(cat)}">${escapeHtml(cat)}</button>`).join('')
  }</div>` : '';

  const dietPillsHtml = `<div class="category-bar filter-bar">
    ${[].map(d=>`<button class="cat-pill diet-pill ${d===activeDietary?'active':''}" data-diet="${d}">${d==='All'?'All dishes':d}</button>`).join('')}
    <button class="cat-pill jain-pill ${jainOnly?'active':''}" id="jainToggle">Jain-friendly only</button>
    ${allAllergens.map(a=>`<button class="cat-pill allergen-pill ${excludedAllergens.has(a)?'active':''}" data-allergen="${escapeHtml(a)}">No ${escapeHtml(a)}</button>`).join('')}
  </div>`;

  const cards = shown.map(d=>`
    <div class="ticket dish-card${d.soldOut ? ' sold-out' : ''}" data-id="${d.id}">
      <div class="dc-media">
        ${d.image ? `<img class="dc-img" src="${d.image}" loading="lazy" decoding="async" alt="">` : `<div class="dc-render">${renderExplodedStack(d, defaultQtyConfig(d), {compact:true})}</div>`}
        <span class="dc-pill dc-mode">${d.mode==='A' ? 'Layered' : 'Ingredient view'}</span>
        <span class="dc-pill dc-price">${fmt(d.basePrice)}</span>
        ${d.soldOut ? '<span class="dc-pill dc-soldout">Sold out today</span>' : ''}
      </div>
      <div class="dc-body">
        ${d.category ? `<div class="dc-cat">${escapeHtml(d.category)}</div>` : ''}
        <div class="dc-name">${dietaryDotHtml(d)}${escapeHtml(d.name)}</div>
        <div class="dc-cta">${d.mode==='A' ? 'Build it your way →' : "See what's inside →"}</div>
      </div>
    </div>
  `).join('');

  const gridHtml = shown.length
    ? `<div class="menu-grid">${cards}</div>`
    : `<div class="empty">No dishes match these filters.</div>`;

  return `${pillsHtml}${dietPillsHtml}${gridHtml}${howItWorksStrip()}`;
}

function howItWorksStrip(){
  const steps = [
    { title:'Tap a dish', desc:'Open any card to see exactly what it\'s made of, before you order.' },
    { title:'Build it your way', desc:'Add, remove, or bump up ingredients — the price updates live as you go.' },
    { title:'See every change', desc:'Every tap logs a price delta, so nothing on the bill is ever a surprise.' }
  ];
  return `
    <div class="how-strip">
      ${steps.map((s,i)=>`
        <div class="how-step">
          <div class="how-num">${i+1}</div>
          <div class="how-title">${escapeHtml(s.title)}</div>
          <div class="how-desc">${escapeHtml(s.desc)}</div>
        </div>
      `).join('')}
    </div>
  `;
}

function attachCustomerHandlers(){
  document.querySelectorAll('.dish-card').forEach(el=>{
    el.addEventListener('click', ()=> openDetail(el.dataset.id));
  });
  document.querySelectorAll('.cat-pill:not(.diet-pill):not(.jain-pill):not(.allergen-pill)').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      activeCategory = btn.dataset.cat;
      renderCustomerPage();
    });
  });
  document.querySelectorAll('.diet-pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      activeDietary = btn.dataset.diet;
      renderCustomerPage();
    });
  });
  const jainBtn = document.getElementById('jainToggle');
  if(jainBtn) jainBtn.addEventListener('click', ()=>{ jainOnly = !jainOnly; renderCustomerPage(); });
  document.querySelectorAll('.allergen-pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const a = btn.dataset.allergen;
      if(excludedAllergens.has(a)) excludedAllergens.delete(a); else excludedAllergens.add(a);
      renderCustomerPage();
    });
  });
}

let currentDetail = null; // {dish, config, deltas}

function openDetail(dishId){
  const dish = DISHES.find(d=>d.id===dishId);
  if(!dish) return;
  window.__stackPrev = null; // so the build-up animation plays each time a dish opens
  let config;
  if(dish.mode==='A'){
    config = defaultQtyConfig(dish);
  } else {
    config = dish.ingredients.map((ing,i)=>({ index:i, swapChoice: ing.swappable ? 0 : null }));
  }
  const modifierChoices = {};
  (dish.modifiers||[]).forEach(mod=>{ modifierChoices[mod.id] = 0; }); // option 0 = default
  currentDetail = { dish, config, deltas: [], modifierChoices, firstRender:true, lastTotal:null, bumpIngId:null };
  renderDetailOverlay();
}

function closeDetail(){
  const ov = document.getElementById('detailOverlay');
  currentDetail = null;
  if(!ov) return;
  ov.classList.remove('open');
  ov.addEventListener('transitionend', ()=> ov.remove(), { once:true });
  // Fallback in case transitionend doesn't fire (e.g. reduced-motion 0-duration)
  setTimeout(()=>{ if(ov.isConnected) ov.remove(); }, 400);
}

/* Price contribution of a single Mode-A ingredient at a given quantity.
   Shared by computeTotal() and the dependency-cascade logic in adjustQty(),
   so both always agree on what a given qty is "worth". */
function ingredientContribution(dish, ing, qty){
  const baseline = ing.included ? 1 : 0;
  const diff = qty - baseline;
  if(diff >= 0) return diff * ing.unitPrice;
  return dish.removalRefund ? diff * ing.unitPrice : 0;
}

function computeTotal(){
  const {dish, config, modifierChoices} = currentDetail;
  let total = dish.basePrice;
  if(dish.mode==='A'){
    dish.ingredients.forEach(ing=>{
      const c = config.find(x=>x.id===ing.id);
      total += ingredientContribution(dish, ing, c.qty);
    });
  } else {
    dish.ingredients.forEach((ing,i)=>{
      if(ing.swappable){
        const c = config.find(x=>x.index===i);
        const opt = ing.swapOptions[c.swapChoice];
        if(opt) total += opt.price;
      }
    });
  }
  (dish.modifiers||[]).forEach(mod=>{
    const opt = mod.options[modifierChoices[mod.id]];
    if(opt) total += opt.priceDelta;
  });
  return total;
}

function renderDetailOverlay(){
  let old = document.getElementById('detailOverlay');
  if(old) old.remove();
  const {dish, firstRender} = currentDetail;
  const overlay = document.createElement('div');
  overlay.className='overlay'; overlay.id='detailOverlay';

  let bodyHtml = '';
  if(dish.mode==='A'){
    bodyHtml = dish.ingredients.map((ing,i)=>{
      const c = currentDetail.config.find(x=>x.id===ing.id);
      const priceLabel = ing.unitPrice>0 ? `${fmt(ing.unitPrice)} / unit` : 'No extra charge';
      const cascadeCls = firstRender ? 'explode-in' : '';
      const cascadeStyle = firstRender ? `style="--i:${i}"` : '';
      const bumpCls = currentDetail.bumpIngId===ing.id ? 'bump' : '';
      return `
      <div class="layer-item draggable-row ${cascadeCls}" data-ing="${ing.id}" ${cascadeStyle}>
        <div class="layer-drag-handle" aria-hidden="true">⠿</div>
        <div>
          <div class="layer-name">${escapeHtml(ing.name)} ${ing.mandatory?'<span class="badge">required</span>':''}</div>
          <div class="layer-sub">${priceLabel}${ing.allergens.length? ' · Contains: '+ing.allergens.join(', '):''}</div>
        </div>
        <div class="stepper" data-ing="${ing.id}">
          <button class="step-dec" aria-label="Remove one ${escapeHtml(ing.name)}" ${ing.mandatory && c.qty<=1 ? 'disabled':''} ${c.qty<=0?'disabled':''}>−</button>
          <span class="qty ${bumpCls}">${c.qty}</span>
          <button class="step-inc" aria-label="Add one ${escapeHtml(ing.name)}" ${c.qty>=ing.maxQty?'disabled':''}>+</button>
        </div>
      </div>`;
    }).join('');
  } else {
    bodyHtml = dish.ingredients.map((ing,i)=>{
      const allergenChips = ing.allergens.map(a=>`<span class="tag-chip allergen-chip">${a}</span>`).join('');
      let swapHtml = '';
      if(ing.swappable){
        const c = currentDetail.config.find(x=>x.index===i);
        swapHtml = `<select class="swap-select" data-idx="${i}">
          ${ing.swapOptions.map((o,oi)=>`<option value="${oi}" ${oi===c.swapChoice?'selected':''}>${escapeHtml(o.label)}${o.price? ' (+'+fmt(o.price)+')':''}</option>`).join('')}
        </select>`;
      }
      return `<div class="layer-item">
        <div>
          <span class="tag-chip">${escapeHtml(ing.name)}</span>${allergenChips}
        </div>
        <div>${swapHtml}</div>
      </div>`;
    }).join('');
  }

  const modifiersHtml = (dish.modifiers && dish.modifiers.length) ? `
    <div class="section-label">Make it yours</div>
    <div class="modifier-group-list">
      ${dish.modifiers.map(mod=>`
        <div class="modifier-group">
          <div class="modifier-name">${escapeHtml(mod.name)}</div>
          <div class="modifier-options">
            ${mod.options.map((opt,oi)=>`
              <button type="button" class="modifier-opt ${currentDetail.modifierChoices[mod.id]===oi?'active':''}" data-mod="${mod.id}" data-opt="${oi}">
                ${escapeHtml(opt.label)}${opt.priceDelta ? ` (${opt.priceDelta>0?'+':'−'}${fmt(Math.abs(opt.priceDelta))})` : ''}
              </button>
            `).join('')}
          </div>
        </div>
      `).join('')}
    </div>
  ` : '';

  const total = computeTotal();
  const prevTotal = currentDetail.lastTotal;
  const totalPulse = currentDetail.lastTotal !== null && currentDetail.lastTotal !== total;
  currentDetail.lastTotal = total;

  overlay.innerHTML = `
    <div class="detail">
      ${dish.image && currentDetail.showPhoto
        ? `<div class="detail-photo-wrap"><img class="detail-hero" src="${dish.image}" decoding="async" alt=""><button type="button" class="photo-toggle" id="photoToggle">Show layers</button></div>`
        : `<div class="detail-stack-stage"><div class="stack-stage-inner">${renderExplodedStack(dish, currentDetail.config, {compact:false, interactive:true})}</div>${dish.mode === 'A' ? '<div class="drag-hint">Tap +/− or drag ingredients to adjust</div>' : ''}${dish.image ? '<button type="button" class="photo-toggle" id="photoToggle">See photo</button>' : ''}</div>`}
      <div class="detail-body">
        <button class="detail-close" id="closeDetail" aria-label="Close">✕</button>
        <div class="detail-title-row"><h2>${dietaryDotHtml(dish)}${escapeHtml(dish.name)}</h2></div>
        <div class="base-price-note">Base price ${fmt(dish.basePrice)}${dish.mode==='A' ? (dish.removalRefund? ' · removing an ingredient lowers the price' : ' · removing an ingredient does not change the price') : ''}</div>
        ${dish.mode==='A' ? buildLevelHtml() : ''}
        <div class="section-label">${dish.mode==='A' ? 'Customise every layer' : "What's inside"}</div>
        ${bodyHtml}
        ${modifiersHtml}
        <div class="section-label">Price changes</div>
        <div class="delta-feed" id="deltaFeed"><div class="dempty">Adjust something above to see it here.</div></div>
      </div>
      <div class="detail-footer">
        <div class="running-total"><span class="rt-label">Total</span><span id="runningTotal" class="rt-value${totalPulse?' pulse':''}">${fmt(total)}</span></div>
        ${dish.soldOut ? '<button class="btn" disabled>Sold out today</button>' : '<button class="btn" id="addToCartBtn">Add to order</button>'}
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  const photoToggle = overlay.querySelector('#photoToggle');
  if(photoToggle) photoToggle.addEventListener('click', ()=>{ currentDetail.showPhoto = !currentDetail.showPhoto; renderDetailOverlay(); });
  if(firstRender){
    // True entrance: force one frame so the browser registers the closed
    // state before we flip to open, so the slide-up/cascade actually plays.
    requestAnimationFrame(()=> requestAnimationFrame(()=> overlay.classList.add('open')));
  } else {
    overlay.classList.add('open'); // re-render mid-interaction: already open, no replay
  }
  currentDetail.firstRender = false;
  currentDetail.bumpIngId = null;

  document.getElementById('closeDetail').addEventListener('click', closeDetail);
  overlay.addEventListener('click', (e)=>{ if(e.target===overlay) closeDetail(); });

  if(dish.mode==='A'){
    overlay.querySelectorAll('.stepper').forEach(step=>{
      const ingId = step.dataset.ing;
      const ing = dish.ingredients.find(x=>x.id===ingId);
      step.querySelector('.step-inc').addEventListener('click', ()=> adjustQty(ing, 1));
      step.querySelector('.step-dec').addEventListener('click', ()=> adjustQty(ing, -1));
    });
    attachDragHandlers(overlay, dish);
  } else {
    overlay.querySelectorAll('.swap-select').forEach(sel=>{
      sel.addEventListener('change', (e)=>{
        const idx = parseInt(e.target.dataset.idx);
        const ing = dish.ingredients[idx];
        const c = currentDetail.config.find(x=>x.index===idx);
        const oldOpt = ing.swapOptions[c.swapChoice];
        const newChoice = parseInt(e.target.value);
        const newOpt = ing.swapOptions[newChoice];
        c.swapChoice = newChoice;
        const priceDiff = newOpt.price - oldOpt.price;
        if(priceDiff !== 0){
          logDelta(`Swapped to ${newOpt.label}`, priceDiff);
        }
        renderDetailOverlay();
      });
    });
  }

  overlay.querySelectorAll('.modifier-opt').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const modId = btn.dataset.mod;
      const newOpt = parseInt(btn.dataset.opt);
      const mod = dish.modifiers.find(m=>m.id===modId);
      const oldOpt = currentDetail.modifierChoices[modId];
      if(oldOpt === newOpt) return;
      const priceDiff = mod.options[newOpt].priceDelta - mod.options[oldOpt].priceDelta;
      currentDetail.modifierChoices[modId] = newOpt;
      if(priceDiff !== 0){
        logDelta(`${mod.name}: ${mod.options[newOpt].label}`, priceDiff);
      }
      renderDetailOverlay();
    });
  });

  renderDeltaFeed();
  const addBtnEl = document.getElementById('addToCartBtn'); if(addBtnEl) addBtnEl.addEventListener('click', addCurrentToCart);
  animateTotal(prevTotal, total);
  updateBuildLevel();
}

function adjustQty(ing, dir){
  const c = currentDetail.config.find(x=>x.id===ing.id);
  const newQty = c.qty + dir;
  if(newQty < 0 || newQty > ing.maxQty) return;
  if(ing.mandatory && newQty < 1) return;
  const oldQty = c.qty;
  c.qty = newQty;
  currentDetail.bumpIngId = ing.id;
  hapticTick();
  logQtyChange(ing, oldQty, newQty);
  if(newQty === 0 && oldQty > 0){
    cascadeDependents(ing);
  }
  renderDetailOverlay();
}

/* Drag-and-drop is a second input method layered on top of the tap steppers,
   not a replacement — both call the same adjustQty(), so the pricing and
   cascade logic never has to know which one triggered a change. Built on
   Pointer Events (not the HTML5 Drag and Drop API) since native DnD doesn't
   work reliably on touch, and this is a phone-first, QR-scanned product. */
function attachDragHandlers(overlay, dish){
  const DRAG_THRESHOLD = 40; // px of intentional movement before it commits

  // Drag a stack disc DOWN, off the stack, to remove one unit.
  overlay.querySelectorAll('.stack-disc.draggable-disc').forEach(disc=>{
    let startY=0, dragging=false, moved=false;
    disc.style.touchAction = 'none';
    disc.addEventListener('pointerdown', (e)=>{
      dragging = true; moved = false; startY = e.clientY;
      try{ disc.setPointerCapture(e.pointerId); }catch(err){}
    });
    disc.addEventListener('pointermove', (e)=>{
      if(!dragging) return;
      const dy = e.clientY - startY;
      if(Math.abs(dy) > 6) moved = true;
      if(dy > 0) disc.style.transform = `translateY(${Math.min(dy,80)}px) scale(${Math.max(1-Math.min(dy,80)/260,0.75)})`;
    });
    const endDrag = (e)=>{
      if(!dragging) return;
      dragging = false;
      const dy = e.clientY - startY;
      disc.style.transform = '';
      if(!moved || dy <= DRAG_THRESHOLD) return;
      const ing = dish.ingredients.find(x=>x.id===disc.dataset.ing);
      if(!ing) return;
      const c = currentDetail.config.find(x=>x.id===ing.id);
      if(ing.mandatory && c.qty<=1){ toast(`${ing.name} can't be removed`); return; }
      adjustQty(ing, -1);
    };
    disc.addEventListener('pointerup', endDrag);
    disc.addEventListener('pointercancel', endDrag);
  });

  // Drag a layer row UP, toward the stack, to add one unit.
  overlay.querySelectorAll('.layer-item.draggable-row').forEach(row=>{
    let startY=0, dragging=false, moved=false;
    row.addEventListener('pointerdown', (e)=>{
      if(e.target.closest('.stepper')) return; // let the +/- buttons behave normally
      dragging = true; moved = false; startY = e.clientY;
      try{ row.setPointerCapture(e.pointerId); }catch(err){}
    });
    row.addEventListener('pointermove', (e)=>{
      if(!dragging) return;
      const dy = e.clientY - startY;
      if(Math.abs(dy) > 6) moved = true;
      if(dy < 0){
        row.classList.add('dragging');
        row.style.transform = `translateY(${Math.max(dy,-60)}px)`;
      }
    });
    const endDrag = (e)=>{
      if(!dragging) return;
      dragging = false;
      const dy = e.clientY - startY;
      row.classList.remove('dragging');
      row.style.transform = '';
      if(!moved || dy >= -DRAG_THRESHOLD) return;
      const ing = dish.ingredients.find(x=>x.id===row.dataset.ing);
      if(!ing) return;
      const c = currentDetail.config.find(x=>x.id===ing.id);
      if(c.qty >= ing.maxQty){ toast(`Already at the max for ${ing.name}`); return; }
      adjustQty(ing, 1);
    };
    row.addEventListener('pointerup', endDrag);
    row.addEventListener('pointercancel', endDrag);
  });
}

function logQtyChange(ing, oldQty, newQty){
  const dish = currentDetail.dish;
  const deltaAmt = ingredientContribution(dish, ing, newQty) - ingredientContribution(dish, ing, oldQty);
  const dir = newQty > oldQty ? 1 : -1;
  if(deltaAmt !== 0){
    const label = dir>0 ? `+ ${ing.name}` : (dish.removalRefund ? `Removed ${ing.name}` : `− ${ing.name}`);
    logDelta(label, deltaAmt);
  } else if(dir<0 && !dish.removalRefund){
    logDelta(`Removed ${ing.name} (no price change)`, 0, true);
  }
}

/* Dependency rules: if a layer's `requires` list includes an ingredient that
   just got fully removed, auto-remove that layer too (unless it's mandatory —
   mandatory layers can't be removed by any path, so we leave it and tell the
   customer why). Cascades through chains (A needs B needs C) via a queue. */
function cascadeDependents(startIng){
  const {dish, config} = currentDetail;
  const queue = [{ id: startIng.id, name: startIng.name }];
  const alreadyCascaded = new Set();
  while(queue.length){
    const { id: parentId, name: parentName } = queue.shift();
    dish.ingredients.forEach(dep=>{
      if(alreadyCascaded.has(dep.id)) return;
      if(!dep.requires || !dep.requires.includes(parentId)) return;
      const c = config.find(x=>x.id===dep.id);
      if(!c || c.qty<=0) return;
      if(dep.mandatory){
        toast(`${dep.name} needs ${parentName}, but it's marked required — remove it manually if needed.`);
        return;
      }
      const oldQty = c.qty;
      c.qty = 0;
      alreadyCascaded.add(dep.id);
      const deltaAmt = ingredientContribution(dish, dep, 0) - ingredientContribution(dish, dep, oldQty);
      if(deltaAmt !== 0){
        logDelta(`Also removed ${dep.name} (needs ${parentName})`, deltaAmt);
      } else {
        logDelta(`Also removed ${dep.name} (needs ${parentName}, no price change)`, 0, true);
      }
      queue.push({ id: dep.id, name: dep.name });
    });
  }
}

function logDelta(label, amount, noChange){
  currentDetail.deltas.push({label, amount, noChange});
}

function renderDeltaFeed(){
  const feed = document.getElementById('deltaFeed');
  if(!feed) return;
  if(currentDetail.deltas.length===0){ feed.innerHTML = '<div class="dempty">Adjust something above to see it here.</div>'; return; }
  feed.innerHTML = currentDetail.deltas.slice().reverse().map((d,i)=>{
    const cls = d.noChange ? '' : (d.amount>=0 ? 'pos' : 'neg');
    const amtStr = d.noChange ? '₹0' : (d.amount>=0? '+ '+fmt(d.amount) : '− '+fmt(Math.abs(d.amount)));
    const newCls = i===0 ? 'new' : '';
    return `<div class="drow ${newCls}"><span>${escapeHtml(d.label)}</span><span class="damt ${cls}">${amtStr}</span></div>`;
  }).join('');
}

function addCurrentToCart(){
  const {dish, config, deltas, modifierChoices} = currentDetail;
  const total = computeTotal();
  let mods = [];
  if(dish.mode==='A'){
    dish.ingredients.forEach(ing=>{
      const c = config.find(x=>x.id===ing.id);
      const baseline = ing.included?1:0;
      if(c.qty > baseline) mods.push(`+${c.qty-baseline} ${ing.name}`);
      if(c.qty < baseline) mods.push(`No ${ing.name}`);
    });
  } else {
    dish.ingredients.forEach((ing,i)=>{
      if(ing.swappable){
        const c = config.find(x=>x.index===i);
        const opt = ing.swapOptions[c.swapChoice];
        if(c.swapChoice !== 0) mods.push(`${ing.name}: ${opt.label}`);
      }
    });
  }
  (dish.modifiers||[]).forEach(mod=>{
    const oi = modifierChoices[mod.id];
    if(oi !== 0) mods.push(`${mod.name}: ${mod.options[oi].label}`);
  });
  CART.push({ dishName: dish.name, price: total, mods, deltas: deltas.filter(d=>!d.noChange),
    dishId: dish.id, config: config.map(c=>({...c})), modifierChoices: {...modifierChoices} });
  toast('Added to order');
  closeDetail();
  renderCartFab();
  const fab = document.getElementById('cartFab');
  fab.classList.remove('bump');
  triggerReflow(fab);
  fab.classList.add('bump');
}

function renderCartFab(){
  saveCart();
  const fab = document.getElementById('cartFab');
  if(CART.length===0){ fab.style.display='none'; hideCart(); return; }
  fab.style.display='block';
  const total = CART.reduce((s,i)=>s+i.price,0);
  fab.textContent = `Order (${CART.length}) · ${fmt(total)}`;
  fab.onclick = toggleCartPanel;
}
function hideCart(){ document.getElementById('cartPanel').style.display='none'; }
function drawCartPanel(){
  const cp = document.getElementById('cartPanel');
  const total = CART.reduce((s,i)=>s+i.price,0);
  cp.innerHTML = CART.map((item,i)=>`
    <div class="cart-line">
      <div class="cl-top"><span>${escapeHtml(item.dishName)}</span><span>${fmt(item.price)}</span></div>
      ${item.mods.length? `<div class="cl-mods">${item.mods.map(escapeHtml).join(' · ')}</div>`:''}
      <div class="cl-actions">
        <button type="button" class="cl-btn" data-cart-act="more" data-i="${i}" aria-label="Add another ${escapeHtml(item.dishName)}">+ Another</button>
        <button type="button" class="cl-btn cl-remove" data-cart-act="remove" data-i="${i}" aria-label="Remove ${escapeHtml(item.dishName)}">Remove</button>
      </div>
    </div>
  `).join('') + `
    <div class="cl-total"><span>Total</span><span>${fmt(total)}</span></div>
    <div style="padding-top:10px;">
      <button class="btn" style="width:100%;" id="placeOrderBtn">Place order</button>
    </div>
  `;
  document.getElementById('placeOrderBtn').addEventListener('click', placeOrder);
  cp.querySelectorAll('[data-cart-act]').forEach(b=>b.addEventListener('click', ()=>{
    const i = Number(b.dataset.i);
    if(b.dataset.cartAct === 'remove'){ CART.splice(i, 1); }
    else {
      if(CART.length >= 50){ toast('That is the most items one order can hold.'); return; }
      CART.splice(i + 1, 0, JSON.parse(JSON.stringify(CART[i])));
    }
    renderCartFab();
    if(CART.length) drawCartPanel();
  }));
}
function toggleCartPanel(){
  const cp = document.getElementById('cartPanel');
  if(cp.style.display==='block'){ cp.style.display='none'; return; }
  cp.style.display='block';
  drawCartPanel();
}

let placingOrder = false;
async function placeOrder(){
  if(PREVIEW){ toast('Preview only. Ordering is switched off here.'); return; }
  if(placingOrder || !CART.length) return;
  placingOrder = true;
  const btn = document.getElementById('placeOrderBtn');
  if(btn){ btn.disabled = true; btn.textContent = 'Sending…'; }
  try{ await placeOrderNow(); }
  finally{
    placingOrder = false;
    if(btn && document.body.contains(btn)){ btn.disabled = false; btn.textContent = 'Place order'; }
  }
}
async function placeOrderNow(){
  const order = {
    items: CART,
    total: CART.reduce((s,i)=>s+i.price,0),
    upsell: CART.reduce((s,i)=> s + i.deltas.reduce((a,d)=>a+Math.max(d.amount,0),0), 0),
    table: CURRENT_TABLE || null
  };
  if(ORDERING_PAUSED){ await refreshPaused(); if(ORDERING_PAUSED){ showOrderProblem('paused'); return; } }
  order.clientId = orderAttemptId(order); // same cart = same id, so a retry can never make a second order
  if(typeof navigator !== 'undefined' && navigator.onLine === false){ showOrderProblem('offline'); return; }
  try{
    const saved = await apiCreatePublicOrder(PUBLIC_SLUG, order);
    clearOrderAttempt(); clearOrderProblem();
    ORDERS.push(saved);
    if(saved && saved.id) trackMyOrder(saved.id);
  }catch(e){
    if(e.soldOut){ clearOrderProblem(); toast('Sorry, just sold out: ' + e.soldOut.join(', ') + '. Please remove it from your order.'); }
    else if(e.code==='menu_changed'){ clearOrderAttempt(); clearOrderProblem(); CART = []; renderCartFab(); toast(e.message); refreshMenu(); }
    else if(e.code==='ordering_paused'){ ORDERING_PAUSED = true; showPausedBanner(); showOrderProblem('paused'); }
    else if(e.status === 429){ showOrderProblem('busy'); }
    else if(e.status >= 400 && e.status < 500){ showOrderProblem('rejected', e.message); }
    else { showOrderProblem('network'); }
    console.error(e);
    return;
  }
  CART = [];
  renderCartFab();
  toast('Order sent to the kitchen');
}

function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

/* =========================================================
   OWNER VIEW
   ========================================================= */
function blankDraft(){
  return { id:null, name:'', mode:'A', basePrice:'', category:'', image:null, removalRefund:false, dietary:'veg', jainFriendly:false, ingredients:[], modifiers:[] };
}
if(!ownerDraft) ownerDraft = blankDraft();

function ownerView(){
  const managedList = DISHES.map(d=>`
    <div class="dish-manage-row" data-id="${d.id}">
      ${d.image? `<img src="${d.image}">` : `<div class="ph"></div>`}
      <div style="flex:1;">
        <div class="dname">${dietaryDotHtml(d)}${escapeHtml(d.name)}<span class="badge">${d.mode==='A'?'Layered':'Ingredient view'}</span>${d.soldOut ? '<span class="badge" style="background:var(--rust);color:#fff;">Sold out</span>' : ''}</div>
        <div class="dmeta">${fmt(d.basePrice)} · ${d.ingredients.length} ingredients tagged${d.needsReview ? ' · <strong style="color:var(--brass);">Check ingredients</strong>' : ''}</div>
      </div>
      ${d.needsReview ? '<button class="btn small mark-checked">Mark checked</button>' : ''}
      <button class="btn secondary small soldout-dish">${d.soldOut ? 'Mark available' : 'Mark sold out'}</button>
      <button class="btn secondary small edit-dish">Edit</button>
      <button class="btn secondary small delete-dish" style="color:var(--rust);">Delete</button>
    </div>
  `).join('');

  return `
    ${statusCardHtml()}
    <div id="setupMount"></div>
    ${accountCardHtml()}
    ${importCardHtml()}
    ${typeof previewCardHtml === 'function' ? previewCardHtml() : ''}
    <div class="section-card manual-sec">
      <h3>1 · Photo &amp; basics</h3>
      <div class="sc-desc">Upload a photo and name the dish. A clean, top-down or 3/4 shot works best.</div>
      <div class="photo-upload">
        ${ownerDraft.image ? `<img src="${ownerDraft.image}">` : `<div class="ph-placeholder">No photo</div>`}
        <div>
          <label class="btn small file-btn" for="photoInput">${ownerDraft.image ? 'Change photo' : 'Choose photo'}</label>
          <input type="file" id="photoInput" accept="image/*" class="sr-only-file">
          <div style="font-size:11.5px;color:var(--ink-soft);margin-top:8px;">Under 3MB.</div>
        </div>
      </div>
      <div class="field-row" style="margin-top:16px;">
        <div class="field"><label>Dish name</label><input type="text" id="dishName" value="${escapeHtml(ownerDraft.name)}" placeholder="e.g. Paneer Tikka Wrap"></div>
        <div class="field"><label>Category</label><input type="text" id="dishCategory" value="${escapeHtml(ownerDraft.category)}" placeholder="e.g. Wraps"></div>
      </div>
      <div class="field-row">
        <div class="field">
          <label>Dietary type</label>
          <select id="dishDietary">
            <option value="veg" ${ownerDraft.dietary==='veg'?'selected':''}>Veg</option>
          </select>
        </div>
        <div class="field">
          <label>&nbsp;</label>
          <label class="chk" style="padding:10px 0;"><input type="checkbox" id="dishJain" ${ownerDraft.jainFriendly?'checked':''}> Jain-friendly (no onion/garlic/root veg)</label>
        </div>
      </div>
    </div>

    <div class="section-card manual-sec">
      <h3>2 · Pricing &amp; view</h3>
      <div class="sc-desc">Set the base price, the removal rule, and how customers see this dish.</div>
      <div class="field-row">
        <div class="field"><label>Base price (₹)</label><input type="number" id="dishBase" value="${ownerDraft.basePrice}" placeholder="199"></div>
        <div class="field">
          <label>If a customer removes an included ingredient</label>
          <select id="removalPolicy">
            <option value="no" ${!ownerDraft.removalRefund?'selected':''}>Price stays the same</option>
            <option value="yes" ${ownerDraft.removalRefund?'selected':''}>Lower the price</option>
          </select>
        </div>
      </div>
      <div class="field" style="margin-bottom:2px;">
        <label>How should customers see this dish?</label>
        <div class="mode-choice">
          <div class="mode-btn ${ownerDraft.mode==='A'?'selected':''}" data-mode="A">
            <div class="mtitle">Exploded layers</div>
            <div class="mdesc">For burgers, wraps, sandwiches, bowls — anything built in stackable parts.</div>
          </div>
          <div class="mode-btn ${ownerDraft.mode==='B'?'selected':''}" data-mode="B">
            <div class="mtitle">Ingredient view</div>
            <div class="mdesc">For curries, soups, mixed dishes — full transparency, with swaps where allowed.</div>
          </div>
        </div>
      </div>
    </div>

    <div class="section-card manual-sec">
      <h3>3 · ${ownerDraft.mode==='A' ? 'Layers' : 'Ingredients'}</h3>
      <div class="sc-desc">${ownerDraft.mode==='A' ? 'Every layer a customer can see and adjust.' : "Everything that's in the dish."}</div>
      <div class="field" style="margin-bottom:14px;"><label>Start from a template (optional)</label>
        <select id="templateSelect"><option value="">Choose a dish type to pre-fill…</option>${EXPLODISH_TEMPLATES.map(t=>`<option value="${t.key}">${t.label}</option>`).join('')}</select></div>
      <div id="ingredientList">${ownerDraft.mode==='A' ? renderIngredientRowsA() : renderIngredientRowsB()}</div>
      <button class="btn btn-add small" id="addIngredientBtn" style="margin-top:12px;">+ Add ${ownerDraft.mode==='A'?'layer':'ingredient'}</button>
    </div>

    <div class="section-card manual-sec">
      <h3>4 · Modifiers <span style="font-weight:400;font-size:11.5px;color:var(--ink-soft);">(optional)</span></h3>
      <div class="sc-desc">Non-ingredient choices like spice level or portion size. The first option in each group is what customers start with by default.</div>
      <div id="modifierList">${renderModifierGroups()}</div>
      <button class="btn btn-add small" id="addModifierBtn" style="margin-top:12px;">+ Add modifier group</button>
    </div>

    <div class="manual-sec" style="margin-bottom:28px;display:flex;gap:10px;">
      <button class="btn" id="saveDishBtn">${ownerDraft.id ? 'Save changes' : 'Publish to menu'}</button>
      <button class="btn secondary" id="resetDraftBtn">Clear form</button>
    </div>

    <div class="section-card">
      <h3>Your menu (${DISHES.length})</h3>
      <div class="sc-desc">Everything currently published to the Menu tab.</div>
      ${DISHES.length? managedList : '<div class="empty">Nothing published yet.</div>'}
    </div>

    <div class="section-card" id="qrSection">
      <h3>Table QR codes</h3>${qrClosedNoticeHtml()}
      <div class="sc-desc">Print one per table. Scanning it opens this same menu with the table number attached, so orders show up on the kitchen ticket as "Table 7" instead of a bare order ID — no app, no login, just a link.</div>
      <div class="field-row" style="align-items:flex-end;">
        <div class="field"><label>Number of tables</label><input type="number" id="tableCount" value="${tableQrCount}" min="1" max="200"></div>
        <button class="btn" id="genQrBtn" style="height:41px;">Generate</button>
      </div>
      ${showTableQrGrid ? `
        <div class="qr-toolbar"><button class="btn secondary small" id="printQrBtn">Print all</button></div>
        <div id="qrNote">${qrNoteHtml()}</div><div class="qr-grid" id="qrGrid">${renderQrGrid()}</div>
      ` : ''}
    </div>
  `;
}

let PUBLIC_BASE = null; // the public address from the server (PUBLIC_URL), once known
function qrBase(){ return (PUBLIC_BASE || window.location.origin).replace(/\/+$/, ''); }
function qrNoteHtml(){
  const base = qrBase();
  const local = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(base);
  return local
    ? `<div class="sc-desc" style="color:var(--brass);font-weight:600;">These codes open <b>${escapeHtml(base)}</b>, which only works on this network. Open this page from your public address (or set PUBLIC_URL) before you print them.</div>`
    : `<div class="sc-desc">These codes open <b>${escapeHtml(base)}</b></div>`;
}
async function loadPublicBase(){
  PUBLIC_BASE = '';
  try{ const r = await fetch('/api/config'); if(r.ok){ const j = await r.json(); PUBLIC_BASE = j.publicUrl || ''; } }catch(e){}
  const g = document.getElementById('qrGrid'); if(g) g.innerHTML = renderQrGrid();
  const n = document.getElementById('qrNote'); if(n) n.innerHTML = qrNoteHtml();
}
function renderQrGrid(){
  const origin = qrBase();
  const slug = CURRENT_RESTAURANT.slug;
  let out = '';
  for(let n=1; n<=tableQrCount; n++){
    const url = `${origin}/r/${slug}?table=${n}`;
    out += `<div class="qr-card">
      <img src="/api/qr?text=${encodeURIComponent(url)}&size=220" width="110" height="110" alt="QR code for table ${n}">
      <div class="qr-label">Table ${n}</div>
    </div>`;
  }
  return out;
}

function renderIngredientRowsA(){
  if(ownerDraft.ingredients.length===0) return '<div class="empty">No layers yet — add the first one below.</div>';
  return ownerDraft.ingredients.map((ing,i)=>{
    const others = ownerDraft.ingredients.filter((o,oi)=>oi!==i);
    const requiresBlock = others.length ? `
      <div class="ing-requires-row" style="grid-column:1/6;">
        <span class="ing-requires-label">Auto-remove this layer if the customer removes:</span>
        <div class="ing-requires-chips">
          ${others.map(o=>`<button type="button" class="requires-chip ${(ing.requires||[]).includes(o.id)?'active':''}" data-i="${i}" data-ref="${o.id}">${escapeHtml(o.name||'Untitled layer')}</button>`).join('')}
        </div>
      </div>
    ` : '';
    return `
    <div class="ingredient-row" data-i="${i}">
      <input type="text" class="ing-name" value="${escapeHtml(ing.name||'')}" placeholder="Layer name">
      <input type="number" class="ing-price" value="${ing.unitPrice??0}" placeholder="₹/extra unit">
      <input type="number" class="ing-maxqty" value="${ing.maxQty??1}" placeholder="Max qty" min="1">
      <label class="chk"><input type="checkbox" class="ing-included" ${ing.included?'checked':''}> Included by default</label>
      <button class="remove-ing" data-i="${i}" aria-label="Remove this row">✕</button>
      <label class="chk" style="grid-column:1/2;"><input type="checkbox" class="ing-mandatory" ${ing.mandatory?'checked':''}> Can't be removed</label>
      <input type="text" class="ing-allergens" style="grid-column:2/5;" placeholder="Allergens, comma separated" value="${(ing.allergens||[]).join(', ')}">
      ${requiresBlock}
    </div>`;
  }).join('');
}
function renderModifierGroups(){
  if(!ownerDraft.modifiers || ownerDraft.modifiers.length===0){
    return '<div class="empty">No modifiers yet — e.g. spice level, portion size, sweetness.</div>';
  }
  return ownerDraft.modifiers.map((mod,mi)=>`
    <div class="modifier-group-edit" data-mi="${mi}">
      <div class="modifier-group-head">
        <input type="text" class="mod-name" value="${escapeHtml(mod.name||'')}" placeholder="e.g. Spice level">
        <button class="remove-mod" data-mi="${mi}">✕ Remove group</button>
      </div>
      <div class="mod-options-list">
        ${mod.options.map((opt,oi)=>`
          <div class="mod-option-row" data-mi="${mi}" data-oi="${oi}">
            <input type="text" class="mod-opt-label" value="${escapeHtml(opt.label||'')}" placeholder="Option label${oi===0?' (default)':''}">
            <input type="number" class="mod-opt-price" value="${opt.priceDelta??0}" placeholder="₹ delta">
            <button class="remove-mod-opt" data-mi="${mi}" data-oi="${oi}" aria-label="Remove this option">✕</button>
          </div>
        `).join('')}
      </div>
      <button type="button" class="btn btn-add small add-mod-opt" data-mi="${mi}">+ Add option</button>
    </div>
  `).join('');
}

function swapText(ing){
  return (ing.swapOptions || []).map(o => o.label + (o.price ? ' ' + (o.price > 0 ? '+' : '') + o.price : '')).join(', ');
}
function parseSwapText(str){
  return String(str || '').split(',').map(x => x.trim()).filter(Boolean).map(x => {
    const m = x.match(/^(.*?)\s*([+-]\s*\u20b9?\s*\d+(?:\.\d+)?)?$/);
    const label = ((m && m[1]) ? m[1] : x).trim().slice(0, 40);
    const price = (m && m[2]) ? Number(m[2].replace(/[^0-9.+-]/g, '')) : 0;
    return { label, price: isFinite(price) ? price : 0 };
  }).filter(o => o.label);
}
function renderIngredientRowsB(){
  if(ownerDraft.ingredients.length===0) return '<div class="empty">No ingredients yet \u2014 add the first one below.</div>';
  return ownerDraft.ingredients.map((ing,i)=>`
    <div class="ingredient-row" style="grid-template-columns:1.4fr 2fr auto;" data-i="${i}">
      <input type="text" class="ing-name" value="${escapeHtml(ing.name||'')}" placeholder="Ingredient name">
      <input type="text" class="ing-allergens" placeholder="Allergens, comma separated" value="${(ing.allergens||[]).join(', ')}">
      <button class="remove-ing" data-i="${i}" aria-label="Remove this row">\u2715</button>
      <label style="grid-column:1/-1;display:flex;gap:8px;align-items:center;font-size:13px;"><input type="checkbox" class="ing-swappable" ${ing.swappable ? 'checked' : ''}> Customer can swap this</label>
      ${ing.swappable ? `<input type="text" class="ing-swaps" style="grid-column:1/-1;" placeholder="Options, first is the default, e.g. Paneer, Tofu +40, Mushroom +30" value="${escapeHtml(swapText(ing))}">` : ''}
    </div>
  `).join('');
}

function attachOwnerHandlers(){
  wireImport();
  if(PUBLIC_BASE === null) loadPublicBase();
  if(typeof wirePreview === 'function') wirePreview();
  document.getElementById('photoInput').addEventListener('change', (e)=>{
    const file = e.target.files[0];
    if(!file) return;
    if(file.size > 3*1024*1024){ toast('Photo too large — please use one under 3MB'); return; }
    const reader = new FileReader();
    reader.onload = ()=>{ ownerDraft.image = reader.result; renderAdmin(); };
    reader.readAsDataURL(file);
  });
  document.getElementById('dishName').addEventListener('input', e=> ownerDraft.name = e.target.value);
  document.getElementById('dishCategory').addEventListener('input', e=> ownerDraft.category = e.target.value);
  document.getElementById('dishDietary').addEventListener('change', e=> ownerDraft.dietary = e.target.value);
  document.getElementById('dishJain').addEventListener('change', e=> ownerDraft.jainFriendly = e.target.checked);
  document.getElementById('dishBase').addEventListener('input', e=> ownerDraft.basePrice = e.target.value);
  document.getElementById('removalPolicy').addEventListener('change', e=> ownerDraft.removalRefund = (e.target.value==='yes'));

  document.querySelectorAll('.mode-btn').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const newMode = btn.dataset.mode;
      if(newMode !== ownerDraft.mode){ ownerDraft.mode = newMode; ownerDraft.ingredients = []; renderAdmin(); }
    });
  });

  const templateSelect = document.getElementById('templateSelect');
  if(templateSelect) templateSelect.addEventListener('change', ()=>{
    const t = EXPLODISH_TEMPLATES.find(x=>x.key===templateSelect.value);
    if(!t) return;
    if(ownerDraft.ingredients.length && !confirm('This will replace the ingredients you have entered so far. Continue?')){ templateSelect.value=''; return; }
    ownerDraft.mode = t.mode;
    ownerDraft.dietary = t.dietary;
    ownerDraft.jainFriendly = false;
    if(!ownerDraft.category) ownerDraft.category = t.category;
    ownerDraft.ingredients = t.ingredients.map(i=> Object.assign({}, i, { id: uid(), allergens: (i.allergens||[]).slice() }));
    renderAdmin();
    toast('Template loaded — edit names, prices and allergens to match your dish');
  });
  document.getElementById('addIngredientBtn').addEventListener('click', ()=>{
    if(ownerDraft.mode==='A'){
      ownerDraft.ingredients.push({id:uid(), name:'', included:true, mandatory:false, unitPrice:0, maxQty:2, allergens:[]});
    } else {
      ownerDraft.ingredients.push({name:'', allergens:[], swappable:false, swapOptions:[]});
    }
    renderAdmin();
  });

  document.querySelectorAll('.remove-ing').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const idx = parseInt(btn.dataset.i);
      const removedId = ownerDraft.ingredients[idx].id;
      ownerDraft.ingredients.splice(idx,1);
      ownerDraft.ingredients.forEach(ing=>{
        if(ing.requires) ing.requires = ing.requires.filter(r=>r!==removedId);
      });
      renderAdmin();
    });
  });

  document.querySelectorAll('.requires-chip').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const i = parseInt(btn.dataset.i);
      const refId = btn.dataset.ref;
      const ing = ownerDraft.ingredients[i];
      ing.requires = ing.requires || [];
      const idx = ing.requires.indexOf(refId);
      if(idx>=0) ing.requires.splice(idx,1); else ing.requires.push(refId);
      renderAdmin();
    });
  });

  document.querySelectorAll('#ingredientList .ingredient-row').forEach(row=>{
    const i = parseInt(row.dataset.i);
    const ing = ownerDraft.ingredients[i];
    const nameEl = row.querySelector('.ing-name');
    if(nameEl) nameEl.addEventListener('input', e=>{
      ing.name = e.target.value;
      const aEl = row.querySelector('.ing-allergens');
      const current = ing.allergens || [];
      const prev = AUTO_ALLERGENS.get(ing) || [];
      const untouched = current.length===0 || (current.length===prev.length && current.every(a=>prev.includes(a)));
      if(untouched && aEl){
        const guess = guessAllergens(ing.name);
        ing.allergens = guess;
        AUTO_ALLERGENS.set(ing, guess);
        aEl.value = guess.join(', ');
        if(guess.length && !allergenHintShown){ allergenHintShown = true; toast('Allergens suggested from the name — please double-check them'); }
      }
    });
    const allergEl = row.querySelector('.ing-allergens');
    if(allergEl) allergEl.addEventListener('input', e=> ing.allergens = e.target.value.split(',').map(s=>s.trim()).filter(Boolean));
    if(ownerDraft.mode==='A'){
      row.querySelector('.ing-price').addEventListener('input', e=> ing.unitPrice = parseFloat(e.target.value)||0);
      row.querySelector('.ing-maxqty').addEventListener('input', e=> ing.maxQty = parseInt(e.target.value)||1);
      row.querySelector('.ing-included').addEventListener('change', e=> ing.included = e.target.checked);
      row.querySelector('.ing-mandatory').addEventListener('change', e=> ing.mandatory = e.target.checked);
    } else {
      const sw = row.querySelector('.ing-swappable');
      if(sw) sw.addEventListener('change', e=>{ ing.swappable = e.target.checked; if(!ing.swapOptions) ing.swapOptions = []; renderAdmin(); });
      const so = row.querySelector('.ing-swaps');
      if(so) so.addEventListener('input', e=> ing.swapOptions = parseSwapText(e.target.value));
    }
  });

  document.getElementById('addModifierBtn').addEventListener('click', ()=>{
    ownerDraft.modifiers = ownerDraft.modifiers || [];
    ownerDraft.modifiers.push({ id: uid(), name:'', options:[{label:'', priceDelta:0},{label:'', priceDelta:0}] });
    renderAdmin();
  });

  document.querySelectorAll('.remove-mod').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      ownerDraft.modifiers.splice(parseInt(btn.dataset.mi),1);
      renderAdmin();
    });
  });

  document.querySelectorAll('.add-mod-opt').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      ownerDraft.modifiers[parseInt(btn.dataset.mi)].options.push({label:'', priceDelta:0});
      renderAdmin();
    });
  });

  document.querySelectorAll('.remove-mod-opt').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const mi = parseInt(btn.dataset.mi), oi = parseInt(btn.dataset.oi);
      if(ownerDraft.modifiers[mi].options.length<=1){ toast('A modifier group needs at least one option'); return; }
      ownerDraft.modifiers[mi].options.splice(oi,1);
      renderAdmin();
    });
  });

  document.querySelectorAll('#modifierList .modifier-group-edit').forEach(group=>{
    const mi = parseInt(group.dataset.mi);
    const mod = ownerDraft.modifiers[mi];
    const nameEl = group.querySelector('.mod-name');
    if(nameEl) nameEl.addEventListener('input', e=> mod.name = e.target.value);
    group.querySelectorAll('.mod-option-row').forEach(row=>{
      const oi = parseInt(row.dataset.oi);
      row.querySelector('.mod-opt-label').addEventListener('input', e=> mod.options[oi].label = e.target.value);
      row.querySelector('.mod-opt-price').addEventListener('input', e=> mod.options[oi].priceDelta = parseFloat(e.target.value)||0);
    });
  });

  document.getElementById('saveDishBtn').addEventListener('click', saveDraft);
  document.getElementById('resetDraftBtn').addEventListener('click', ()=>{ ownerDraft = blankDraft(); renderAdmin(); });

  document.querySelectorAll('.edit-dish').forEach(btn=>{
    btn.addEventListener('click', (e)=>{
      const id = e.target.closest('.dish-manage-row').dataset.id;
      const dish = DISHES.find(d=>d.id===id);
      ownerDraft = JSON.parse(JSON.stringify(dish));
      window.scrollTo(0,0);
      renderAdmin();
    });
  });
  document.querySelectorAll('.soldout-dish').forEach(btn=>{
    btn.addEventListener('click', async (e)=>{
      const id = e.target.closest('.dish-manage-row').dataset.id;
      const dish = DISHES.find(d=>d.id===id);
      if(!dish) return;
      btn.disabled = true;
      try{
        const updated = await apiSetSoldOut(id, !dish.soldOut);
        dish.soldOut = !!updated.soldOut;
        renderAdmin();
        toast(dish.soldOut ? dish.name + ' is now marked sold out' : dish.name + ' is available again');
      }catch(err){
        toast('Could not update the dish — check your connection');
        btn.disabled = false;
      }
    });
  });
  document.querySelectorAll('.delete-dish').forEach(btn=>{
    btn.addEventListener('click', async (e)=>{
      const id = e.target.closest('.dish-manage-row').dataset.id;
      try{
        if(!confirm('Delete "' + ((DISHES.find(d=>d.id===id)||{}).name || 'this dish') + '" for good?')) return;
        await apiDeleteDish(id);
        DISHES = DISHES.filter(d=>d.id!==id);
        renderAdmin();
      }catch(err){
        toast('Could not delete — check the server is running');
        console.error(err);
      }
    });
  });

  wireAccountCard();
  loadSetupCard();
  document.getElementById('tableCount').addEventListener('input', e=>{
    tableQrCount = Math.max(1, Math.min(200, parseInt(e.target.value)||1));
  });
  document.getElementById('genQrBtn').addEventListener('click', ()=>{
    showTableQrGrid = true;
    renderAdmin();
    const section = document.getElementById('qrSection');
    if(section && section.scrollIntoView) section.scrollIntoView({ behavior:'smooth', block:'start' });
  });
  const printBtn = document.getElementById('printQrBtn');
  if(printBtn) printBtn.addEventListener('click', ()=> window.print());
}

async function saveDraft(){
  if(!ownerDraft.name.trim()){ toast('Give the dish a name first'); return; }
  if(!ownerDraft.basePrice || parseFloat(ownerDraft.basePrice) <= 0){ toast('Set a base price'); return; }
  if(ownerDraft.ingredients.length===0){ toast('Tag at least one ingredient'); return; }
  if(ownerDraft.mode==='A' && ownerDraft.ingredients.some(i=>!i.name.trim())){ toast('Every layer needs a name'); return; }
  if(ownerDraft.mode==='B' && ownerDraft.ingredients.some(i=>!i.name.trim())){ toast('Every ingredient needs a name'); return; }
  if(ownerDraft.mode==='B' && ownerDraft.ingredients.some(i=>i.swappable && (!i.swapOptions || i.swapOptions.length < 2))){ toast('A swappable ingredient needs at least two options, like "Paneer, Tofu +40"'); return; }

  const clean = JSON.parse(JSON.stringify(ownerDraft));
  clean.basePrice = parseFloat(clean.basePrice);
  clean.needsReview = false; // saved by hand means checked
  if(clean.mode==='B') clean.ingredients.forEach(i=>{ if(!i.swappable){ i.swappable = false; i.swapOptions = []; } });

  try{
    if(clean.id){
      const updated = await apiUpdateDish(clean.id, clean);
      const idx = DISHES.findIndex(d=>d.id===updated.id);
      DISHES[idx] = updated;
    } else {
      delete clean.id;
      const created = await apiCreateDish(clean);
      DISHES.push(created);
    }
  }catch(err){
    toast('Could not save — check the server is running');
    console.error(err);
    return;
  }

  toast('Dish published to the menu');
  ownerDraft = blankDraft();
  renderAdmin();
}

/* =========================================================
   KITCHEN / DASHBOARD VIEW
   ========================================================= */
function kitchenView(){ return kitchenViewBase() + historyCard(); }
function kitchenViewBase(){
  const todayStr = new Date().toDateString();
  const todayOrders = ORDERS.filter(o=> !o.test && o.status!=='cancelled' && new Date(o.time).toDateString()===todayStr);
  const totalOrders = todayOrders.length;
  const totalRevenue = todayOrders.reduce((s,o)=>s+o.total,0);
  const totalUpsell = todayOrders.reduce((s,o)=>s+o.upsell,0);

  const ingCount = {};
  ORDERS.filter(o=>!o.test && o.status!=='cancelled').forEach(o=> o.items.forEach(it=> it.deltas.forEach(d=>{
    if(d.amount>0){
      const key = d.label.replace(/^\+ /,'');
      ingCount[key] = (ingCount[key]||0)+1;
    }
  })));
  const topIngredients = Object.entries(ingCount).sort((a,b)=>b[1]-a[1]).slice(0,5);

  const statusRank = { new: 0, preparing: 1, ready: 2 };
  const modClass = m => /^(no |without |skip |\u2212|-)/i.test(m.trim()) ? 'mod-remove' : (/^\+/.test(m.trim()) ? 'mod-add' : 'mod-other');
  const recentTickets = ORDERS.filter(o=>!['done','cancelled'].includes(o.status||'new'))
    .slice().sort((a,b)=> (statusRank[a.status||'new'] - statusRank[b.status||'new']) || (new Date(a.time) - new Date(b.time)))
    .slice(0,12).map(o=>{
      const mins = Math.max(0, Math.round((Date.now() - new Date(o.time).getTime())/60000));
      return `
    <div class="ticket ticket-card">
      <div class="ticket-head"><span class="th-table">${o.table ? `TABLE ${escapeHtml(String(o.table))}` : 'NO TABLE'}</span><span>${o.test ? 'TEST ORDER' : 'Order ' + (o.number ? '#' + o.number : o.id)} \u00b7 ${new Date(o.time).toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'})} \u00b7 ${mins} min ago</span><button type="button" class="print-ticket" data-id="${escapeHtml(o.id)}" title="Print this ticket">Print</button></div>
      ${o.items.map(it=>`
        <div class="ticket-line"><strong>${escapeHtml(it.dishName)}</strong></div>
        ${it.mods.map(m=>`<div class="ticket-line tl-mod ${modClass(m)}">${escapeHtml(m)}</div>`).join('')}
      `).join('')}
      <div class="ticket-line" style="text-align:right;font-weight:700;margin-top:6px;">${fmt(o.total)}</div>
      ${statusControls(o)}
    </div>
  `;}).join('');

  const icons = {
    orders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/></svg>',
    revenue: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></svg>',
    upsell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 17l6-6 4 4 8-8M21 7v6M21 7h-6"/></svg>',
    dishes: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M7 3v6M5 3v6a2 2 0 002 2 2 2 0 002-2V3M17 3v18M17 3a4 4 0 00-4 4v4h4"/></svg>'
  };

  return `
    <div class="section-card">
      <h3>Live orders</h3>
      <div class="sc-desc">What the kitchen actually needs to see for each order.</div>
      ${recentTickets || '<div class="empty">No orders yet.</div>'}
    </div>

    ${typeof rushCardHtml === 'function' ? rushCardHtml() : ''}
    ${timingCardHtml()}
    ${typeof pushCardHtml === 'function' ? pushCardHtml() : ''}
    ${telegramCardHtml()}
    <div class="section-card">
      <h3>Today at a glance</h3>
      <div class="sc-desc">Orders placed today, counted from midnight.</div>
      <div class="stat-grid">
        <div class="stat-box"><div class="stat-icon">${icons.orders}</div><div><div class="sv">${totalOrders}</div><div class="sl">Orders placed</div></div></div>
        <div class="stat-box"><div class="stat-icon">${icons.revenue}</div><div><div class="sv">${fmt(totalRevenue)}</div><div class="sl">Total revenue</div></div></div>
        <div class="stat-box"><div class="stat-icon">${icons.upsell}</div><div><div class="sv">${fmt(totalUpsell)}</div><div class="sl">Revenue from add-ons</div></div></div>
        <div class="stat-box"><div class="stat-icon">${icons.dishes}</div><div><div class="sv">${DISHES.length}</div><div class="sl">Dishes on menu</div></div></div>
      </div>
    </div>

    <div class="section-card">
      <h3>Most-added extras</h3>
      <div class="sc-desc">What customers actually pay to add — the case for bundling as an upsell.</div>
      ${topIngredients.length ? topIngredients.map(([name,count],i)=>`
        <div class="top-ing-row"><span class="rank">${i+1}</span><span class="ting-name">${escapeHtml(name)}</span><span class="ting-count">${count} order${count>1?'s':''}</span></div>
      `).join('') : '<div class="empty">No customisation data yet — place an order from the Menu tab.</div>'}
    </div>

  `;
}
const ORDER_FLOW = {
  new:       { label:'New',       next:'preparing', btn:'Start preparing' },
  preparing: { label:'Preparing', next:'ready',     btn:'Mark ready' },
  ready:     { label:'Ready',     next:'done',      btn:'Mark served' }
};
function statusControls(o){
  const st = o.status || 'new';
  const step = ORDER_FLOW[st];
  return `<div class="ticket-status" style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:10px;">
    <span class="status-badge status-${st}" style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:3px 9px;border-radius:999px;background:rgba(127,127,127,.2);">${step ? step.label : 'Done'}</span>
    <span style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">${step ? `<button class="btn small status-btn" data-order="${escapeHtml(o.id)}" data-next="${step.next}">${step.btn}</button><button class="btn secondary small cancel-btn" data-order="${escapeHtml(o.id)}">Cancel</button>` : ''}</span>
  </div>`;
}
let kitchenPoll = null, kitchenStream = null, streamOpen = false, lastOrdersOk = Date.now(), lastOrdersTry = 0;
function setConnBar(lost){
  let bar = document.getElementById('connBar');
  if(!lost){ if(bar) bar.remove(); return; }
  if(bar) return;
  bar = document.createElement('div');
  bar.id = 'connBar'; bar.setAttribute('role','alert');
  bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99;background:#b3261e;color:#fff;text-align:center;font-weight:700;font-size:13px;padding:8px 12px;padding-top:calc(8px + env(safe-area-inset-top,0px));';
  bar.textContent = 'Connection lost \u2014 new orders may be delayed. Trying to reconnect\u2026';
  document.body.appendChild(bar);
}
function syncNewCount(){
  const n = ORDERS.filter(o => (o.status || 'new') === 'new').length;
  window.EXPLODISH_NEW = n;
  const tab = document.querySelector('.tab[data-tab="kitchen"]');
  if(!tab) return;
  let b = tab.querySelector('.kbadge');
  if(n > 0 && activeTab !== 'kitchen'){
    if(!b){ b = document.createElement('span'); b.className = 'kbadge'; tab.appendChild(b); }
    b.textContent = n;
  } else if(b){ b.remove(); }
}
async function refreshKitchenOrders(){
  lastOrdersTry = Date.now();
  try{
    const r = await fetch('/api/orders');
    if(!r.ok) throw new Error('bad status');
    const fresh = await r.json();
    lastOrdersOk = Date.now();
    setConnBar(false);
    const sig = a => a.map(o=>o.id+':'+(o.status||'new')).join('|');
    if(sig(fresh)!==sig(ORDERS)){
      const known = new Set(ORDERS.map(o=>o.id));
      const gotNew = fresh.some(o => !known.has(o.id) && (o.status || 'new') === 'new');
      ORDERS.length = 0; fresh.forEach(o=>ORDERS.push(o));
      syncNewCount();
      if(activeTab==='kitchen') renderAdmin();
      else if(gotNew && window.explodishChime) window.explodishChime();
    }
  }catch(e){
    if(!navigator.onLine || Date.now() - lastOrdersOk > 25000) setConnBar(true);
  }
}
function startKitchenPoll(){
  if(kitchenPoll) return;
  if(window.EventSource){
    kitchenStream = new EventSource('/api/orders/stream');
    kitchenStream.addEventListener('orders', refreshKitchenOrders);
    kitchenStream.onopen = ()=>{ streamOpen = true; refreshKitchenOrders(); };
    kitchenStream.onerror = ()=>{ streamOpen = false; };
  }
  window.addEventListener('offline', ()=> setConnBar(true));
  window.addEventListener('online', refreshKitchenOrders);
  document.addEventListener('visibilitychange', ()=>{ if(!document.hidden) refreshKitchenOrders(); });
  // Safety net in case the live connection silently dies: check every 5 s, or every 20 s while it is live.
  kitchenPoll = setInterval(()=>{
    if(document.hidden) return;
    if(Date.now() - lastOrdersTry < (streamOpen ? 20000 : 5000) - 500) return;
    refreshKitchenOrders();
  }, 5000);
}
let TG = null, tgPoll = null;
var PREP_MIN = undefined;
async function loadPrep(){
  try{
    const r = await fetch('/api/settings');
    if(!r.ok) return;
    const j = await r.json();
    PREP_MIN = j.prepMinutes || null;
    if(activeTab === 'kitchen') renderAdmin();
  }catch(e){}
}
function timingCardHtml(){
  if(PREP_MIN === undefined) return '';
  return `
    <div class="section-card">
      <h3>Waiting time</h3>
      <p class="sc-desc">About how many minutes your kitchen usually needs. Customers see "Ready in about N min" after you press Start preparing. Leave it empty to show no time.</p>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <div class="field" style="margin:0;"><input type="number" id="prepInput" min="1" max="120" inputmode="numeric" style="width:90px;" value="${PREP_MIN || ''}"></div>
        <span>minutes</span>
        <button class="btn small" id="prepSave">Save</button>
      </div>
    </div>`;
}
function wireTiming(){
  const b = document.getElementById('prepSave');
  if(!b) return;
  b.addEventListener('click', async ()=>{
    const raw = document.getElementById('prepInput').value.trim();
    const body = { prepMinutes: raw === '' ? null : Number(raw) };
    try{
      const r = await fetch('/api/settings', { method:'PUT', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
      const j = await r.json().catch(()=>({}));
      if(!r.ok){ toast(j.error || 'Could not save'); return; }
      PREP_MIN = j.prepMinutes || null;
      toast(PREP_MIN ? 'Saved. Customers will see about ' + PREP_MIN + ' min.' : 'Saved. No time is shown to customers.');
    }catch(e){ toast('Could not save. Check your connection.'); }
  });
}
async function loadTelegram(){
  try{
    const r = await fetch('/api/telegram/status');
    if(!r.ok) return;
    const j = await r.json();
    const changed = !TG || TG.connected !== j.connected || TG.enabled !== j.enabled;
    TG = j;
    if(changed && activeTab === 'kitchen') renderAdmin();
  }catch(e){}
}
function telegramCardHtml(){
  if(!TG || !TG.enabled) return '';
  return `
    <div class="section-card">
      <h3>Phone alerts</h3>
      ${TG.connected
        ? `<p class="sc-desc">Connected. Every new order is sent to your Telegram, and you get a reminder every 2 minutes while nobody has accepted it.</p>
           <div style="display:flex;gap:8px;flex-wrap:wrap;"><button class="btn small" id="tgTest">Send test message</button><button class="btn small secondary" id="tgOff">Disconnect</button></div>`
        : `<p class="sc-desc">Get a message on your phone for every new order, even when this screen is locked. Press the button, then press Start in Telegram. This page updates by itself.</p>
           <button class="btn small" id="tgConnect">Connect Telegram</button>`}
    </div>`;
}
function wireTelegram(){
  const c = document.getElementById('tgConnect'), t = document.getElementById('tgTest'), d = document.getElementById('tgOff');
  if(c) c.addEventListener('click', async ()=>{
    const w = window.open('', '_blank');
    try{
      const r = await fetch('/api/telegram/link', { method:'POST' });
      const j = await r.json();
      if(!r.ok) throw new Error(j.error || 'failed');
      if(w){ w.location.href = j.url; } else { toast('Allow pop-ups, or open this link: ' + j.url); }
      toast('Press Start in Telegram, then come back here.');
      clearInterval(tgPoll); let n = 0;
      tgPoll = setInterval(async ()=>{ n++; await loadTelegram(); if((TG && TG.connected) || n > 40) clearInterval(tgPoll); }, 3000);
    }catch(e){ if(w) w.close(); toast(e.message || 'Could not start the connection. Try again.'); }
  });
  if(t) t.addEventListener('click', async ()=>{
    try{ const r = await fetch('/api/telegram/test', { method:'POST' }); if(!r.ok) throw new Error('x'); toast('Test message sent. Check Telegram.'); }
    catch(e){ toast('Could not send the test message.'); }
  });
  if(d) d.addEventListener('click', async ()=>{
    await fetch('/api/telegram/link', { method:'DELETE' }); await loadTelegram();
  });
}
function attachKitchenHandlers(){
  startKitchenPoll();
  if(TG === null) loadTelegram();
  if(PREP_MIN === undefined) loadPrep();
  wireTiming();
  if(typeof wirePush === 'function'){ if(PUSH.state === null) loadPush(); wirePush(); }
  if(typeof wireRush === 'function'){ if(PAUSED === undefined) loadRush(); wireRush(); }
  if(typeof wirePrint === 'function') wirePrint();
  wireTelegram();
  wireCancelButtons();
  wireHistory();
  document.querySelectorAll('.status-btn').forEach(btn=>{
    btn.addEventListener('click', async ()=>{
      btn.disabled = true;
      try{
        const updated = await apiSetOrderStatus(btn.dataset.order, btn.dataset.next);
        const idx = ORDERS.findIndex(x=>x.id===updated.id);
        if(idx>=0) ORDERS[idx] = updated;
        renderAdmin();
      }catch(e){
        toast('Could not update the order — check your connection');
        btn.disabled = false;
      }
    });
  });
}


/* ---------- Customer conveniences: saved cart, order status, fresh menu ---------- */
function cartSlug(){ if(PREVIEW) return null; const m = /^\/(?:r|p)\/([^\/?#]+)/.exec(location.pathname); return m ? m[1] : null; }
function loadCart(){
  try{
    const slug = cartSlug(); if(!slug) return [];
    const raw = JSON.parse(localStorage.getItem('explodish-cart:'+slug) || 'null');
    if(!raw || Date.now() - raw.t > 12*3600*1000 || !Array.isArray(raw.items)) return [];
    return raw.items.filter(i=> i && typeof i.dishName==='string' && Number.isFinite(i.price) && Array.isArray(i.mods) && Array.isArray(i.deltas) && typeof i.dishId==='string' && Array.isArray(i.config)).slice(0,50);
  }catch(e){ return []; }
}
function saveCart(){
  try{
    const slug = cartSlug(); if(!slug) return;
    if(CART.length) localStorage.setItem('explodish-cart:'+slug, JSON.stringify({ t:Date.now(), items:CART }));
    else localStorage.removeItem('explodish-cart:'+slug);
  }catch(e){}
}

var STATUS_TEXT = { new:'Order received', preparing:'Being prepared', ready:'Ready!', done:'Served. Enjoy your meal!', cancelled:'Order cancelled' };
var orderPoll = null;
function ordersKey(){ return 'explodish-orders:' + cartSlug(); }
function myOrders(){
  try{ return JSON.parse(localStorage.getItem(ordersKey()) || '[]').filter(o=> Date.now()-o.t < 3*3600*1000).slice(-3); }
  catch(e){ return []; }
}
function saveMyOrders(list){ try{ localStorage.setItem(ordersKey(), JSON.stringify(list.slice(-3))); }catch(e){} }
function forgetOrder(id){ saveMyOrders(myOrders().filter(o=>o.id!==id)); }
/* progress-track v1 */
function orderStepIndex(s){ return s==='new' ? 0 : s==='preparing' ? 1 : s==='ready' ? 2 : s==='done' ? 3 : -1; }
function minutesLeftText(sec){
  if(sec <= 0) return 'Taking a little longer than usual';
  let m = Math.ceil(sec/60);
  if(m <= 1) return 'Almost ready';
  if(m > 10) m = Math.ceil(m/5)*5;
  return 'Ready in about ' + m + ' min';
}
function orderMessage(status, info){
  const prep = info.prepMinutes;
  if(status==='new'){
    if(info.ageSec != null && info.waiterAfterSec && info.ageSec >= info.waiterAfterSec)
      return 'Still waiting for the kitchen. A waiter will come to your table soon.';
    return 'Waiting for the kitchen to accept your order.' + (prep ? ' Usually ready about ' + prep + ' min after they start.' : '');
  }
  if(status==='preparing'){
    if(prep && info.preparingAgeSec != null) return minutesLeftText(prep*60 - info.preparingAgeSec);
    return 'The kitchen is preparing your order.';
  }
  if(status==='ready') return 'Your order is ready!';
  if(status==='done') return 'Served. Enjoy your meal!';
  if(status==='cancelled') return 'Order cancelled.';
  return '';
}
function showOrderBanner(id, status, info){
  info = info || {};
  let b = document.getElementById('orderBanner');
  if(!b){
    b = document.createElement('div');
    b.id = 'orderBanner';
    b.setAttribute('role','status');
    b.setAttribute('aria-live','polite');
    b.style.cssText = 'position:fixed;left:12px;right:12px;top:calc(env(safe-area-inset-top,0px) + 10px);z-index:9999;max-width:520px;margin:0 auto;padding:12px 14px;border-radius:14px;background:var(--paper);color:var(--ink);box-shadow:var(--lift-2);font:600 14px var(--font-body);display:block;';
    document.body.appendChild(b);
  }
  b.textContent = '';
  const num = info.number ? '#' + info.number : id.slice(0,4).toUpperCase();
  const tbl = (typeof CURRENT_TABLE !== 'undefined' && CURRENT_TABLE) ? ' \u00b7 Table ' + CURRENT_TABLE : '';

  const head = document.createElement('div'); head.className = 'otrack-head';
  const title = document.createElement('span'); title.className = 'otrack-title'; title.textContent = 'Order ' + num + tbl;
  const x = document.createElement('button');
  x.type = 'button'; x.textContent = '\u2715'; x.setAttribute('aria-label','Dismiss'); x.className = 'otrack-x';
  x.addEventListener('click', ()=>{ forgetOrder(id); b.remove(); });
  head.append(title, x);
  b.appendChild(head);

  const cur = orderStepIndex(status);
  if(cur >= 0){
    const ol = document.createElement('ol'); ol.className = 'otrack';
    ol.setAttribute('aria-label', 'Order progress: ' + (STATUS_TEXT[status] || status));
    ['Received','Preparing','Ready'].forEach((label, i)=>{
      const li = document.createElement('li');
      li.className = i < cur ? 'is-done' : (i === cur ? 'is-now' : '');
      if(i === cur) li.setAttribute('aria-current','step');
      const dot = document.createElement('span'); dot.className = 'otrack-dot'; dot.textContent = i < cur ? '\u2713' : String(i+1);
      const lab = document.createElement('span'); lab.className = 'otrack-label'; lab.textContent = label;
      li.append(dot, lab); ol.appendChild(li);
    });
    b.appendChild(ol);
  }
  const msg = document.createElement('div'); msg.className = 'otrack-msg'; msg.textContent = orderMessage(status, info);
  b.appendChild(msg);
  if(status==='new'){
    const c = document.createElement('button');
    c.type = 'button'; c.textContent = 'Cancel order'; c.className = 'otrack-cancel';
    c.addEventListener('click', ()=> cancelMyOrder(id));
    b.appendChild(c);
  }
  b.dataset.until = (status==='done' || status==='cancelled') ? String(Date.now()+20000) : '0';
}
async function pollMyOrders(){
  const slug = cartSlug(), list = myOrders();
  const b = document.getElementById('orderBanner');
  if(!slug || !list.length){ if(b && Number(b.dataset.until||0) < Date.now()) b.remove(); return; }
  const last = list[list.length-1];
  try{
    const r = await fetch(custBase(slug) + '/orders/' + last.id + '/status');
    if(r.status===404){ forgetOrder(last.id); return pollMyOrders(); }
    if(!r.ok) return;
    const data = await r.json();
    showOrderBanner(last.id, data.status, data);
    if(data.status==='done' || data.status==='cancelled') forgetOrder(last.id);
  }catch(e){ /* offline: try again next tick */ }
}
function startOrderPoll(){
  if(orderPoll) return;
  orderPoll = setInterval(()=>{ if(!document.hidden) pollMyOrders(); }, 8000);
}
function trackMyOrder(id){
  const list = myOrders(); list.push({ id, t:Date.now() }); saveMyOrders(list);
  startOrderPoll(); pollMyOrders();
}

async function refreshMenu(){
  if(!cartSlug() || document.hidden) return;
  try{
    await refreshPaused();
    const fresh = await apiGetPublicDishes(PUBLIC_SLUG);
    if(!fresh.length) return; // a failed request looks empty; keep what we have
    const sig = a => JSON.stringify(a.map(d=>[d.id, d.name, d.basePrice, !!d.soldOut, d.image ? 1 : 0]));
    if(sig(fresh) === sig(DISHES)) return;
    DISHES = fresh;
    if(!document.getElementById('closeDetail')) renderCustomerPage(); // don't disturb a dish someone is customising
  }catch(e){}
}
function startCustomerBackground(){
  if(!cartSlug()) return;
  setInterval(refreshMenu, 45000);
  document.addEventListener('visibilitychange', ()=>{ if(!document.hidden){ refreshMenu(); pollMyOrders(); } });
  if(myOrders().length){ startOrderPoll(); pollMyOrders(); }
}
if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startCustomerBackground);
else startCustomerBackground();


/* ---------- Cancel orders, order history, CSV ---------- */
function wireCancelButtons(){
  document.querySelectorAll('.cancel-btn').forEach(btn=>{
    btn.addEventListener('click', async ()=>{
      if(!confirm('Cancel this order? The kitchen will stop working on it.')) return;
      btn.disabled = true;
      try{
        const updated = await apiSetOrderStatus(btn.dataset.order, 'cancelled');
        const idx = ORDERS.findIndex(x=>x.id===updated.id);
        if(idx>=0) ORDERS[idx] = updated;
        renderAdmin();
      }catch(e){ toast('Could not cancel the order — check your connection'); btn.disabled = false; }
    });
  });
}
async function cancelMyOrder(id){
  if(!confirm('Cancel your order?')) return;
  try{
    const r = await fetch(custBase(cartSlug()) + '/orders/' + id + '/cancel', { method:'POST' });
    if(r.status===409){ toast('Sorry, the kitchen has already started your order'); return pollMyOrders(); }
    if(!r.ok){ toast('Could not cancel. Please ask the staff.'); return; }
    showOrderBanner(id, 'cancelled'); forgetOrder(id);
  }catch(e){ toast('Could not reach the server'); }
}

var historyRange = 'today';
function rangeStart(r){
  const d = new Date(); d.setHours(0,0,0,0);
  if(r==='7d') d.setDate(d.getDate()-6);
  else if(r==='30d') d.setDate(d.getDate()-29);
  else if(r==='all') return null;
  return d;
}
function historyCard(){
  const start = rangeStart(historyRange);
  const inRange = ORDERS.filter(o=> !o.test && (!start || new Date(o.time) >= start));
  const valid = inRange.filter(o=>o.status!=='cancelled');
  const revenue = valid.reduce((s,o)=>s+o.total,0);
  const addons = valid.reduce((s,o)=>s+o.upsell,0);
  const withAddon = valid.filter(o=>o.upsell>0).length;
  const row = (k,v)=>`<div class="top-ing-row"><span class="ting-name">${k}</span><span class="ting-count">${v}</span></div>`;
  const labels = { today:'Today', '7d':'Last 7 days', '30d':'Last 30 days', all:'All time' };
  const href = '/api/orders.csv' + (start ? '?from=' + encodeURIComponent(start.toISOString()) : '');
  return `
    <div class="section-card">
      <h3>Order history</h3>
      <div class="sc-desc">Numbers for your records. Cancelled orders are not counted.</div>
      <div class="category-bar">${Object.keys(labels).map(k=>`<button class="cat-pill hist-range ${k===historyRange?'active':''}" data-range="${k}">${labels[k]}</button>`).join('')}</div>
      ${row('Orders', valid.length)}
      ${row('Revenue', fmt(revenue))}
      ${row('Average order', valid.length ? fmt(Math.round(revenue/valid.length)) : '–')}
      ${row('Revenue from add-ons', fmt(addons))}
      ${row('Orders with at least one add-on', valid.length ? Math.round(withAddon*100/valid.length)+'%' : '–')}
      ${row('Cancelled orders', inRange.length - valid.length)}
      <div style="margin-top:14px;"><a class="btn small" style="text-decoration:none;display:inline-block;" href="${href}" download>Download CSV</a></div>
    </div>`;
}
function wireHistory(){
  document.querySelectorAll('.hist-range').forEach(btn=>{
    btn.addEventListener('click', ()=>{ historyRange = btn.dataset.range; renderAdmin(); });
  });
}


/* ---------- Game feel on the dish screen ---------- */
/* Switch this to true after you add image files to public/ingredients/ (until then the
   app skips looking for them, so there are no failed file requests). */
var LAYER_IMAGES_ON = false;

function hapticTick(){ try{ if(navigator.vibrate) navigator.vibrate(10); }catch(e){} }

/* Level = how many different paid extras the customer has added (max 3 counted).
   Dishes with no paid extras show no meter. Rebuilt on every render, so the
   previous state is kept on currentDetail to know when to animate. */
function buildLevelHtml(){
  const { dish, config } = currentDetail;
  const baseline = ing => ing.included ? 1 : 0;
  const extras = dish.ingredients.filter(ing => ing.unitPrice > 0 && ing.maxQty > baseline(ing));
  const goal = Math.min(3, extras.length);
  if(!goal) return '';
  const n = Math.min(goal, extras.filter(ing => { const c = config.find(x=>x.id===ing.id); return c && c.qty > baseline(ing); }).length);
  const pct = Math.round(n / goal * 100);
  const full = n === goal;
  const top = goal >= 3 ? 'Mega Stack' : 'Fully loaded';
  const label = n === 0 ? 'Classic' : (pct < 50 ? 'Tasty' : (full ? top : 'Loaded'));
  const prevPct = currentDetail.levelPct == null ? pct : currentDetail.levelPct;
  const pop = full && !currentDetail.levelWasFull;
  currentDetail.levelPct = pct;
  currentDetail.levelWasFull = full;
  return `<div class="build-level" role="status" aria-label="Build level: ${label}">
    <div class="bl-row"><span>Build level · ${label}</span>${full ? `<span class="bl-badge${pop ? ' pop' : ''}">★ ${top}</span>` : ''}</div>
    <div class="bl-bar"><div class="bl-fill" data-to="${pct}" style="width:${prevPct}%"></div></div>
  </div>`;
}
function updateBuildLevel(){
  const fill = document.querySelector('#detailOverlay .bl-fill');
  if(!fill) return;
  void fill.offsetWidth; // let the browser register the starting width first
  fill.style.width = fill.dataset.to + '%';
}
function animateTotal(from, to){
  const el = document.getElementById('runningTotal');
  if(!el || from === null || from === undefined || from === to) return;
  if(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const t0 = performance.now(), dur = 350;
  (function step(now){
    if(!document.body.contains(el)) return;
    const k = Math.min((now - t0) / dur, 1), eased = 1 - Math.pow(1 - k, 3);
    el.textContent = k >= 1 ? fmt(to) : fmt(Math.round(from + (to - from) * eased));
    if(k < 1) requestAnimationFrame(step);
  })(t0);
}


/* ---------- Game-style stack layers, drawn by code ----------
   Each layer is a small SVG picture that sits inside the same box the old flat
   disc used, so tapping, dragging, the quantity badge and the cascade animation
   all keep working. If a real image file exists in /ingredients/, it is shown
   instead (see layerImgHtml). */
var MISSING_IMG = {};
var SESAME = [[22,8,-20],[38,5,10],[54,4,-5],[70,5,20],[86,8,-12],[46,11,15],[64,10,-20]];
function hueOf(s){ let h = 0; for(const ch of String(s)) h = (h*31 + ch.charCodeAt(0)) % 360; return h; }
function slugName(s){ return String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,''); }

function layerShape(key, c, role, name){
  const M = '0 0 108 16', F = '0 0 110 20';
  if(key==='bun' && role==='top'){
    const seeds = /bun|brioche|burger/i.test(name)
      ? SESAME.map(s=>`<ellipse cx="${s[0]}" cy="${s[1]}" rx="2.6" ry="1.3" fill="#fff4d8" transform="rotate(${s[2]} ${s[0]} ${s[1]})"/>`).join('') : '';
    return [F, `<path d="M4 19Q3 3 55 1Q107 3 106 19Q55 23 4 19Z" fill="${c.mid}"/><path d="M12 14Q20 5 44 4" stroke="${c.top}" stroke-width="3" fill="none" stroke-linecap="round" opacity=".8"/><path d="M5 16Q55 22 105 16L106 19Q55 24 4 19Z" fill="${c.deep}" opacity=".55"/>${seeds}`];
  }
  if(key==='bun' && role==='bottom'){
    return [F, `<path d="M4 2H106Q106 18 55 18Q4 18 4 2Z" fill="${c.mid}"/><path d="M10 5H100" stroke="${c.top}" stroke-width="2.5" stroke-linecap="round" opacity=".6"/><path d="M4 11Q55 20 106 11Q106 18 55 18Q4 18 4 11Z" fill="${c.deep}" opacity=".5"/>`];
  }
  const slab = `<rect x="4" y="2" width="100" height="12" rx="6" fill="${c.mid}"/><rect x="10" y="3.5" width="88" height="3" rx="1.5" fill="${c.top}" opacity=".6"/><rect x="4" y="10" width="100" height="4" rx="2" fill="${c.deep}" opacity=".45"/>`;
  switch(key){
    case 'patty':
      return [M, `<rect x="3" y="1" width="102" height="14" rx="7" fill="${c.mid}"/><rect x="9" y="2.5" width="90" height="3.5" rx="1.7" fill="${c.top}" opacity=".55"/><rect x="3" y="10" width="102" height="5" rx="2.5" fill="${c.deep}" opacity=".55"/>`
        + [[18,8],[34,10],[52,7],[70,10],[86,8],[96,10]].map(p=>`<circle cx="${p[0]}" cy="${p[1]}" r="1.4" fill="${c.deep}" opacity=".8"/>`).join('')];
    case 'cheese':
      return [M, `<path d="M2 2H106L102 8H90L85 15L79 8H7Z" fill="${c.mid}"/><path d="M6 4H100" stroke="${c.top}" stroke-width="2" stroke-linecap="round" opacity=".85"/>`];
    case 'leafy':
      return [M, `<path d="M2 8Q8 0 14 8T26 8T38 8T50 8T62 8T74 8T86 8T98 8T106 8L106 11Q100 17 94 11T82 11T70 11T58 11T46 11T34 11T22 11T10 11L2 11Z" fill="${c.mid}"/><path d="M6 8Q54 2 102 8" stroke="${c.top}" stroke-width="1.6" fill="none" opacity=".8"/>`];
    case 'tomato':
      return [M, `<ellipse cx="54" cy="8" rx="51" ry="7" fill="${c.mid}"/><ellipse cx="54" cy="6.2" rx="42" ry="3.6" fill="${c.top}" opacity=".55"/><ellipse cx="54" cy="11" rx="44" ry="3" fill="${c.deep}" opacity=".45"/>`];
    case 'onion':
      return [M, `<ellipse cx="26" cy="8" rx="21" ry="5.5" fill="none" stroke="${c.mid}" stroke-width="2.6"/><ellipse cx="54" cy="8.5" rx="23" ry="5.5" fill="none" stroke="${c.top}" stroke-width="2.6"/><ellipse cx="82" cy="8" rx="21" ry="5.5" fill="none" stroke="${c.mid}" stroke-width="2.6"/>`];
    case 'pickle':
      return [M, [18,40,64,88].map(x=>`<ellipse cx="${x}" cy="8" rx="11" ry="6" fill="${c.mid}" stroke="${c.deep}" stroke-width="1.2"/><ellipse cx="${x}" cy="7" rx="6" ry="2.6" fill="${c.top}" opacity=".5"/>`).join('')];
    case 'sauce':
      return [M, `<path d="M3 9Q12 2 24 9T48 9T72 9T104 8Q98 15 82 13T52 14T22 13Q8 15 3 9Z" fill="${c.mid}"/><ellipse cx="30" cy="7" rx="9" ry="2" fill="${c.top}" opacity=".6"/>`];
    case 'paneer':
      return [M, `<rect x="4" y="2" width="100" height="12" rx="3" fill="${c.mid}"/><rect x="4" y="2" width="100" height="4" rx="2" fill="${c.top}" opacity=".7"/><rect x="4" y="10" width="100" height="4" rx="2" fill="${c.deep}" opacity=".5"/><circle cx="26" cy="8" r="1.6" fill="${c.deep}" opacity=".35"/><circle cx="58" cy="9" r="1.4" fill="${c.deep}" opacity=".35"/><circle cx="84" cy="7.5" r="1.7" fill="${c.deep}" opacity=".35"/>`];
    case 'cream':
      return [M, `<path d="M4 9Q16 1 32 8T64 8T102 7Q96 15 70 13T30 14Q10 15 4 9Z" fill="${c.mid}"/><ellipse cx="40" cy="6.5" rx="12" ry="2.2" fill="${c.top}" opacity=".8"/>`];
    default:
      return [M, slab];
  }
}

function layerImgHtml(L, key, role){
  const kind = key==='bun' ? 'bun-' + (role==='top' ? 'top' : 'bottom') : key;
  const files = [slugName(L.name) + '.webp', kind + '.webp']
    .filter((f,i,a)=> f!=='.webp' && a.indexOf(f)===i && !MISSING_IMG[f]);
  if(!files.length || !LAYER_IMAGES_ON) return '';
  return `<img class="layer-img" src="/ingredients/${files[0]}" data-alts="${files.slice(1).join(',')}" alt="" draggable="false" onload="layerImgOk(this)" onerror="layerImgFail(this)">`;
}
function layerImgOk(el){ const art = el.previousElementSibling; if(art) art.style.visibility = 'hidden'; }
function layerImgFail(el){
  MISSING_IMG[el.getAttribute('src').split('/').pop()] = 1;
  const alts = (el.dataset.alts || '').split(',').filter(Boolean);
  if(alts.length){ el.dataset.alts = alts.slice(1).join(','); el.src = '/ingredients/' + alts[0]; }
  else el.remove();
}

function layerArt(L, v, i, count){
  const key = matchIngredientVisual(L.name);
  let c = v;
  if(key==='generic'){ // unknown ingredient: a colour picked from its name, so different things look different
    const h = 18 + hueOf(L.name) % 130; // warm food colours: orange through green
    c = { top:`hsl(${h} 60% 76%)`, mid:`hsl(${h} 50% 60%)`, deep:`hsl(${h} 45% 38%)` };
  }
  const role = key==='bun' ? (i===0 ? 'top' : (i===count-1 ? 'bottom' : 'slab')) : '';
  const shape = (typeof layerShapeV2 === 'function') ? layerShapeV2(key, c, role, L.name) : layerShape(key, c, role, L.name);
  return `<svg class="layer-art" viewBox="${shape[0]}" preserveAspectRatio="none" aria-hidden="true" focusable="false">${shape[1]}</svg>${layerImgHtml(L, key, role)}`;
}
