/* Explodish Ops: the founder's back-office. Everything shown comes from /api/ops/*.
   Text from the database is always inserted with textContent, never as HTML. */
(function () {
  const root = document.getElementById('root');
  const STATUSES = ['waiting', 'building', 'preview', 'live', 'expired'];
  const LABEL = { waiting: 'Waiting', building: 'Building', preview: 'Preview', live: 'Live', expired: 'Expired' };
  const state = { view: 'boot', list: [], filter: 'all', openId: null, files: [], publicUrl: '', error: '', message: '', payments: [], summary: null, tempPassword: null, report: null, reportDays: 7 };

  function el(tag, props, kids) {
    const e = document.createElement(tag);
    Object.keys(props || {}).forEach(k => {
      if (k === 'text') e.textContent = props[k];
      else if (k === 'class') e.className = props[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), props[k]);
      else e.setAttribute(k, props[k]);
    });
    (kids || []).forEach(c => { if (c) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  async function api(method, url, body) {
    const r = await fetch(url, { method: method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    let j = null;
    try { j = await r.json(); } catch (e) {}
    if (!r.ok) { const err = new Error((j && j.error) || 'Something went wrong'); err.status = r.status; throw err; }
    return j;
  }
  function ago(iso) {
    const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 90) return 'just now';
    if (s < 5400) return Math.round(s / 60) + ' min ago';
    if (s < 129600) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' days ago';
  }
  function waDigits(r) {
    let d = String(r.whatsapp || '').replace(/\D/g, '');
    if (d.length === 10) d = '91' + d;
    return d;
  }
  function menuLink(r) { return (state.publicUrl || location.origin) + '/r/' + r.slug; }
  function previewLink(r) { return r.previewToken ? (state.publicUrl || location.origin) + '/p/' + r.previewToken : menuLink(r); }
  function addDays(n) { return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10); }
  function addDaysFrom(day, n) { return new Date(new Date(day + 'T00:00:00Z').getTime() + n * 86400000).toISOString().slice(0, 10); }
  /* the day a renewal starts from: today, or the paid-until date if it is still ahead (renewing early adds to it) */
  function renewFrom(r) { const t = new Date().toISOString().slice(0, 10); const p = r.status === 'live' && r.paidUntil ? String(r.paidUntil).slice(0, 10) : ''; return p > t ? p : t; }
  function needsAttention(r) { return ['ending', 'grace', 'expired'].indexOf(r.phase) !== -1; }
  function badgeStatus(r) { return r.phase === 'expired' ? 'expired' : r.status; }
  function phaseText(r) {
    if (r.phase === 'ending') return 'plan ends ' + (r.daysLeft === 0 ? 'today' : 'in ' + r.daysLeft + ' day' + (r.daysLeft === 1 ? '' : 's'));
    if (r.phase === 'grace') return 'plan ended ' + (-r.daysLeft) + ' day' + (r.daysLeft === -1 ? '' : 's') + ' ago (works until ' + r.graceEndsOn + ')';
    if (r.phase === 'expired') return 'plan expired: plain menu, no orders';
    return '';
  }
  function liveLine(r) {
    if (r.phase === 'expired') return 'Plan ended. Customers see a plain menu and cannot order. Pick a date and press the button to renew.';
    if (r.phase === 'grace') return 'Plan ended ' + (-r.daysLeft) + ' day(s) ago. Still working until ' + r.graceEndsOn + ' (grace).';
    if (r.phase === 'ending') return 'Live until ' + String(r.paidUntil).slice(0, 10) + ' (' + (r.daysLeft === 0 ? 'ends today' : r.daysLeft + ' day(s) left') + '). Their menu is open to customers.';
    return 'Live' + (r.paidUntil ? ' until ' + String(r.paidUntil).slice(0, 10) : ' (no end date)') + '. Their menu is open to customers.';
  }
  const TEMPLATES = [
    { label: 'Got your menu', text: r => 'Hi! This is Explodish. We got the menu for ' + r.name + '. We are building your menu now and will send you a private preview here.' },
    { label: 'Preview ready', text: r => 'Hi! Your Explodish preview for ' + r.name + ' is ready: ' + previewLink(r) + '\nOpen it on your phone, tap a dish and change it. Tell us what you think.' },
    { label: 'Go live', text: r => 'Glad you like it! If you want to put ' + r.name + ' live on your table QR codes, reply here and we will share the next step.' },
    { label: 'You are live', text: r => 'You are live! Your menu is now open to customers. Log in at ' + (state.publicUrl || location.origin) + '/admin to print your table QR codes and put them on your tables.' },
    { label: 'Renewal reminder', text: r => {
      const d = String(r.paidUntil || '').slice(0, 10);
      if (!d) return 'Hi! Your Explodish plan for ' + r.name + ' is coming up for renewal. To keep everything running, reply here and we will share the renewal details.';
      if (r.phase === 'grace' || r.phase === 'expired') return 'Hi! Your Explodish plan for ' + r.name + ' ended on ' + d + '. To keep your exploding menu and ordering running, reply here and we will share the renewal details.';
      return 'Hi! Your Explodish plan for ' + r.name + ' ends on ' + d + '. To keep everything running, reply here and we will share the renewal details.';
    } }
  ];
  function waLink(r, text) { return 'https://wa.me/' + waDigits(r) + '?text=' + encodeURIComponent(text); }
  function current() { return state.list.find(r => r.id === state.openId); }
  function show(nodes) { root.textContent = ''; nodes.filter(Boolean).forEach(n => root.appendChild(n)); }

  function loginView(note) {
    const pw = el('input', { type: 'password', placeholder: 'Ops password', autocomplete: 'current-password' });
    const err = el('div', { class: 'err', text: note || '' });
    async function go() {
      err.textContent = '';
      try { await api('POST', '/api/ops/login', { password: pw.value }); await boot(); }
      catch (e) { err.textContent = e.message; }
    }
    pw.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
    show([el('div', { class: 'card' }, [el('h1', { text: 'Explodish Ops' }), el('div', { class: 'muted', text: 'Founder only' }), el('div', { class: 'row' }, [pw]), err, el('button', { class: 'btn', text: 'Log in', onclick: go })])]);
    pw.focus();
  }
  function offView(msg) {
    show([el('div', { class: 'card' }, [el('h1', { text: 'Explodish Ops' }), el('div', { class: 'err', text: msg })])]);
  }

  function listView() {
    const counts = { all: state.list.length };
    STATUSES.forEach(s => { counts[s] = state.list.filter(r => r.status === s).length; });
    counts.attention = state.list.filter(needsAttention).length;
    const chips = ['all', 'attention'].concat(STATUSES).map(s => el('button', {
      class: 'chip' + (state.filter === s ? ' on' : ''),
      text: (s === 'all' ? 'All' : s === 'attention' ? 'Needs attention' : LABEL[s]) + ' ' + counts[s],
      onclick: () => { state.filter = s; listView(); }
    }));
    const rows = state.list.filter(r => state.filter === 'all' || (state.filter === 'attention' ? needsAttention(r) : r.status === state.filter)).map(r => el('div', { class: 'card tap', onclick: () => openRestaurant(r.id) }, [
      el('div', { class: 'top' }, [el('div', { class: 'name', text: r.name }), el('span', { class: 'badge s-' + badgeStatus(r), text: LABEL[badgeStatus(r)] })]),
      el('div', { class: 'muted', text: [r.whatsapp || 'no WhatsApp', r.plan || 'no plan', 'signed up ' + ago(r.createdAt), phaseText(r)].filter(Boolean).join('  ·  ') }),
      el('div', { class: 'muted', text: r.fileCount + ' menu file' + (r.fileCount === 1 ? '' : 's') + '  ·  ' + r.dishCount + ' dish' + (r.dishCount === 1 ? '' : 'es') })
    ]));
    show([
      el('div', { class: 'bar' }, [el('h1', { text: 'Explodish Ops' }), el('div', {}, [
        el('button', { class: 'btn sec', text: 'Refresh', onclick: refresh }), ' ',
        el('button', { class: 'btn sec', text: 'Log out', onclick: logout })])]),
      el('div', { class: 'err', text: state.error }),
      state.summary ? el('div', { class: 'muted', text: 'Received this month: ₹' + state.summary.monthTotal + ' (' + state.summary.monthCount + ' payment' + (state.summary.monthCount === 1 ? '' : 's') + ')  ·  all time: ₹' + state.summary.allTime }) : null,
      el('div', { class: 'chips' }, chips),
      rows.length ? el('div', {}, rows) : el('div', { class: 'muted', text: state.list.length ? 'Nobody in this group.' : 'No restaurants yet.' })
    ]);
  }

  function detailView() {
    const r = current();
    if (!r) { state.view = 'list'; return listView(); }
    const statusBtns = STATUSES.map(s => el('button', { class: 'btn' + (r.status === s ? ' on' : ' sec'), text: LABEL[s], onclick: () => save({ status: s }) }));
    const paid = el('input', { type: 'date', value: r.paidUntil ? String(r.paidUntil).slice(0, 10) : '' });
    const payAmount = el('input', { type: 'number', placeholder: 'Amount in ₹', min: '1', step: '1', inputmode: 'numeric' });
    const payDate = el('input', { type: 'date', value: addDays(0) });
    const payMethod = el('select', {}, [el('option', { value: 'upi', text: 'UPI' }), el('option', { value: 'cash', text: 'Cash' }), el('option', { value: 'bank', text: 'Bank transfer' }), el('option', { value: 'other', text: 'Other' })]);
    const payNote = el('input', { type: 'text', placeholder: 'Note (optional)', maxlength: '200' });
    const payRows = state.payments.map(p => el('div', { class: 'pay' }, [
      el('div', {}, ['₹' + p.amount + '  ·  ' + p.method.toUpperCase() + '  ·  ' + p.paidOn + (p.note ? '  ·  ' + p.note : '')]),
      el('button', { class: 'btn sec', text: 'Delete', onclick: () => deletePayment(p.id) })
    ]));
    const tempText = state.tempPassword
      ? 'Hi! Here is a temporary password for your Explodish login (' + r.email + '): ' + state.tempPassword + '\nLog in at ' + (state.publicUrl || location.origin) + '/admin and you will be asked to choose your own new password.'
      : '';
    const liveDate = el('input', { type: 'date', value: addDaysFrom(renewFrom(r), r.plan === 'yearly' ? 365 : 30) });
    const fileNodes = state.files.map(f => {
      const url = '/api/ops/restaurants/' + encodeURIComponent(r.id) + '/files/' + encodeURIComponent(f.name);
      return f.type === 'pdf'
        ? el('a', { class: 'pdf', href: url, target: '_blank', rel: 'noopener', text: 'PDF' })
        : el('a', { href: url, target: '_blank', rel: 'noopener' }, [el('img', { src: url, alt: 'Menu photo' })]);
    });
    const tpl = TEMPLATES.map(t => {
      const text = t.text(r);
      return el('div', { class: 'row' }, [
        el('a', { class: 'btn' + (waDigits(r) ? '' : ' sec'), href: waDigits(r) ? waLink(r, text) : '#', target: '_blank', rel: 'noopener', text: 'WhatsApp: ' + t.label }),
        el('button', { class: 'btn sec', text: 'Copy', onclick: () => { try { navigator.clipboard.writeText(text); state.message = 'Copied'; } catch (e) { state.message = 'Could not copy'; } detailView(); } })
      ]);
    });
    show([
      el('div', { class: 'bar' }, [el('button', { class: 'btn sec', text: 'Back', onclick: () => { state.view = 'list'; state.openId = null; refresh(); } }), el('span', { class: 'badge s-' + r.status, text: LABEL[r.status] })]),
      el('div', { class: 'card' }, [
        el('div', { class: 'name', text: r.name }),
        el('div', { class: 'muted', text: r.email }),
        el('div', { class: 'muted', text: 'WhatsApp: ' + (r.whatsapp || 'not given') + '  ·  Plan: ' + (r.plan || 'not chosen') }),
        el('div', { class: 'muted', text: 'Signed up ' + ago(r.createdAt) + '  ·  ' + r.dishCount + ' dishes' }),
        el('div', { class: 'muted' }, ['Menu link: ', el('a', { href: menuLink(r), target: '_blank', rel: 'noopener', text: menuLink(r) })])
      ]),
      el('div', { class: 'err', text: state.error }),
      state.message ? el('div', { class: 'muted', text: state.message }) : null,
      el('div', { class: 'row' }, [el('button', { class: 'btn', text: 'Open their menu editor', onclick: openEditor })]),
      el('h2', { text: 'Status' }),
      el('div', { class: 'row' }, statusBtns),
      el('h2', { text: 'Private preview' }),
      el('div', { class: 'muted', text: r.status === 'preview' && r.previewToken
        ? 'Link: ' + previewLink(r) + (r.previewUntil ? '  ·  ends ' + String(r.previewUntil).slice(0, 10) : '')
        : 'Not started. A preview is a private link for 7 days where orders are practice orders.' }),
      el('div', { class: 'row' }, [
        el('button', { class: 'btn', text: r.status === 'preview' ? 'Restart 7 days' : 'Start 7-day preview', onclick: startPreview }),
        r.previewToken ? el('button', { class: 'btn sec', text: 'Copy link', onclick: () => { try { navigator.clipboard.writeText(previewLink(r)); state.message = 'Link copied'; } catch (e) { state.message = 'Could not copy'; } detailView(); } }) : null
      ]),
      el('h2', { text: 'Go live' }),
      el('div', { class: 'muted', text: r.status === 'live'
        ? liveLine(r)
        : 'Opens their menu to customers. Do this after they have paid, or for a free pilot.' }),
      el('div', { class: 'row' }, [liveDate,
        el('button', { class: 'btn', text: r.status === 'live' ? (['grace', 'expired'].indexOf(r.phase) !== -1 ? 'Renew until this date' : 'Extend to this date') : 'Go live until this date', onclick: () => goLive(liveDate.value || undefined) }),
        el('button', { class: 'btn sec', text: 'Go live, no end date (pilot)', onclick: () => goLive(null) })]),
      el('h2', { text: 'Paid until' }),
      el('div', { class: 'row' }, [paid,
        el('button', { class: 'btn', text: 'Save', onclick: () => save({ paidUntil: paid.value || null }) }),
        el('button', { class: 'btn sec', text: 'Clear', onclick: () => save({ paidUntil: null }) })]),
      el('h2', { text: 'Report' }),
      el('div', { class: 'row' }, [7, 30].map(n => el('button', { class: 'btn' + (state.reportDays === n ? '' : ' sec'), text: 'Last ' + n + ' days', onclick: () => loadReport(n) }))),
      state.report ? el('div', { class: 'card' }, [
        el('div', { class: 'muted', text: state.report.from + ' to ' + state.report.to + '  ·  test and cancelled orders are not counted' }),
        el('div', { class: 'name', text: state.report.orders + ' order' + (state.report.orders === 1 ? '' : 's') + '  ·  ₹' + state.report.revenue + (state.report.avgOrder !== null ? '  ·  average ₹' + state.report.avgOrder : '') }),
        el('div', { class: 'muted', text: state.report.orders ? ('Orders with an add-on: ' + state.report.withAddon + ' of ' + state.report.orders + ' (' + state.report.addonShare + '%)  ·  add-on sales ₹' + state.report.addonRevenue) : 'No orders in this period.' }),
        state.report.topAddons.length ? el('div', { class: 'muted', text: 'Top add-ons: ' + state.report.topAddons.map(a => a.name + ' (' + a.count + ')').join(', ') }) : null,
        state.report.cancelled ? el('div', { class: 'muted', text: 'Cancelled: ' + state.report.cancelled }) : null,
        el('div', { class: 'row' }, [
          el('a', { class: 'btn' + (waDigits(r) ? '' : ' sec'), href: waDigits(r) ? waLink(r, reportText(r, state.report)) : '#', target: '_blank', rel: 'noopener', text: 'WhatsApp: send report' }),
          el('button', { class: 'btn sec', text: 'Copy message', onclick: () => { try { navigator.clipboard.writeText(reportText(r, state.report)); state.message = 'Copied'; } catch (e) { state.message = 'Could not copy'; } detailView(); } })
        ])
      ]) : el('div', { class: 'muted', text: 'Loading...' }),
      el('h2', { text: 'Payments' }),
      el('div', { class: 'muted', text: (r.paymentsCount || 0) + ' recorded  ·  total ₹' + (r.paymentsTotal || 0) + (r.lastPaymentOn ? '  ·  last on ' + r.lastPaymentOn : '') }),
      state.payments.length ? el('div', {}, payRows) : null,
      el('div', { class: 'row' }, [payAmount, payMethod]),
      el('div', { class: 'row' }, [payDate, payNote]),
      el('div', { class: 'row' }, [el('button', { class: 'btn', text: 'Add payment', onclick: () => addPayment(payAmount.value, payDate.value, payMethod.value, payNote.value) })]),
      el('h2', { text: 'Owner login' }),
      el('div', { class: 'muted', text: 'Login email: ' + r.email + '. If they forgot their password, make a temporary one and send it on WhatsApp. They must choose their own at once.' }),
      el('div', { class: 'row' }, [el('button', { class: 'btn sec', text: 'Reset password', onclick: resetPassword })]),
      state.tempPassword ? el('div', { class: 'card' }, [
        el('div', { class: 'muted', text: 'Temporary password (shown only now):' }),
        el('div', { class: 'temp', text: state.tempPassword }),
        el('div', { class: 'row' }, [
          el('a', { class: 'btn' + (waDigits(r) ? '' : ' sec'), href: waDigits(r) ? waLink(r, tempText) : '#', target: '_blank', rel: 'noopener', text: 'WhatsApp: send it' }),
          el('button', { class: 'btn sec', text: 'Copy message', onclick: () => { try { navigator.clipboard.writeText(tempText); state.message = 'Copied'; } catch (e) { state.message = 'Could not copy'; } detailView(); } })
        ])
      ]) : null,
      el('h2', { text: 'Menu files (' + state.files.length + ')' }),
      state.files.length ? el('div', { class: 'files' }, fileNodes) : el('div', { class: 'muted', text: 'No files uploaded.' }),
      el('h2', { text: 'WhatsApp messages' }),
      el('div', {}, tpl)
    ]);
  }

  async function save(fields) {
    state.error = ''; state.message = '';
    try {
      const updated = await api('PUT', '/api/ops/restaurants/' + encodeURIComponent(state.openId), fields);
      state.list = state.list.map(r => r.id === updated.id ? updated : r);
      state.message = 'Saved';
    } catch (e) { state.error = e.message; }
    detailView();
  }
  async function startPreview() {
    state.error = ''; state.message = '';
    try {
      const updated = await api('POST', '/api/ops/restaurants/' + encodeURIComponent(state.openId) + '/preview', { days: 7 });
      state.list = state.list.map(x => x.id === updated.id ? updated : x);
      state.message = 'Preview started. Use "WhatsApp: Preview ready" to send the link.';
    } catch (e) { state.error = e.message; }
    detailView();
  }
  async function goLive(paidUntil) {
    state.error = ''; state.message = '';
    try {
      const body = paidUntil === undefined ? {} : { paidUntil: paidUntil };
      const updated = await api('POST', '/api/ops/restaurants/' + encodeURIComponent(state.openId) + '/go-live', body);
      state.list = state.list.map(x => x.id === updated.id ? updated : x);
      state.message = 'Live. Use "WhatsApp: You are live" to tell them.';
    } catch (e) { state.error = e.message; }
    detailView();
  }
  async function loadReport(days) {
    state.reportDays = days; state.report = null; state.error = ''; state.message = '';
    detailView();
    try { state.report = await api('GET', '/api/ops/restaurants/' + encodeURIComponent(state.openId) + '/report?days=' + days); } catch (e) { state.error = e.message; }
    detailView();
  }
  /* The message to send the restaurant. It only says what customers did; it does not claim the product caused it. */
  function reportText(r, d) {
    const head = 'Hi! Here is your Explodish report for ' + r.name + ', last ' + d.days + ' days (' + d.from + ' to ' + d.to + '): ';
    if (!d.orders) return head + 'no orders came through this time. If you like, we can help put the QR codes where more guests will see them.';
    let t = head + d.orders + ' order' + (d.orders === 1 ? '' : 's') + ', ₹' + d.revenue + ' in sales, average order ₹' + d.avgOrder + '. '
      + d.withAddon + ' of ' + d.orders + ' orders (' + d.addonShare + '%) included at least one add-on, and customers added ₹' + d.addonRevenue + ' of extras.';
    if (d.topAddons.length) t += ' Most popular add-ons: ' + d.topAddons.map(a => a.name + ' (' + a.count + ')').join(', ') + '.';
    return t;
  }
  async function reloadList() {
    try { state.list = await api('GET', '/api/ops/restaurants'); state.summary = await api('GET', '/api/ops/summary'); } catch (e) { state.error = e.message; }
  }
  async function addPayment(amount, paidOn, method, note) {
    state.error = ''; state.message = '';
    try {
      const body = { amount: amount === '' ? null : Number(amount), method: method };
      if (paidOn) body.paidOn = paidOn;
      if (note) body.note = note;
      await api('POST', '/api/ops/restaurants/' + encodeURIComponent(state.openId) + '/payments', body);
      state.payments = await api('GET', '/api/ops/restaurants/' + encodeURIComponent(state.openId) + '/payments');
      await reloadList();
      state.message = 'Payment recorded. Now use Go live or Renew to set the paid-until date.';
    } catch (e) { state.error = e.message; }
    detailView();
  }
  async function deletePayment(pid) {
    if (!window.confirm('Delete this payment record? This cannot be undone.')) return;
    state.error = ''; state.message = '';
    try {
      await api('DELETE', '/api/ops/restaurants/' + encodeURIComponent(state.openId) + '/payments/' + encodeURIComponent(pid));
      state.payments = await api('GET', '/api/ops/restaurants/' + encodeURIComponent(state.openId) + '/payments');
      await reloadList();
      state.message = 'Payment record deleted.';
    } catch (e) { state.error = e.message; }
    detailView();
  }
  async function resetPassword() {
    const r = current();
    if (!r || !window.confirm('Make a new temporary password for ' + r.name + '? Their old password stops working and everyone logged in is signed out.')) return;
    state.error = ''; state.message = '';
    try {
      const res = await api('POST', '/api/ops/restaurants/' + encodeURIComponent(state.openId) + '/reset-password');
      state.tempPassword = res.tempPassword;
      state.message = 'New temporary password made. Send it now; it is not shown again.';
    } catch (e) { state.error = e.message; }
    detailView();
  }
  async function openEditor() {
    state.error = ''; state.message = '';
    try {
      const res = await api('POST', '/api/ops/restaurants/' + encodeURIComponent(state.openId) + '/open-as-owner');
      window.location.href = res.url || '/admin';
    } catch (e) { state.error = e.message; detailView(); }
  }
  async function openRestaurant(id) {
    state.openId = id; state.view = 'detail'; state.files = []; state.payments = []; state.tempPassword = null; state.report = null; state.reportDays = 7; state.error = ''; state.message = '';
    detailView();
    try { state.files = await api('GET', '/api/ops/restaurants/' + encodeURIComponent(id) + '/files'); } catch (e) { state.error = e.message; }
    try { state.payments = await api('GET', '/api/ops/restaurants/' + encodeURIComponent(id) + '/payments'); } catch (e) { state.error = e.message; }
    try { state.report = await api('GET', '/api/ops/restaurants/' + encodeURIComponent(id) + '/report?days=7'); } catch (e) { state.error = e.message; }
    if (state.openId === id) detailView();
  }
  async function refresh() {
    try { state.summary = await api('GET', '/api/ops/summary'); } catch (e) { state.summary = null; }
    try { state.list = await api('GET', '/api/ops/restaurants'); state.error = ''; }
    catch (e) { if (e.status === 401) return loginView('Please log in again'); state.error = e.message; }
    if (state.view === 'list') listView();
  }
  async function logout() { try { await api('POST', '/api/ops/logout'); } catch (e) {} loginView(); }
  async function boot() {
    try {
      const me = await api('GET', '/api/ops/me');
      state.publicUrl = me.publicUrl || '';
      state.view = 'list';
      await refresh();
      if (state.view === 'list') listView();
    } catch (e) {
      if (e.status === 503) return offView(e.message);
      loginView();
    }
  }
  setInterval(() => { if (state.view === 'list' && !document.hidden) refresh(); }, 30000);
  boot();
})();
