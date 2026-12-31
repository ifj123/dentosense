'use strict';
/* DentoSense browser app. Plain JavaScript, no build step. Talks to server.js over /api. */
(() => {
  // ------------------------------------------------------------------ helpers
  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
  const pad = (n) => String(n).padStart(2, '0');
  const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const addDays = (s, n) => { const d = new Date(`${s}T12:00`); d.setDate(d.getDate() + n); return today(d); };
  const app = document.getElementById('app');

  const state = {
    user: null, perms: [], clinicName: 'DentoSense', version: '',
    es: null, connected: false, everConnected: false, view: {}, dirty: false, staff: null,
    apptDate: today(),
  };
  const can = (p) => state.perms.includes('*') || state.perms.includes(p);

  const ROLE_LABEL = { admin: 'Administrator', dentist: 'Dentist', secretary: 'Secretary', assistant: 'Assistant', paymaster: 'Payment master' };
  const ROLE_INFO = {
    admin: 'Runs the clinic: staff accounts, patients, appointments, treatment costs & payments (incl. corrections and options), old paper records, activity log, backups. Can read clinical notes but not write them, and is not a dentist.',
    dentist: "Patients (incl. deleting), clinical visit notes, doctor's notes, images (incl. deleting), view old records, set treatment costs for cash / other patients, view payments, appointments.",
    secretary: "Register/edit patients, print visit reports, appointments & check-in, record amounts paid, set treatment costs for insurance patients. View photos and X-rays and the dentist's next-appointment note. No clinical notes, doctor's notes or old records.",
    assistant: "View patients, visit notes, doctor's notes and old records, upload images, view appointments.",
    paymaster: 'One built-in account (username paymaster) with a fixed password that nobody, not even the administrator, can see, reset or change. The only one who corrects payment amounts, removes payments and adds payments for any patient.',
  };
  const STATUS_LABEL = { requested: 'Awaiting approval', scheduled: 'Scheduled', waiting: 'Waiting', in_chair: 'In chair', approval: 'Insurance approval', payment: 'Payment', done: 'Done', cancelled: 'Cancelled', no_show: 'Missed' };
  const IMAGE_CATEGORIES = ['Intraoral photo', 'Extraoral photo', 'X-ray (periapical)', 'X-ray (bitewing)', 'OPG / Panoramic', 'CBCT', 'Document / Form', 'Other'];
  const UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp', 'image/tiff', 'application/pdf'];

  function fmtDate(s) {
    if (!s) return '—';
    const d = s.length === 10 ? new Date(`${s}T00:00`) : new Date(s);
    return isNaN(d) ? s : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  }
  function fmtDateTime(s) {
    if (!s) return '—';
    const d = new Date(s);
    return isNaN(d) ? s : d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  const fmtAppt = (s) => `${fmtDate(s.slice(0, 10))} ${s.slice(11, 16)}`;
  function age(dob) {
    if (!dob) return null;
    const b = new Date(`${dob}T00:00`); const n = new Date();
    let a = n.getFullYear() - b.getFullYear();
    if (n.getMonth() < b.getMonth() || (n.getMonth() === b.getMonth() && n.getDate() < b.getDate())) a--;
    return a >= 0 ? a : null;
  }
  const fmtSize = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const fullName = (p) => `${p.first_name} ${p.last_name}`;
  const initials = (p) => `${(p.first_name || '?')[0]}${(p.last_name || '')[0] || ''}`.toUpperCase();
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  // ------------------------------------------------------------------ server calls
  async function api(method, url, body) {
    const opts = { method, headers: { 'X-DS': '1' }, credentials: 'same-origin' };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    let res;
    try { res = await fetch(url, opts); } catch {
      throw new Error('Cannot reach the DentoSense server. Check that the server computer is on and connected to the clinic network.');
    }
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : null;
    if (res.status === 401 && state.user) { forceLogout('Your session ended. Please log in again.'); }
    // an insurance patient's arrival: ask the front desk for this visit's insurance limit, then send again with it
    if (res.status === 428 && data && data.needs_limit && body !== undefined) {
      const v = await askVisitLimit(data.needs_limit);
      if (v === null) throw new Error('Not checked in: the insurance limit for this visit is needed first.');
      return api(method, url, { ...body, insurance_limit: v });
    }
    if (!res.ok) { const e = new Error((data && data.error) || `Request failed (${res.status})`); e.status = res.status; e.data = data; throw e; }
    return data;
  }
  // Insurance limit for this visit (asked when an insurance patient arrives). Resolves with the amount typed, or null.
  function askVisitLimit({ name, provider, last_cents, current_cents, current_hidden }) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop choose';
      const pre = current_cents || last_cents;
      wrap.innerHTML = `<form class="modal" role="dialog"><header><h2>🛡 Insurance limit for this visit</h2></header>
        <div class="modal-body"><p class="choose-msg" style="margin-top:0"><b>${esc(name || 'Patient')}</b>${provider ? ` · ${esc(provider)}` : ''}<br>
          <span class="small muted">Enter how much the insurance covers for this visit. The dentist sees it during the visit.</span></p>
          <label class="field"><span class="req">Insurance limit</span><input name="limit" inputmode="decimal" placeholder="e.g. 50000"
            value="${pre && !current_hidden ? (pre / 100).toFixed(2) : ''}" ${current_hidden ? 'disabled' : ''}></label>
          <label class="limit-hidden"><input type="checkbox" name="limit_hidden" ${current_hidden === 1 || current_hidden === true ? 'checked' : ''}> 🙈 <b>Hidden</b> <span class="small muted">· the insurer doesn't disclose the limit</span></label>
          <label class="limit-hidden"><input type="checkbox" name="limit_billed" ${current_hidden === 2 ? 'checked' : ''}> 🧾 <b>Already billed</b> <span class="small muted">· this treatment was already billed to the insurer</span></label>
          ${last_cents && !current_cents ? `<p class="small muted" style="margin:6px 0 0">Filled in from the last limit recorded (${fmtMoney(last_cents)}). Change it if the limit is different now.</p>` : ''}
          <p class="form-error" style="margin:6px 0 0"></p></div>
        <footer class="choose-btns"><button type="button" class="btn ghost" data-x>Go back</button><button class="btn primary">Save &amp; continue</button></footer></form>`;
      document.body.appendChild(wrap);
      const form = wrap.querySelector('form'), inp = form.elements.limit, hid = form.elements.limit_hidden, billed = form.elements.limit_billed;
      const tick = (me, other) => () => {   // Hidden and Already billed exclude each other; either one replaces the amount
        if (me.checked) other.checked = false;
        inp.disabled = hid.checked || billed.checked; form.querySelector('.form-error').textContent = '';
        if (!inp.disabled) inp.focus();
      };
      hid.onchange = tick(hid, billed); billed.onchange = tick(billed, hid);
      setTimeout(() => { inp.focus(); inp.select(); }, 30);
      wrap.querySelector('[data-x]').onclick = () => { wrap.remove(); resolve(null); };
      form.onsubmit = (e) => {
        e.preventDefault();
        if (hid.checked) { wrap.remove(); resolve('hidden'); return; }
        if (billed.checked) { wrap.remove(); resolve('already_billed'); return; }
        const v = inp.value.trim();
        if (!(Number(v.replace(/[, ]/g, '')) > 0)) { form.querySelector('.form-error').textContent = 'Enter an amount, e.g. 50000, or tick "Hidden" or "Already billed".'; return; }
        wrap.remove(); resolve(v);
      };
    });
  }

  // Any "Insurance provider" box suggests the insurers already in use (one spelling each), so "AAR" isn't typed as "aar"
  document.addEventListener('focusin', async (e) => {
    const inp = e.target;
    if (!(inp instanceof HTMLInputElement) || inp.name !== 'insurance_provider' || !state.user) return;
    let dl = document.getElementById('insurer-list');
    if (!dl) { dl = document.createElement('datalist'); dl.id = 'insurer-list'; document.body.appendChild(dl); }
    inp.setAttribute('list', 'insurer-list'); inp.autocomplete = 'off';
    try { dl.innerHTML = (await api('GET', '/api/insurers')).map((n) => `<option value="${esc(n)}">`).join(''); } catch { }
  });

  // Payment forms: typing 0 (nothing paid) shows a required "Why nothing was paid" box.
  const ZERO_WHY = '<label class="field full zero-why hidden"><span class="req">Why nothing was paid</span><input name="zero_reason" maxlength="200" placeholder="e.g. Will pay next visit, treatment free of charge"></label>';
  function zeroPayWire(form, alreadyZero = false) {
    const amt = form.querySelector('[name=amount]'), box = form.querySelector('.zero-why');
    if (!amt || !box) return;
    const sync = () => {
      const zero = /^\s*0+(\.0{1,2})?\s*$/.test(amt.value) && !alreadyZero;
      box.classList.toggle('hidden', !zero); box.querySelector('input').required = zero;
    };
    amt.addEventListener('input', sync); sync();
  }
  // Sends one file as the raw request body; its details go in X-… headers (values URI-encoded)
  function uploadFile(url, file, headers, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      xhr.setRequestHeader('X-DS', '1');
      xhr.setRequestHeader('Content-Type', file.type);
      xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name || 'photo.jpg'));
      for (const [k, v] of Object.entries(headers)) if (v) xhr.setRequestHeader(k, encodeURIComponent(v));
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        let data = null; try { data = JSON.parse(xhr.responseText); } catch { }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new Error((data && data.error) || `Upload failed (${xhr.status})`));
      };
      xhr.onerror = () => reject(new Error('Upload failed: lost connection to the server.'));
      xhr.send(file);
    });
  }

  async function getStaff() {
    if (!state.staff) state.staff = await api('GET', '/api/staff');
    return state.staff;
  }
  function dentistOptions(staff, selected) {
    const list = staff.filter((s) => s.role === 'dentist');
    return `<option value="">— Any dentist —</option>` + list.map((s) =>
      `<option value="${s.id}" ${String(s.id) === String(selected ?? '') ? 'selected' : ''}>${esc(s.full_name)}</option>`).join('');
  }

  // ------------------------------------------------------------------ toasts, modal
  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`; el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), kind === 'alert' ? 12000 : kind === 'error' ? 6000 : 3500);
  }

  function closeModal() { $('#modal-root').innerHTML = ''; }
  function openModal({ title, body, submitLabel = 'Save', onSubmit, wide = false, onClose = null }) {
    const root = $('#modal-root');
    root.innerHTML = `<div class="modal-backdrop"><form class="modal${wide ? ' wide' : ''}">
      <header><h2>${esc(title)}</h2><button type="button" class="icon-btn" data-close aria-label="Close">×</button></header>
      <div class="modal-body">${body}</div>
      <footer><span class="form-error"></span><button type="button" class="btn ghost" data-close>Cancel</button>
      <button class="btn primary" type="submit">${esc(submitLabel)}</button></footer></form></div>`;
    const form = $('form', root);
    $$('[data-close]', root).forEach((b) => { b.onclick = () => { closeModal(); if (onClose) onClose(); }; });
    form.onsubmit = async (e) => {
      e.preventDefault();
      const btn = $('button[type=submit]', form); const err = $('.form-error', form);
      btn.disabled = true; err.textContent = '';
      try { await onSubmit(formData(form), form); closeModal(); }
      catch (x) { err.textContent = x.message; }
      finally { btn.disabled = false; }
    };
    setTimeout(() => { const f = $('input:not([type=hidden]), select, textarea', form); if (f) f.focus(); }, 30);
    return form;
  }
  // Ask the user to pick one of a few actions. Resolves with the chosen value, or null for "Go back".
  function chooseModal({ title, message, choices }) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop choose';
      wrap.innerHTML = `<div class="modal" role="alertdialog"><header><h2>${esc(title)}</h2></header>
        <div class="modal-body"><p class="choose-msg">${esc(message)}</p></div>
        <footer class="choose-btns">${choices.map((c, i) => `<button type="button" class="btn ${c.cls || ''}" data-i="${i}">${esc(c.label)}</button>`).join('')}
          <button type="button" class="btn ghost" data-i="-1">Go back</button></footer></div>`;
      document.body.appendChild(wrap);
      wrap.onclick = (e) => {
        const b = e.target.closest('[data-i]'); if (!b) return;
        wrap.remove(); const i = Number(b.dataset.i); resolve(i < 0 ? null : choices[i].value);
      };
    });
  }
  // Check-in with the server's warnings: the dentist is busy at this time and/or the patient already has a
  // booking today. The user can use that booking, check in anyway (override), or go back.
  async function sendCheckIn(send) {
    try { return await send(false); }
    catch (x) {
      const c = x.status === 409 && x.data && x.data.conflict;
      if (!c || c.hard) throw x;
      const choices = [];
      if (c.booked) choices.push({ label: `Use the ${c.booked.start_at.slice(11, 16)} appointment (mark arrived)`, value: 'use', cls: 'primary' });
      choices.push({ label: c.clashes.length ? 'Check in anyway (double-book)' : 'Check in as a new visit', value: 'override', cls: c.booked ? '' : 'primary' });
      const pick = await chooseModal({ title: c.clashes.length ? 'This dentist is busy' : 'Already booked today', message: x.message, choices });
      if (pick === 'use') { await api('PUT', `/api/appointments/${c.booked.id}`, { status: 'waiting' }); return { id: c.booked.id, usedBooking: true }; }
      if (pick === 'override') return send(true);
      throw new Error('Not checked in. Change the dentist or try again.');
    }
  }

  function formData(form) {
    const o = Object.fromEntries(new FormData(form));
    $$('input[type=checkbox][name]', form).forEach((c) => { o[c.name] = c.checked; });
    return o;
  }
  const fld = (name, label, value = '', o = {}) => {
    const attrs = `name="${name}" ${o.req ? 'required' : ''} ${o.placeholder ? `placeholder="${esc(o.placeholder)}"` : ''} ${o.max ? `max="${o.max}"` : ''} ${o.min ? `min="${o.min}"` : ''}`;
    let input;
    if (o.textarea) input = `<textarea ${attrs}>${esc(value)}</textarea>`;
    else if (o.options) input = `<select ${attrs}>${o.options.map((x) => { const [v, l] = Array.isArray(x) ? x : [x, x]; return `<option value="${esc(v)}" ${String(v) === String(value ?? '') ? 'selected' : ''}>${esc(l)}</option>`; }).join('')}</select>`;
    else input = `<input type="${o.type || 'text'}" ${attrs} value="${esc(value)}" ${o.auto ? `autocomplete="${o.auto}"` : ''}>`;
    return `<label class="field${o.full ? ' full' : ''}${o.cls ? ` ${o.cls}` : ''}"><span class="${o.req ? 'req' : ''}">${esc(label)}</span>${input}</label>`;
  };

  // Allergies and medical conditions: shown in red wherever the patient is in front of someone
  // Red list: the patient missed an appointment; new bookings by the front desk wait for a dentist's approval
  const redTag = (p) => p && p.redlisted_at ? `<span class="red-tag" title="${esc(p.redlist_note || 'Missed an appointment')}">⛔ Red-listed</span>` : '';
  function redBanner(p) {
    if (!p.redlisted_at) return '';
    return `<div class="red-banner" role="alert"><div><b>⛔ Red-listed</b> since ${fmtDate(p.redlisted_at.slice(0, 10))}${p.redlist_note ? `: ${esc(p.redlist_note)}` : ''}.
      <span class="small">${can('redlist.manage') ? 'Bookings you make are approved straight away.' : 'New bookings wait for a dentist to approve them.'} The patient comes off the list when they next attend.</span></div>
      ${can('redlist.manage') ? `<button class="btn sm" data-redclear="${p.id}">Remove from red list</button>` : ''}</div>`;
  }
  function medAlert(p) {
    const rows = [['Allergies', p.allergies], ['Medical conditions', p.medical_history]].filter((r) => r[1] && r[1].trim());
    if (!rows.length) return '';
    return `<div class="med-alert" role="alert"><div class="med-icon">⚠</div><div class="med-rows">${rows.map(([l, v]) =>
      `<div class="med-row"><span class="med-l">${l}</span><span class="med-v">${esc(v)}</span></div>`).join('')}</div></div>`;
  }
  const medPills = (p, full) => `${p.allergies ? `<span class="pill-allergy">⚠ ${full ? `Allergy: ${esc(p.allergies)}` : 'Allergy'}</span>` : ''}${p.medical_history ? ` <span class="pill-allergy">⚕ ${full ? esc(p.medical_history) : 'Medical'}</span>` : ''}`;
  // How the patient pays, as a small tag: insurance (treatment / consultation only) or cash / other
  const PAYER_LABEL = { insurance_treatment: 'Insurance: treatment', insurance_consultation: 'Insurance: consultation only', cash: 'Cash / other' };
  // VIP appointments: a gold pill (reason on hover) and the reason line used on cards
  const vipOf = (x) => !x ? { on: 0 } : 'patient_vip' in x ? { on: x.patient_vip, note: x.patient_vip_note } : { on: x.vip, note: x.vip_note };
  const vipTag = (x) => vipOf(x).on ? `<span class="vip-pill" title="${esc(vipOf(x).note || 'VIP')}">⭐ VIP</span>` : '';
  // the patient's title / label (Staff, Pastor, …): on queue entries it comes as patient_title
  const titleOf = (x) => !x ? '' : 'patient_title' in x ? x.patient_title || '' : x.title || '';
  const titleTag = (x, big) => titleOf(x) ? `<span class="title-pill${big ? ' big' : ''}">🏷 ${esc(titleOf(x))}</span>` : '';
  // insurance approval during a visit: what the dentist asked for and what the front desk answered
  const APPROVAL_OUT = { pending: ['⏳', 'Waiting for the insurer'], approved: ['✓', 'Approved'], denied: ['✕', 'Denied'], later: ['📅', 'Approval to be done another day'] };
  const apprNote = (a, big) => {
    if (!a || !a.approval_status || !APPROVAL_OUT[a.approval_status]) return '';
    const [ic, lbl] = a.approval_status === 'pending' && a.approval_mode === 'later' ? ['📅', 'Approval another day: the secretary requests it'] : APPROVAL_OUT[a.approval_status];
    return `<div class="appr-note ${a.approval_status}${big ? ' big' : ''}"><b>🛡 ${ic} ${lbl}</b>${a.approval_reply ? `: ${esc(a.approval_reply)}` : ''}
      ${a.approval_plan ? `<div class="appr-req">📋 Treatment plan: ${esc(a.approval_plan)}</div>` : ''}
      ${a.approval_billing ? `<div class="appr-req">🧾 What to charge: ${esc(a.approval_billing)}</div>` : ''}
      ${a.approval_request ? `<div class="appr-req">${a.approval_plan || a.approval_billing ? '✎ Note' : 'For'}: ${esc(a.approval_request)}</div>` : ''}</div>`;
  };
  const vipNote = (x) => vipOf(x).on && vipOf(x).note ? `<div class="vip-note">“${esc(vipOf(x).note)}”</div>` : '';
  const payerTag = (p) => p.payer_type && PAYER_LABEL[p.payer_type]
    ? `<span class="payer payer-${p.payer_type.startsWith('insurance') ? 'ins' : 'cash'}">${p.payer_type.startsWith('insurance') ? '🛡' : '💵'} ${PAYER_LABEL[p.payer_type]}${p.payer_type.startsWith('insurance') && p.insurance_provider ? ` · ${esc(p.insurance_provider)}` : ''}${p.payer_type.startsWith('insurance') && p.insurance_limit_cents ? ` · limit ${fmtMoney(p.insurance_limit_cents)}` : ''}</span>`
    : '<span class="payer payer-unset" title="Edit the patient to choose insurance or cash / other">⚠ Payment type not set</span>';
  // Who enters the treatment cost: the secretary for insurance patients, the dentist for cash / other (admin: both)
  const insured = (p) => String((p && p.payer_type) || '').startsWith('insurance');
  const BILL_LABEL = { already_billed: 'Already billed', no_bill: 'No bill' };
  const billMark = (st, note) => `<span class="bill-mark">🧾 <b>${BILL_LABEL[st]}</b>${note ? ` · ${esc(note)}` : ''}</span>`;
  const canCost = (p) => state.user.role === 'admin' || (insured(p) ? can('charges.insurance') : can('charges.write'));
  const costWho = (p) => (insured(p) ? 'the secretary enters the cost (insurance patient)' : 'the dentist enters the cost');
  // A cost line: billed to the patient, or an insurance claim (waiting / cleared / rejected -> patient pays)
  function claimTag(c) {
    if (c.billed_to === 'insurance') return `<span class="claim claim-${c.claim_status}">🛡 ${esc(c.insurer || 'Insurance')} · ${c.claim_status === 'cleared' ? `<b>Already paid</b> ${fmtDate(c.cleared_on)}` : '<b>Already billed</b>'}</span>`;
    if (c.claim_status === 'rejected') return `<span class="claim claim-rejected">🛡 ${esc(c.insurer || 'Insurance')} rejected · patient pays</span>`;
    return '';
  }
  const costText = (c) => `<b>${fmtMoney(c.amount_cents)}</b> · ${esc(c.description)}${c.claim_ref ? ` <span class="small muted">· claim ${esc(c.claim_ref)}</span>` : ''} ${claimTag(c)}`;
  // Treatment cost / paid / balance remaining for a patient (payments can be made in parts)
  function acctHtml(a, p) {
    const insLine = a && (a.insurance_pending_cents || a.insurance_cleared_cents) ? `<div class="acct-ins">🛡 Insurance: ${a.insurance_pending_cents ? `<b>${fmtMoney(a.insurance_pending_cents)}</b> already billed` : ''}${a.insurance_pending_cents && a.insurance_cleared_cents ? ' · ' : ''}${a.insurance_cleared_cents ? `${fmtMoney(a.insurance_cleared_cents)} already paid` : ''}</div>` : '';
    return acctCore(a, p) + insLine;
  }
  function acctCore(a, p) {
    if (!a || (!a.charged_cents && !a.paid_cents)) return '';
    if (!a.charged_cents) return `<div class="acct"><div><span>Paid so far</span><b class="ok">${fmtMoney(a.paid_cents)}</b></div>
      <div class="acct-note small muted">No treatment cost entered yet${canCost(p) ? '' : ` (${costWho(p)})`}.</div></div>`;
    const bal = a.balance_cents;
    return `<div class="acct"><div><span>Total cost</span><b>${fmtMoney(a.charged_cents)}</b></div>
      <div><span>Paid</span><b class="ok">${fmtMoney(a.paid_cents)}</b></div>
      <div class="${bal > 0 ? 'owe' : 'clear'}"><span>${bal > 0 ? 'Balance remaining' : bal < 0 ? 'In credit' : 'Balance'}</span><b>${bal ? fmtMoney(Math.abs(bal)) : '✓ Fully paid'}</b></div></div>`;
  }

  // ------------------------------------------------------------------ live updates
  function startLive() {
    stopLive();
    const es = new EventSource('/api/events');
    state.es = es;
    es.onopen = () => {
      const wasDown = state.everConnected && !state.connected;
      state.connected = true; state.everConnected = true; setLive();
      if (wasDown) { toast('Reconnected to the server.', 'success'); refreshView(); }
    };
    es.onerror = async () => {
      state.connected = false; setLive();
      if (es.readyState === EventSource.CLOSED) {     // the server refused the stream (e.g. logged out)
        try { const r = await fetch('/api/me'); if (r.status === 401) { forceLogout('Your session ended. Please log in again.'); return; } } catch { }
        setTimeout(() => { if (state.user && state.es === es) startLive(); }, 3000);
      }
    };
    es.onmessage = (e) => {
      let ev; try { ev = JSON.parse(e.data); } catch { return; }
      onLiveEvent(ev);
    };
  }
  function stopLive() { if (state.es) { state.es.close(); state.es = null; } state.connected = false; }
  function setLive() {
    const el = $('#live'); if (!el) return;
    el.className = `live ${state.connected ? 'on' : 'off'}`;
    el.textContent = state.connected ? 'Live – connected' : 'Offline – reconnecting…';
    const b = $('#offline');
    if (b) b.classList.toggle('hidden', state.connected || !state.everConnected);
  }
  const refreshView = debounce(() => {
    const v = state.view;
    if (v.refresh) v.refresh().catch((e) => toast(e.message, 'error'));
  }, 250);

  document.addEventListener('click', async (e) => {
    const ap = e.target.closest('[data-approve]'), de = e.target.closest('[data-decline]'), rc = e.target.closest('[data-redclear]');
    if (!ap && !de && !rc) return;
    e.preventDefault(); e.stopPropagation();
    const b = ap || de || rc; b.disabled = true;
    try {
      if (rc) { if (!confirm('Take this patient off the red list? Their bookings will no longer need approval.')) { b.disabled = false; return; }
        await api('POST', `/api/patients/${rc.dataset.redclear}/redlist/clear`, {}); toast('Taken off the red list.', 'success'); }
      else if (ap) { await api('PUT', `/api/appointments/${ap.dataset.approve}`, { status: 'scheduled' }); toast('Booking approved. The patient is off the red list.', 'success'); }
      else { if (!confirm('Decline this booking? It will be cancelled.')) { b.disabled = false; return; }
        await api('PUT', `/api/appointments/${de.dataset.decline}`, { status: 'cancelled' }); toast('Booking declined.'); }
      if (state.view && state.view.refresh) await state.view.refresh();
    } catch (x) { toast(x.message, 'error'); b.disabled = false; }
  });
  function onLiveEvent(ev) {
    if (ev.type === 'hello') return;
    if (ev.type === 'logout') { forceLogout('An administrator changed your account. Please log in again.'); return; }
    const mine = ev.by_id === state.user?.id;
    const dentist = state.user?.role === 'dentist';
    const forOtherDentist = dentist && ev.type === 'appointment' && ev.dentist_id && ev.dentist_id !== state.user.id;
    const nowWaiting = ev.type === 'appointment' && ev.status === 'waiting' && (ev.action === 'created' || /arrived|insurance approval|sent back/.test(ev.summary || ''));
    if (!mine && !forOtherDentist) {
      if (dentist && nowWaiting) toast(`🔔 ${ev.dentist_id ? 'Your patient' : 'For any dentist'}: ${ev.summary}`, 'alert');
      else if (ev.type === 'appointment' && ev.status === 'requested' && ev.action === 'created' && can('redlist.manage')) toast(`🔔 Approval needed: ${ev.by} ${ev.summary}. See Today.`, 'alert');
      else if (ev.type === 'appointment' && ev.status === 'approval' && can('payments.write')) toast(`🔔 🛡 ${ev.by}: ${ev.summary}`, 'alert');
      else if (ev.type === 'appointment' && ev.status === 'payment' && can('payments.write') && /ready for payment/.test(ev.summary || '')) toast(`🔔 ${ev.by}: ${ev.summary}`, 'alert');
      else if (ev.summary) toast(`${ev.by}: ${ev.summary}`);
    }
    if (ev.type === 'user') state.staff = null;
    if (ev.type === 'reminder') updateRemBadge();
    if (ev.type === 'payment-options') state.pay = null;
    const v = state.view;
    if (v.live && !v.live.includes('*') && !v.live.includes(ev.type)) return;
    if (v.filter && !v.filter(ev)) return;
    if (state.dirty && !v.handlesDirty) { if (!mine) showStale(ev); return; }
    refreshView();
  }
  function showStale(ev) {
    const b = $('#banner'); if (!b) return;
    b.innerHTML = `<div class="stale-banner"><span><b>${esc(ev.by)}</b> just changed this record. Saving now will overwrite their change.</span>
      <button class="btn sm" id="stale-reload">Discard my edits &amp; reload</button></div>`;
    $('#stale-reload').onclick = () => { state.dirty = false; render(); };
  }

  // ------------------------------------------------------------------ session & routing
  function setSession(me) {
    state.user = me.user; state.perms = me.permissions || []; state.clinicName = me.clinicName; state.version = me.version;
    state.staff = null;
    document.title = `DentoSense · ${me.clinicName}`;
  }
  function forceLogout(message) {
    if (!state.user) return;
    state.user = null; stopLive();
    renderAuth(message);
  }

  const ROUTES = [
    ['dashboard', /^\/dashboard$/, viewDashboard],
    ['patients', /^\/patients$/, viewPatients, 'patients.read'],
    ['patients', /^\/patients\/new$/, viewPatientForm, 'patients.write'],
    ['patients', /^\/patients\/(\d+)\/edit$/, viewPatientForm, 'patients.write'],
    ['patients', /^\/patients\/(\d+)(?:\/(\w+))?$/, viewPatient, 'patients.read'],
    ['records', /^\/records(?:\/patient\/(\d+))?$/, viewRecords, 'records.read'],
    ['dashboard', /^\/visit\/(\d+)$/, viewVisit, 'appointments.read'],
    ['appointments', /^\/appointments$/, viewAppointments, 'appointments.read'],
    ['reminders', /^\/reminders$/, viewReminders, 'patients.read'],
    ['payments', /^\/payments$/, viewPayments, 'payments.read'],
    ['claims', /^\/claims$/, viewClaims, 'claims.manage'],
    ['users', /^\/users$/, viewUsers, 'users.manage'],
    ['activity', /^\/activity$/, viewActivity, 'audit.read'],
    ['settings', /^\/settings$/, viewSettings],
  ];

  window.addEventListener('beforeunload', (e) => { if (state.dirty) { e.preventDefault(); e.returnValue = ''; } });

  let lastHash = location.hash;
  async function render() {
    if (state.dirty && location.hash !== lastHash && !confirm('You have unsaved changes. Leave this page and lose them?')) {
      history.replaceState(null, '', lastHash); return;
    }
    lastHash = location.hash;
    closeModal(); closeLightbox();
    state.dirty = false;
    const view = state.view = {};
    if (!state.user) return renderAuth();
    ensureShell();
    updateRemBadge();
    $('#banner').innerHTML = '';
    const p = location.hash.replace(/^#/, '') || '/dashboard';
    for (const [nav, re, fn, perm] of ROUTES) {
      const m = p.match(re);
      if (!m) continue;
      if (perm && !can(perm)) break;
      $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === nav));
      const main = document.createElement('div');
      main.innerHTML = '<div class="muted">Loading…</div>';
      $('#main').replaceChildren(main);
      window.scrollTo(0, 0);
      try { await fn(main, m, view); }
      catch (e) { main.innerHTML = `<div class="card"><h2>Could not load this page</h2><p class="muted">${esc(e.message)}</p><a class="btn" href="#/dashboard">Back to dashboard</a></div>`; }
      return;
    }
    location.hash = '#/dashboard';
  }

  // Line icons drawn inline (no icon font or internet needed)
  const ICON_PATHS = {
    shield: '<path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6z"/><path d="m8.8 12 2.2 2.2 4.2-4.4"/>',
    claim: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6M9 16h3"/>',
    today: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    patients: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.3c2.1.7 3.5 2.8 3.5 5.7"/>',
    records: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>',
    bell: '<path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    payments: '<rect x="2.5" y="5" width="19" height="14" rx="2"/><path d="M2.5 10h19M6.5 15h4"/>',
    staff: '<path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z"/><path d="m9 12 2 2 4-4"/>',
    activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
    settings: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  };
  const icon = (k) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[k]}</svg>`;

  function ensureShell() {
    if ($('#main')) return;
    const nav = [
      ['dashboard', '#/dashboard', icon('today'), 'Today', true],
      ['patients', '#/patients', icon('patients'), 'Patients', can('patients.read')],
      ['records', '#/records', icon('records'), 'Old records', can('records.read')],
      ['appointments', '#/appointments', icon('calendar'), 'Appointments', can('appointments.read')],
      ['reminders', '#/reminders', icon('bell'), 'Reminders<span class="nav-n hidden" id="rem-n"></span>', can('patients.read')],
      ['payments', '#/payments', icon('payments'), 'Payments', can('payments.read')],
      ['claims', '#/claims', icon('claim'), 'Insurance claims', can('claims.manage')],
      ['users', '#/users', icon('staff'), 'Staff & roles', can('users.manage')],
      ['activity', '#/activity', icon('activity'), 'Activity log', can('audit.read')],
      ['settings', '#/settings', icon('settings'), 'Settings & network', true],
    ].filter((n) => n[4]);
    app.innerHTML = `<div class="shell">
      <header class="topbar"><button class="menu-btn" id="menu-btn" aria-label="Open menu" aria-expanded="false">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg></button>
        <a class="top-brand" href="#/dashboard"><img src="/favicon.svg" alt=""><b>DentoSense</b></a></header>
      <div class="nav-scrim" id="nav-scrim"></div>
      <aside class="sidebar">
        <div class="brand"><img src="/favicon.svg" alt=""><div><b>DentoSense</b><span>${esc(state.clinicName)}</span></div></div>
        <nav class="nav">${nav.map(([k, href, ico, label]) => `<a href="${href}" data-nav="${k}"><span class="ico">${ico}</span>${label}</a>`).join('')}</nav>
        <div class="sidebar-foot">
          <div class="who"><span class="who-av">${esc(state.user.full_name.split(/\s+/).filter((w) => !/^dr\.?$/i.test(w)).map((w) => w[0]).slice(0, 2).join('').toUpperCase())}</span>
            <div><b>${esc(state.user.full_name)}</b>${esc(ROLE_LABEL[state.user.role])}</div></div>
          <div id="live" class="live">Connecting…</div>
          <button class="btn sm" id="logout">Log out</button>
        </div>
      </aside>
      <main class="main">
        <div id="offline" class="offline-banner hidden">Lost connection to the DentoSense server. Changes cannot be saved until it is back. Reconnecting automatically…</div>
        <div id="banner"></div>
        <div id="main"></div>
      </main></div>`;
    setLive();
    // Phones: the menu slides in from the left and closes again when a page is chosen
    const shell = $('.shell'), mb = $('#menu-btn');
    const setMenu = (open) => { shell.classList.toggle('menu-open', open); mb.setAttribute('aria-expanded', String(open)); };
    mb.onclick = () => setMenu(!shell.classList.contains('menu-open'));
    $('#nav-scrim').onclick = () => setMenu(false);
    $('.nav').addEventListener('click', (e) => { if (e.target.closest('a')) setMenu(false); });
    window.addEventListener('hashchange', () => setMenu(false));
    $('#logout').onclick = async () => {
      if (state.dirty && !confirm('You have unsaved changes. Log out anyway?')) return;
      try { await api('POST', '/api/logout'); } catch { }
      state.dirty = false; state.user = null; stopLive(); renderAuth();
    };
  }

  // ------------------------------------------------------------------ login / first-time setup
  async function renderAuth(message) {
    let info;
    try { info = await (await fetch('/api/setup')).json(); }
    catch {
      app.innerHTML = `<div class="auth"><div class="card"><h2>Cannot reach the server</h2><p class="muted">Make sure the DentoSense server computer is switched on, the DentoSense window is open on it, and this device is on the clinic network.</p><button class="btn primary" id="retry">Try again</button></div></div>`;
      $('#retry').onclick = () => renderAuth(message);
      return;
    }
    state.clinicName = info.clinicName;
    const setup = info.needsSetup;
    app.innerHTML = `<div class="auth"><div class="card">
      <div class="brand-big"><img src="/favicon.svg" alt=""><h1>DentoSense</h1><div class="muted">${esc(info.clinicName)}</div></div>
      ${setup ? `<p class="small muted" style="margin-top:0">Welcome! This is the first start. Create the <b>administrator</b> account. You will add the other staff (dentists, secretaries, assistants) after logging in.</p>` : ''}
      ${message ? `<p class="alert-allergy" style="font-weight:500">${esc(message)}</p>` : ''}
      <form id="auth-form">
        ${setup ? fld('full_name', 'Your full name', '', { req: true }) : ''}
        ${fld('username', 'Username', '', { req: true, auto: 'username' })}
        ${fld('password', 'Password', '', { req: true, type: 'password', auto: setup ? 'new-password' : 'current-password' })}
        ${setup ? fld('password2', 'Repeat password', '', { req: true, type: 'password', auto: 'new-password' }) : ''}
        <span class="form-error"></span>
        <button class="btn primary" type="submit">${setup ? 'Create administrator & start' : 'Log in'}</button>
      </form>
      <p class="small muted" style="text-align:center;margin-bottom:0">Version ${esc(info.version)}</p></div></div>`;
    const form = $('#auth-form');
    form.onsubmit = async (e) => {
      e.preventDefault();
      const d = formData(form); const err = $('.form-error', form);
      err.textContent = '';
      if (setup && d.password !== d.password2) { err.textContent = 'The two passwords do not match.'; return; }
      try {
        const me = await api('POST', setup ? '/api/setup' : '/api/login', d);
        setSession(me); startLive();
        if (!location.hash || location.hash === '#/') location.hash = '#/dashboard';
        render();
      } catch (x) { err.textContent = x.message; }
    };
  }

  // ------------------------------------------------------------------ dashboard
  async function viewDashboard(main, m, view) {
    const h = new Date().getHours();
    const hello = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
    // One screen for the day: find a patient, register or check in, and the queue. Click a card to open the visit.
    main.innerHTML = `
      <div class="page-head"><div><h1>${hello}, ${esc(state.user.full_name)}</h1>
        <div class="muted">${new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</div></div>
        <div class="actions">${can('appointments.write') ? '<button class="btn primary" id="checkin">Check in a patient</button>' : ''}
        ${can('patients.write') ? '<a class="btn" href="#/patients/new">+ New patient</a>' : ''}</div></div>
      ${can('patients.read') ? `<div class="card today-search"><input id="dq" type="search" placeholder="Find a patient: name, phone or file number…" autocomplete="off">
        <div id="dq-res" class="picker-results hidden"></div></div>` : ''}
      ${can('appointments.read') ? '<div id="approvals"></div><div class="board" id="board"></div>' : ''}`;

    async function load() {
      if (!can('appointments.read')) return;
      // bookings for red-listed patients that wait for a dentist's approval (any date)
      const reqs = await api('GET', '/api/appointment-requests');
      $('#approvals', main).innerHTML = reqs.length ? `<div class="card approvals"><div class="card-head"><h2>⛔ ${can('redlist.manage') ? 'Bookings waiting for your approval' : 'Bookings waiting for a dentist to approve'} <span class="lane-n">${reqs.length}</span></h2></div>
        <p class="small muted" style="margin-top:0">These patients missed an earlier appointment (red-listed).</p>
        ${reqs.map((a) => `<div class="appr-row"><span><b>${fmtAppt(a.start_at)}</b> · <a href="#/patients/${a.patient_id}"><b>${esc(fullName(a))}</b></a>${a.reason ? ` · ${esc(a.reason)}` : ''} <span class="small muted">· ${esc(a.dentist_name || 'any dentist')}${a.redlist_note ? ` · ${esc(a.redlist_note)}` : ''}</span></span>
          <span class="nowrap">${approveBtns(a)}</span></div>`).join('')}</div>` : '';
      let appts = await api('GET', `/api/appointments?date=${today()}`);
      if (state.user.role === 'dentist') appts = appts.filter((a) => !a.dentist_id || a.dentist_id === state.user.id);
      const lanes = [['scheduled', 'Booked'], ['waiting', 'Waiting'], ['in_chair', 'In the chair'], ['approval', 'Approval'], ['payment', 'Payment'], ['done', 'Finished']];
      // [next status, button, who may press it]; the payment step opens the visit so the payment is entered first
      const next = { scheduled: ['waiting', 'Arrived', 'appointments.write'], waiting: ['in_chair', 'Call in', 'visits.write'],
        in_chair: ['payment', '↩ Return to secretary', 'visits.write'], approval: ['open', '🛡 Approval outcome', 'payments.write'], payment: ['open', 'Take payment & end visit', 'payments.write'] };
      const waitNote = { waiting: 'Waiting for the dentist', in_chair: 'With the dentist', approval: 'At the front desk for insurance approval', payment: 'At the front desk for payment' };
      const act = (a, st) => {
        const n = st === 'approval' && a.approval_mode === 'later' ? ['open', '📅 Approval another day · end visit', 'payments.write'] : next[st];
        if (n && can(n[2])) return n[0] === 'open' ? `<div class="acts"><span class="btn sm primary">${n[1]}</span></div>`
          : `<div class="acts"><button class="btn sm primary" data-appt="${a.id}" data-status="${n[0]}">${n[1]}</button></div>`;
        return waitNote[st] ? `<div class="q-note">${waitNote[st]}</div>` : '';
      };
      $('#board', main).innerHTML = lanes.map(([st, label]) => {
        const items = appts.filter((a) => a.status === st);
        return `<div class="lane lane-${st}"><h3><span class="lane-dot"></span>${label}<span class="lane-n">${items.length}</span></h3>${items.map((a) => `
          <a class="qcard${vipOf(a).on ? ' vip' : ''}" href="#/visit/${a.id}">${vipOf(a).on ? '<span class="vip-ribbon">VIP</span>' : ''}<div class="t">${esc(a.start_at.slice(11, 16))}${a.dentist_name ? ` · ${esc(a.dentist_name)}` : ''}</div>
          <div class="n">${vipOf(a).on ? '<span class="vip-star">★</span> ' : ''}${esc(fullName(a))} ${titleTag(a)}</div>
          ${vipNote(a)}
          ${['waiting', 'in_chair', 'approval'].includes(st) ? apprNote(a) : ''}
          ${a.return_note && ['waiting', 'in_chair'].includes(st) ? `<div class="back-note">↩ To correct: ${esc(a.return_note)}</div>` : ''}
          ${a.reason ? `<div class="small muted">${esc(a.reason)}</div>` : ''}
          ${payerTag(a)}
          ${a.allergies || a.medical_history || a.redlisted_at ? `<div class="med-pills">${redTag(a)} ${medPills(a, true)}</div>` : ''}
          ${act(a, st)}
          </a>`).join('') || '<div class="small muted" style="padding:4px">—</div>'}</div>`;
      }).join('');
    }
    main.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-appt]');
      if (!b) return;
      e.preventDefault();   // the button sits inside the card link: move the patient on without opening the visit
      b.disabled = true;
      try { await api('PUT', `/api/appointments/${b.dataset.appt}`, { status: b.dataset.status }); await load(); }
      catch (x) {
        if (x.status === 409 && b.dataset.status === 'payment') { toast(x.message, 'error'); location.hash = `#/visit/${b.dataset.appt}`; return; }   // no cost yet: open the visit to enter it
        toast(x.message, 'error'); b.disabled = false;
      }
    });
    const ci = $('#checkin', main);
    if (ci) ci.onclick = () => appointmentModal({ checkIn: true, onSaved: load });
    const dq = $('#dq', main), dres = $('#dq-res', main);
    if (dq) {
      dq.addEventListener('input', debounce(async () => {
        const term = dq.value.trim();
        if (!term) { dres.classList.add('hidden'); return; }
        try {
          const list = await api('GET', `/api/patients?q=${encodeURIComponent(term)}&limit=10`);
          dres.classList.remove('hidden');
          dres.innerHTML = list.map((p) => `<a href="#/patients/${p.id}"><b>${esc(fullName(p))}</b>
            <span class="small muted">${esc(p.file_no)} · ${esc(p.phone || 'no phone')}</span></a>`).join('')
            || `<div class="small muted" style="padding:8px">No patient found.${can('patients.write') ? ' <a href="#/patients/new">Register a new patient</a>' : ''}</div>`;
        } catch (x) { toast(x.message, 'error'); }
      }, 200));
    }
    view.live = ['patient', 'appointment', 'user'];
    view.refresh = load;
    await load();
  }

  // ------------------------------------------------------------------ patients list
  async function viewPatients(main, m, view) {
    main.innerHTML = `<div class="page-head"><h1>Patients</h1><div class="actions">
      ${can('patients.write') ? '<a class="btn primary" href="#/patients/new">+ Register new patient</a>' : ''}</div></div>
      <div class="card"><input id="q" type="search" placeholder="Search by name, phone, file number (DS-00012) or ID number…" autofocus>
      <div class="table-wrap" style="margin-top:12px"><table class="table"><thead><tr><th>File no.</th><th>Name</th><th class="hide-sm">Age / sex</th><th>Phone</th><th class="hide-sm">Last visit</th></tr></thead><tbody id="rows"></tbody></table></div>
      <div class="small muted" id="count"></div></div>`;
    let q = '';
    async function load() {
      const list = await api('GET', `/api/patients?q=${encodeURIComponent(q)}&limit=200`);
      $('#rows', main).innerHTML = list.map((p) => `<tr class="click" data-id="${p.id}">
        <td class="nowrap"><span class="code">${esc(p.file_no)}</span></td>
        <td><b>${esc(fullName(p))}</b> ${vipTag(p)} ${titleTag(p)}${p.allergies || p.medical_history || p.redlisted_at ? `<div class="med-pills">${redTag(p)} ${medPills(p)}</div>` : ''}</td>
        <td class="hide-sm">${age(p.dob) ?? '—'}${p.gender ? ` / ${esc(p.gender[0])}` : ''}</td>
        <td class="nowrap">${esc(p.phone || '—')}</td><td class="hide-sm">${fmtDate(p.last_visit)}</td></tr>`).join('')
        || `<tr><td colspan="5" class="empty">${q ? 'No patient matches this search.' : 'No patients registered yet.'}</td></tr>`;
      $('#count', main).textContent = list.length >= 200 ? 'Showing the 200 most recently updated. Search to narrow down.' : '';
    }
    $('#q', main).addEventListener('input', debounce((e) => { q = e.target.value.trim(); load().catch((x) => toast(x.message, 'error')); }, 250));
    $('#rows', main).addEventListener('click', (e) => { const tr = e.target.closest('tr[data-id]'); if (tr) location.hash = `#/patients/${tr.dataset.id}`; });
    view.live = ['patient', 'visit', 'image'];
    view.refresh = load;
    await load();
  }

  // ------------------------------------------------------------------ register / edit patient
  async function viewPatientForm(main, m, view) {
    const id = m[1] ? Number(m[1]) : null;
    const p = id ? await api('GET', `/api/patients/${id}`) : {};
    // Only what the front desk needs on day one is shown; the rest is folded away under "More details"
    const MORE = ['national_id', 'occupation', 'email', 'address', 'emergency_name', 'emergency_phone', 'referred_by', 'medications', 'notes'];
    const hasMore = MORE.some((k) => p[k]);
    main.innerHTML = `<div class="page-head"><div><h1>${id ? `Edit ${esc(fullName(p))}` : 'New patient'}</h1>
      ${id ? `<div class="muted">File ${esc(p.file_no)}</div>` : '<div class="muted">Only the name and how the patient will pay are required. Everything else can be added later.</div>'}</div></div>
      <form class="card" id="pform">
        <div class="form-grid cols-3">
          ${fld('first_name', 'First name', p.first_name, { req: true })}
          ${fld('last_name', 'Last name', p.last_name, { req: true })}
          ${fld('phone', 'Phone', p.phone, { type: 'tel' })}
          ${fld('gender', 'Sex', p.gender, { options: ['', 'Female', 'Male', 'Other'] })}
          <div class="dob-field">${fld('dob', 'Date of birth (optional)', p.dob, { type: 'date', max: today() })}
            <button type="button" class="link-btn" id="dob-clear">Clear date</button></div>
          ${fld('alt_phone', 'Other phone', p.alt_phone, { type: 'tel', placeholder: 'optional' })}
        </div>
        ${id ? `<div class="form-grid" style="margin-top:12px">   <!-- new patients: the dentist records these in the visit notes -->
          ${fld('allergies', '⚠ Allergies', p.allergies, { textarea: true, cls: 'field-alert', placeholder: 'e.g. Penicillin, latex. Leave empty if none.' })}
          ${fld('medical_history', '⚠ Medical conditions', p.medical_history, { textarea: true, cls: 'field-alert', placeholder: 'Diabetes, heart problems, pregnancy, bleeding disorders… Leave empty if none.' })}
        </div>` : ''}
        <div class="payer-box"><div class="lbl req">How will the patient pay?</div>
          <div class="pay-options">${Object.entries(PAYER_LABEL).map(([k, l]) => `<label class="chip-radio"><input type="radio" name="payer_type" value="${k}" ${p.payer_type === k ? 'checked' : ''} required><span>${k.startsWith('insurance') ? '🛡' : '💵'} ${l}</span></label>`).join('')}</div>
          <div class="form-grid ${(p.payer_type || '').startsWith('insurance') ? '' : 'hidden'}" id="ins-fields" style="margin-top:10px">
            ${fld('insurance_provider', 'Insurance provider', p.insurance_provider, { placeholder: 'e.g. NHIF / SHA, AAR, Jubilee' })}
            ${fld('insurance_number', 'Insurance / member no.', p.insurance_number)}
            ${fld('insurance_limit', 'Insurance limit (amount covered)', p.insurance_limit_cents ? (p.insurance_limit_cents / 100).toFixed(2) : '', { placeholder: 'e.g. 50000 (optional)', inputmode: 'decimal' })}</div></div>
        <div class="title-box" style="margin-top:14px">
          <label class="field"><span>🏷 Title <span class="muted" style="font-weight:400">(optional)</span></span>
            <input name="title" maxlength="40" list="title-suggest" value="${esc(p.title || '')}" placeholder="e.g. Staff, Pastor, Board member, Corporate client"></label>
          <datalist id="title-suggest">${['Staff', 'Staff family', 'Doctor', 'Pastor', 'Board member', 'Corporate client', 'Student', 'Senior citizen', 'Child'].map((t) => `<option value="${t}">`).join('')}</datalist>
          <span class="small muted">Shown as a badge next to their name on every screen. Any patient can have one, VIP or not.</span>
        </div>
        <div class="vip-box${p.vip ? ' on' : ''}" style="margin-top:14px">
          <label class="vip-switch"><input type="checkbox" name="vip" ${p.vip ? 'checked' : ''}><span class="vip-knob"></span>
            <span class="vip-lbl"><b>⭐ VIP patient</b><span class="small muted">Their cards turn gold on every visit, so the whole team knows to give extra care</span></span></label>
          <label class="field vip-why"><span class="req">Why VIP?</span><input name="vip_note" maxlength="200" value="${esc(p.vip_note || '')}" placeholder="e.g. Board member, referred by Dr Kim, very anxious patient"></label>
        </div>
        <details class="more" ${hasMore ? 'open' : ''}><summary>More details (contact, emergency, medications…)</summary>
          <div class="form-grid cols-3">
            ${fld('email', 'Email', p.email, { type: 'email' })}
            ${fld('national_id', 'ID / passport no.', p.national_id)}
            ${fld('address', 'Address', p.address, { full: true })}
            ${fld('emergency_name', 'Emergency contact', p.emergency_name)}
            ${fld('emergency_phone', 'Emergency phone', p.emergency_phone, { type: 'tel' })}
            ${fld('occupation', 'Occupation', p.occupation)}
            ${fld('referred_by', 'Referred by', p.referred_by)}
            ${fld('medications', 'Current medications', p.medications, { textarea: true, full: true })}
            ${fld('notes', 'Front-desk notes', p.notes, { textarea: true, full: true })}
          </div></details>
        ${!id && can('appointments.write') ? `<div class="checkin-box">
          <label class="check"><input type="checkbox" name="check_in"> <b>Check in now</b> (patient is here today)</label>
          <div class="form-grid hidden" id="checkin-fields">${fld('check_in_reason', 'Reason for visit', '', { placeholder: 'e.g. Toothache, cleaning, consultation' })}
          <label class="field"><span>Dentist</span><select name="check_in_dentist_id"><option value="">— Any dentist —</option></select></label></div></div>` : ''}
        <div style="display:flex;gap:8px;justify-content:flex-end;align-items:center">
          <span class="form-error"></span>
          <a class="btn ghost" href="${id ? `#/patients/${id}` : '#/patients'}">Cancel</a>
          <button class="btn primary" type="submit">${id ? 'Save changes' : 'Register patient'}</button></div>
      </form>`;
    const form = $('#pform', main);
    // Date of birth is optional: it can be cleared, and a half-typed date never blocks saving
    const dob = form.elements.dob;
    $('#dob-clear', form).onclick = () => { dob.value = ''; state.dirty = true; };
    dob.addEventListener('invalid', (e) => {
      if (!dob.validity.badInput) return;   // e.g. a date in the future: let the browser explain
      e.preventDefault(); dob.value = '';
      toast('The date of birth was incomplete, so it was left empty. You can add it later.');
      setTimeout(() => form.requestSubmit(), 0);
    });
    form.addEventListener('change', (e) => {   // insurance details only when insurance is chosen
      if (e.target.name === 'payer_type') $('#ins-fields', form).classList.toggle('hidden', !e.target.value.startsWith('insurance'));
    });
    const ciBox = form.elements.check_in;   // check-in is a deliberate choice: its fields show once it is ticked
    if (ciBox) ciBox.onchange = () => $('#checkin-fields', form).classList.toggle('hidden', !ciBox.checked);
    const dsel = $('[name=check_in_dentist_id]', form);
    if (dsel) getStaff().then((st) => { dsel.innerHTML = dentistOptions(st); }).catch(() => { });
    form.addEventListener('input', () => { state.dirty = true; });
    const vipBox = $('.vip-box', form), vipCb = $('[name=vip]', form);
    vipCb.addEventListener('change', () => { vipBox.classList.toggle('on', vipCb.checked); if (vipCb.checked) $('[name=vip_note]', form).focus(); });
    form.onsubmit = async (e) => {
      e.preventDefault();
      const btn = $('button[type=submit]', form); const err = $('.form-error', form);
      btn.disabled = true; err.textContent = '';
      try {
        const fd = formData(form);
        if (fd.vip && !String(fd.vip_note || '').trim()) throw new Error('Add a short note on why this patient is VIP.');
        const saved = id ? await api('PUT', `/api/patients/${id}`, fd)
          : fd.check_in ? await sendCheckIn((override) => api('POST', '/api/patients', { ...fd, override }))
          : await api('POST', '/api/patients', fd);
        state.dirty = false;
        toast(id ? 'Changes saved.' : `${fullName(saved)} registered as ${saved.file_no}.`, 'success');
        location.hash = saved.checked_in_appointment_id ? `#/visit/${saved.checked_in_appointment_id}` : `#/patients/${saved.id}`;
      } catch (x) { err.textContent = x.message; btn.disabled = false; }
    };
    if (id) { view.live = ['patient']; view.filter = (ev) => ev.patient_id === id; view.refresh = async () => render(); }   // untouched form: reload with the other person's changes
  }

  // ------------------------------------------------------------------ patient portal
  async function viewPatient(main, m, view) {
    const id = Number(m[1]);
    // Three tabs: Visits (everything that happened, newest first), Details (who they are + doctor's notes), Images
    const tabs = [['visits', 'Visits'], ['details', 'Details'], can('images.read') && ['images', 'Images']].filter(Boolean);
    const OLD_TABS = { overview: 'details', notes: 'details', payments: 'visits', appointments: 'visits' };   // old links still work
    const want = OLD_TABS[m[2]] || m[2];
    const tab = tabs.some((t) => t[0] === want) ? want : 'visits';
    main.innerHTML = `<div id="phead"></div>
      <div class="tabs">${tabs.map(([k, l]) => `<a href="#/patients/${id}/${k}" class="${k === tab ? 'active' : ''}">${l}<span id="cnt-${k}"></span></a>`).join('')}</div>
      <div id="ptab"></div>`;
    let p = await api('GET', `/api/patients/${id}`);

    function renderHead() {
      const a = age(p.dob);
      $('#phead', main).innerHTML = `<div class="card"><div class="patient-head">
        <div class="avatar">${esc(initials(p))}</div>
        <div class="info"><h1>${esc(fullName(p))} <span class="code small">${esc(p.file_no)}</span></h1>
          <div class="meta"><span>${a !== null ? `${a} yrs` : 'Age not recorded'}${p.gender ? `, ${esc(p.gender)}` : ''}</span>
          ${p.phone ? `<a class="tel" href="tel:${esc(p.phone.replace(/[^\d+]/g, ''))}">☎ ${esc(p.phone)}</a>` : ''}<span>Last visit: ${fmtDate(p.last_visit)}</span>${payerTag(p)}${p.vip ? `<span class="vip-pill big">⭐ VIP${p.vip_note ? ` · ${esc(p.vip_note)}` : ''}</span>` : ''}${titleTag(p, true)}
          ${p.account && p.account.balance_cents > 0 ? `<span class="owe-chip">Balance due: ${fmtMoney(p.account.balance_cents)}</span>` : ''}</div></div>
        <div class="actions" style="display:flex;gap:8px;flex-wrap:wrap">
          ${can('appointments.write') ? `<button class="btn primary" id="p-checkin">Check in now</button><button class="btn" id="p-book">Book appointment</button>` : ''}
          ${canRemind() ? '<button class="btn" id="p-remind" title="Remind the team to contact this patient later, e.g. a recall">⏰ Reminder</button>' : ''}
          ${can('records.read') && p.record_count ? `<a class="btn" href="#/records/patient/${id}">🗂 Old records (${p.record_count})</a>` : ''}
        </div></div>
        ${redBanner(p)}${medAlert(p)}</div>`;
      const ci = $('#p-checkin', main), bk = $('#p-book', main);
      if (ci) ci.onclick = () => appointmentModal({ patient: p, checkIn: true, onSaved: refresh });
      if (bk) bk.onclick = () => appointmentModal({ patient: p, onSaved: refresh });
      const rmb = $('#p-remind', main); if (rmb) rmb.onclick = () => reminderModal({ patient: p });
      const cimg = $('#cnt-images', main); if (cimg) cimg.textContent = p.image_count ? ` (${p.image_count})` : '';
    }

    const el = $('#ptab', main);
    const tabImpl = { visits: tabTimeline, details: tabDetails, images: tabImages }[tab](el, id, () => p);
    async function refresh() {
      try { p = await api('GET', `/api/patients/${id}`); }
      catch (x) {
        main.innerHTML = `<div class="card"><h2>This patient record is no longer available</h2><p class="muted">${esc(x.message)}</p><a class="btn" href="#/patients">Back to patients</a></div>`;
        view.refresh = null; return;
      }
      renderHead(); await tabImpl.refresh();
    }
    renderHead();
    await tabImpl.refresh();
    view.live = ['patient', 'image', 'record', 'visit', 'note', 'payment', 'charge', 'payment-options', 'appointment', 'user'];
    view.filter = (ev) => ev.type === 'user' || ev.type === 'payment-options' || ev.patient_id === id;
    view.refresh = refresh;
  }

  // ---- Details tab: the doctor's general notes about the patient, then their details (only filled-in fields)
  function tabDetails(el, id, getP) {
    el.innerHTML = `${can('notes.read') ? '<div id="d-notes"></div>' : ''}<div id="d-info"></div>`;
    const notes = can('notes.read') ? tabNotes($('#d-notes', el), id) : null;
    const info = $('#d-info', el);
    const row = (label, v) => (v ? `<dt>${label}</dt><dd>${esc(v)}</dd>` : '');
    info.onclick = async (e) => {
      if (!e.target.closest('#p-del')) return;
      const p = getP();
      const typed = prompt(`This permanently deletes ${fullName(p)} with ALL visits, images and appointments.\n\nType the file number ${p.file_no} to confirm:`);
      if (typed === null) return;
      if (typed.trim().toUpperCase() !== p.file_no) { toast('File number did not match. Nothing was deleted.', 'error'); return; }
      try { await api('DELETE', `/api/patients/${id}`); toast('Patient deleted.'); location.hash = '#/patients'; }
      catch (x) { toast(x.message, 'error'); }
    };
    return {
      async refresh() {
        const p = getP();
        const rows = [row('Date of birth', p.dob ? `${fmtDate(p.dob)} (${age(p.dob)} yrs)` : ''), row('Sex', p.gender), row('Phone', p.phone),
          row('Other phone', p.alt_phone), row('Email', p.email), row('Address', p.address),
          row('Emergency contact', [p.emergency_name, p.emergency_phone].filter(Boolean).join(' · ')), row('ID / passport', p.national_id),
          row('Occupation', p.occupation), row('Medications', p.medications),
          row('Pays by', PAYER_LABEL[p.payer_type] || '⚠ Not set: edit the patient to choose'), row('Insurance', [p.insurance_provider, p.insurance_number].filter(Boolean).join(' · ')), row('Insurance limit', p.insurance_limit_cents ? fmtMoney(p.insurance_limit_cents) : ''), row('Referred by', p.referred_by),
          row('Front-desk notes', p.notes)].join('');
        info.innerHTML = `<div class="card"><div class="card-head"><h2>Patient details</h2>
            ${can('patients.write') ? `<a class="btn sm" href="#/patients/${id}/edit">Edit details</a>` : ''}</div>
          ${rows ? `<dl class="details">${rows}</dl>` : '<p class="muted" style="margin:0">Only the name has been recorded so far.</p>'}
          <div class="details-foot"><span class="small muted">Registered ${fmtDate(p.created_at)} by ${esc(p.created_by_name || '—')}</span>
            ${can('patients.delete') ? '<button class="btn sm danger" id="p-del">Delete patient</button>' : ''}</div></div>`;
        if (notes) await notes.refresh();
      },
    };
  }

  // ---- images tab: capture / upload / gallery
  // ---- images tab (clinical photos & X-rays)
  function tabImages(el, id, getP) {
    let images = []; let filter = 'All';
    el.innerHTML = `${can('images.write') ? `<div class="card"><div class="dropzone" id="dz">
        <b>Add photos, X-rays or scanned documents</b>
        <div class="small muted">Drag files here, take a photo with this device's camera, or choose files (JPG, PNG, PDF…).</div>
        <div class="btns"><button type="button" class="btn primary" id="take">📷 Take photo</button>
        <button type="button" class="btn" id="choose">Choose files…</button></div>
        <input type="file" id="f-take" accept="image/*" capture="environment" hidden>
        <input type="file" id="f-choose" accept="image/*,application/pdf" multiple hidden>
        <div class="upload-meta">
          ${fld('u-cat', 'Type', 'Intraoral photo', { options: IMAGE_CATEGORIES })}
          ${fld('u-tooth', 'Tooth / area', '', { placeholder: 'e.g. 36, upper left' })}
          ${fld('u-cap', 'Caption', '', { placeholder: 'e.g. Before root canal' })}</div>
        <div id="u-status"></div></div></div>` : ''}
      <div class="gallery-bar"><div class="filters" id="filters"></div><div class="btns" style="margin:0"><button class="btn sm hidden" id="pdf-shown">⬇ PDF</button><button class="btn sm hidden" id="print-shown">🖨 Print</button></div></div><div id="gallery"></div>`;

    if (can('images.write')) {
      wireDropzone(el, async (files) => {
        const headers = { 'X-Category': $('[name=u-cat]', el).value, 'X-Tooth': $('[name=u-tooth]', el).value.trim(), 'X-Caption': $('[name=u-cap]', el).value.trim() };
        const ok = await uploadMany(files, `/api/patients/${id}/images`, () => headers, $('#u-status', el));
        if (ok) $('#u-status', el).innerHTML = `<div class="small" style="margin-top:10px;color:var(--ok)">✓ ${ok} file${ok > 1 ? 's' : ''} added to ${esc(fullName(getP()))}'s record.</div>`;
        $('[name=u-cap]', el).value = '';
        await load();
      });
    }
    const viewer = {
      fileUrl: (img) => `/api/images/${img.id}/file`,
      title: (img) => `${esc(img.category || 'Image')}${img.tooth ? ` · tooth/area ${esc(img.tooth)}` : ''}`,
      who: () => `${esc(fullName(getP()))} (${esc(getP().file_no)})`, canEdit: can('images.write'), canDelete: can('images.delete'), noun: 'image',
      editModal: (img, saved) => openModal({
        title: 'Image details',
        body: `<div class="form-grid">${fld('category', 'Type', img.category, { options: IMAGE_CATEGORIES })}${fld('tooth', 'Tooth / area', img.tooth)}
          ${fld('caption', 'Caption', img.caption, { full: true })}</div>`,
        onSubmit: async (d) => saved(await api('PUT', `/api/images/${img.id}`, d)),
      }),
      remove: (img) => api('DELETE', `/api/images/${img.id}`),
    };
    function draw() {
      const cats = ['All', ...new Set(images.map((i) => i.category || 'Other'))];
      if (!cats.includes(filter)) filter = 'All';
      $('#filters', el).innerHTML = images.length ? cats.map((c) => `<button class="chip ${c === filter ? 'active' : ''}" data-cat="${esc(c)}">${esc(c)}</button>`).join('') : '';
      const shown = images.filter((i) => filter === 'All' || (i.category || 'Other') === filter);
      const pb = $('#print-shown', el);
      const printable = shown.filter((i) => i.mime !== 'application/pdf').length;
      pb.classList.toggle('hidden', !printable);
      pb.textContent = `🖨 Print ${filter === 'All' ? 'all' : `these`} (${printable})`;
      pb.onclick = () => printImages(shown, viewer);
      const pdb = $('#pdf-shown', el);
      pdb.classList.toggle('hidden', !printable);
      pdb.textContent = `⬇ PDF ${filter === 'All' ? 'all' : 'these'} (${printable})`;
      pdb.onclick = () => downloadPdf(shown, viewer);
      if (!shown.length) { $('#gallery', el).innerHTML = '<div class="card empty">No images yet.</div>'; return; }
      let html = ''; let lastDay = '';
      shown.forEach((img, idx) => {
        const day = today(new Date(img.created_at));
        if (day !== lastDay) { if (lastDay) html += '</div>'; html += `<div class="date-group">${fmtDate(day)}</div><div class="gallery">`; lastDay = day; }
        html += thumbHtml(img, idx, viewer.fileUrl(img), `${esc(img.category || 'Other')}${img.tooth ? ` · ${esc(img.tooth)}` : ''}`, esc(img.caption || ''));
      });
      $('#gallery', el).innerHTML = `${html}</div>`;
      $('#gallery', el).onclick = (e) => { const t = e.target.closest('.thumb'); if (t) openLightbox(shown, Number(t.dataset.idx), load, viewer); };
    }
    $('#filters', el).onclick = (e) => { const c = e.target.closest('[data-cat]'); if (c) { filter = c.dataset.cat; draw(); } };
    async function load() { images = await api('GET', `/api/patients/${id}/images`); draw(); }
    return { refresh: load };
  }

  // ---- shared upload / gallery helpers
  function wireDropzone(el, onFiles) {
    const dz = $('#dz', el);
    const pass = (files) => {
      const ok = [...files].filter((f) => {
        if (UPLOAD_TYPES.includes(f.type)) return true;
        toast(`${f.name}: this file type cannot be uploaded.`, 'error'); return false;
      });
      if (ok.length) onFiles(ok);
    };
    $('#take', el).onclick = () => $('#f-take', el).click();
    $('#choose', el).onclick = () => $('#f-choose', el).click();
    ['f-take', 'f-choose'].forEach((k) => { const inp = $(`#${k}`, el); inp.onchange = () => { pass(inp.files); inp.value = ''; }; });
    dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('over'));
    dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('over'); pass(e.dataTransfer.files); });
  }
  // Phone and tablet photos are huge (12-50 megapixels): they upload slowly and fill a tablet's memory, so the browser
  // reloads when the camera opens again. Photos are shrunk on the device to at most 2400 px (plenty for clinical
  // photos) and saved as JPG; this also turns iPhone HEIC photos into JPG. X-rays, scans and PDFs are kept as they are.
  const PHOTO_MAX = 2400;
  async function shrinkPhoto(file, category) {
    if (/x-?ray|opg|cbct|ceph|scan|document|form/i.test(category || '')) return file;
    if (file.type === 'application/pdf' || file.type === 'image/gif' || (file.type && !file.type.startsWith('image/'))) return file;
    const known = ['image/jpeg', 'image/png', 'image/webp'].includes(file.type);
    let src = null, url = null;
    try {
      if (window.createImageBitmap) src = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch { src = null; }
    try {
      if (!src) {
        url = URL.createObjectURL(file);
        src = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
      }
      const w = src.width || src.naturalWidth, h = src.height || src.naturalHeight;
      if (known && Math.max(w, h) <= PHOTO_MAX && file.size < 1.5 * 1024 * 1024) return file;   // already small
      const k = Math.min(1, PHOTO_MAX / Math.max(w, h));
      const c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(src, 0, 0, c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
      c.width = c.height = 0;   // give the memory back straight away
      if (!blob || (known && blob.size >= file.size)) return file;
      return new File([blob], `${(file.name || 'photo').replace(/\.[a-z0-9]{2,5}$/i, '')}.jpg`, { type: 'image/jpeg' });
    } catch { return file; }   // could not read it here: send it as it is and let the server decide
    finally { if (src && src.close) src.close(); if (url) URL.revokeObjectURL(url); }
  }
  // Uploads files one after another with a progress bar. headersFor(i, n) gives each file's details.
  async function uploadMany(files, url, headersFor, status) {
    let ok = 0;
    for (let i = 0; i < files.length; i++) {
      let f = files[i];
      const hdrs = headersFor(i, files.length);
      if (/\/images$/.test(url)) {
        status.innerHTML = `<div class="small" style="margin-top:10px">Preparing ${i + 1} of ${files.length}: ${esc(f.name)}…</div>`;
        f = await shrinkPhoto(f, hdrs['X-Category']);
      }
      status.innerHTML = `<div class="small" style="margin-top:10px">Uploading ${i + 1} of ${files.length}: ${esc(f.name)} (${fmtSize(f.size)})</div><div class="progress"><div></div></div>`;
      const bar = $('.progress > div', status);
      try { await uploadFile(url, f, hdrs, (r) => { bar.style.width = `${Math.round(r * 100)}%`; }); ok++; }
      catch (x) { toast(`${f.name}: ${x.message}`, 'error'); }
    }
    status.innerHTML = '';
    return ok;
  }
  const thumbHtml = (img, idx, url, title, sub, cls = '') => `<div class="thumb ${cls}" data-idx="${idx}"><div class="img">${img.mime === 'application/pdf'
    ? '<span class="pdf">PDF</span>' : `<img loading="lazy" src="${url}" alt="">`}</div><div class="cap"><b>${title}</b>${sub}</div></div>`;

  // Print images, one per page, each with the clinic, patient, type, caption and date. Uses a hidden frame,
  // so the browser's normal print dialog appears (choose a printer or "Save as PDF"). PDFs are printed from their own viewer.
  async function printImages(list, v) {
    const imgs = list.filter((i) => i.mime !== 'application/pdf');
    if (!imgs.length) { toast('PDF documents are printed from the PDF itself: click "Open PDF" and print it there.', 'error'); return; }
    const fr = document.createElement('iframe');
    fr.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(fr);
    const who = v.who ? v.who() : '';
    const printed = fmtDateTime(new Date().toISOString());
    const doc = fr.contentDocument;
    doc.open();
    doc.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(state.clinicName)}</title><style>
      @page { margin: 12mm; }
      body { font-family: "Segoe UI", Arial, sans-serif; color: #111; margin: 0; }
      .page { break-after: page; page-break-after: always; }
      .page:last-child { break-after: auto; page-break-after: auto; }
      header { display: flex; justify-content: space-between; gap: 12px; border-bottom: 1px solid #888; padding-bottom: 6px; margin-bottom: 10px; font-size: 12px; }
      .img { text-align: center; }
      img { width: 100%; max-height: 215mm; object-fit: contain; }
      footer { font-size: 12px; margin-top: 8px; border-top: 1px solid #ddd; padding-top: 6px; }
    </style></head><body>${imgs.map((img) => `<div class="page">
      <header><div><b>${esc(state.clinicName)}</b>${who ? ` · ${who}` : ''}</div><div>Printed ${printed}</div></header>
      <div class="img"><img src="${v.fileUrl(img)}" alt=""></div>
      <footer><b>${v.title(img)}</b>${img.caption ? ` · ${esc(img.caption)}` : ''}<br>Added ${fmtDateTime(img.created_at)}</footer></div>`).join('')}
      </body></html>`);
    doc.close();
    toast(imgs.length > 1 ? `Preparing ${imgs.length} images for printing…` : 'Preparing to print…');
    await Promise.all([...doc.images].map((i) => (i.complete ? null : new Promise((r) => { i.onload = r; i.onerror = r; }))));
    const w = fr.contentWindow;
    w.addEventListener('afterprint', () => setTimeout(() => fr.remove(), 500));
    setTimeout(() => fr.remove(), 10 * 60 * 1000);   // fallback clean-up
    w.focus(); w.print();
  }

  // ---- Images as a PDF file, made in the browser: one A4 page per image with the clinic, patient, type, caption and date.
  const plainText = (html) => { const d = document.createElement('div'); d.innerHTML = html || ''; return d.textContent; };
  function loadImg(url) {
    return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('This picture could not be opened (TIFF files cannot be shown by the browser).')); i.src = url; });
  }
  async function jpegOf(url, max = 2400) {
    const im = await loadImg(url);
    const k = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight));
    const c = document.createElement('canvas'); c.width = Math.round(im.naturalWidth * k); c.height = Math.round(im.naturalHeight * k);
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
    return { bytes: new Uint8Array(await blob.arrayBuffer()), w: c.width, h: c.height };
  }
  // A small PDF writer: Helvetica text (Latin-1) and JPEG pictures, nothing else is needed.
  function makePdf(pages) {
    const W = 595.28, H = 841.89, M = 36;
    const enc = (t) => { const b = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) { const c = t.charCodeAt(i); b[i] = c < 256 ? c : 63; } return b; };
    const pstr = (t) => `(${String(t).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...')
      .replace(/[^\x20-\xff]/g, '?').replace(/([\\()])/g, '\\$1')})`;
    const chunks = []; let len = 0; const offs = [];
    const push = (x) => { const b = typeof x === 'string' ? enc(x) : x; chunks.push(b); len += b.length; };
    const obj = (n, body) => { offs[n] = len; push(`${n} 0 obj\n`); body.forEach(push); push('\nendobj\n'); };
    push('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
    // 1 catalog, 2 pages, 3 Helvetica, 4 Helvetica-Bold, then 3 objects per page: page, content, image
    const kids = pages.map((_, i) => `${5 + i * 3} 0 R`).join(' ');
    obj(1, ['<< /Type /Catalog /Pages 2 0 R >>']);
    obj(2, [`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`]);
    obj(3, ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>']);
    obj(4, ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>']);
    pages.forEach((p, i) => {
      const n = 5 + i * 3;
      const boxW = W - 2 * M, boxTop = H - M - 44, boxBot = M + 46, boxH = boxTop - boxBot;
      const k = Math.min(boxW / p.img.w, boxH / p.img.h);
      const dw = p.img.w * k, dh = p.img.h * k, dx = M + (boxW - dw) / 2, dy = boxBot + (boxH - dh) / 2;
      const t = (font, size, x, y, s) => `BT /${font} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td ${pstr(s)} Tj ET\n`;
      const right = (s, size) => W - M - Math.min(String(s).length * size * 0.5, 240);
      let c = '';
      c += t('F2', 12, M, H - M - 12, p.head);
      c += t('F1', 9, right(p.headRight, 9), H - M - 12, p.headRight);
      if (p.sub) c += t('F1', 10, M, H - M - 28, p.sub);
      c += `0.55 G 0.6 w ${M} ${H - M - 36} m ${W - M} ${H - M - 36} l S\n`;
      c += `q ${dw.toFixed(2)} 0 0 ${dh.toFixed(2)} ${dx.toFixed(2)} ${dy.toFixed(2)} cm /Im${i} Do Q\n`;
      c += `0.85 G ${M} ${M + 36} m ${W - M} ${M + 36} l S\n`;
      c += t('F2', 10, M, M + 22, p.foot1);
      if (p.foot2) c += t('F1', 9, M, M + 8, p.foot2);
      obj(n, [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << /Im${i} ${n + 2} 0 R >> >> /Contents ${n + 1} 0 R >>`]);
      const cb = enc(c);
      obj(n + 1, [`<< /Length ${cb.length} >>\nstream\n`, cb, '\nendstream']);
      obj(n + 2, [`<< /Type /XObject /Subtype /Image /Width ${p.img.w} /Height ${p.img.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.img.bytes.length} >>\nstream\n`, p.img.bytes, '\nendstream']);
    });
    const count = 5 + pages.length * 3;
    const xref = len;
    push(`xref\n0 ${count}\n0000000000 65535 f \n`);
    for (let n = 1; n < count; n++) push(`${String(offs[n]).padStart(10, '0')} 00000 n \n`);
    push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(chunks, { type: 'application/pdf' });
  }
  async function downloadPdf(list, v) {
    const imgs = list.filter((i) => i.mime !== 'application/pdf');
    if (!imgs.length) { toast('This is already a PDF document: use Download.', 'error'); return; }
    toast(imgs.length > 1 ? `Making a PDF of ${imgs.length} images…` : 'Making the PDF…');
    try {
      const who = plainText(v.who ? v.who() : '');
      const printed = `Made ${fmtDateTime(new Date().toISOString())}`;
      const pages = [];
      for (const img of imgs) {
        pages.push({ img: await jpegOf(v.fileUrl(img)), head: state.clinicName || 'DentoSense', headRight: printed, sub: who,
          foot1: `${plainText(v.title(img))}${img.caption ? ` · ${img.caption}` : ''}`, foot2: `Added ${fmtDateTime(img.created_at)}` });
      }
      const blob = makePdf(pages);
      const safe = (x) => String(x || '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-');
      const name = `${safe(who.replace(/\(.*\)/, '')) || 'patient'}-${imgs.length > 1 ? `${imgs.length}-images` : safe(imgs[0].category || 'image')}-${today(new Date())}.pdf`;
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      toast(`Downloaded ${name}`);
    } catch (x) { toast(x.message, 'error'); }
  }

  // ---- Image editor: draw, arrow, box, text, crop, rotate, flip, brightness / contrast / negative.
  // Saves as a new copy (the original stays) or replaces the original.
  async function openImageEditor(img, url, onSaved) {
    let im; try { im = await loadImg(url); } catch (x) { toast(x.message, 'error'); return; }
    const ed = document.createElement('div');
    ed.className = 'img-editor';
    const COLORS = ['#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#ffffff', '#111111'];
    ed.innerHTML = `<div class="ie-top">
        <div class="ie-group" id="ie-tools">
          <button class="btn sm active" data-tool="pen" title="Draw freehand">✏ Draw</button>
          <button class="btn sm" data-tool="arrow" title="Arrow">➚ Arrow</button>
          <button class="btn sm" data-tool="box" title="Box">▭ Box</button>
          <button class="btn sm" data-tool="circle" title="Circle">◯ Circle</button>
          <button class="btn sm" data-tool="text" title="Click on the picture to write">T Text</button>
          <button class="btn sm" data-tool="crop" title="Drag a box, then press Apply crop">⛶ Crop</button></div>
        <div class="ie-group">${COLORS.map((c, i) => `<button class="ie-col${i ? '' : ' active'}" data-col="${c}" style="background:${c}" title="Colour"></button>`).join('')}
          <select id="ie-size" title="Line thickness"><option value="2">Thin</option><option value="4" selected>Medium</option><option value="8">Thick</option></select></div>
        <div class="ie-group">
          <button class="btn sm" id="ie-rl" title="Rotate left">⟲</button><button class="btn sm" id="ie-rr" title="Rotate right">⟳</button>
          <button class="btn sm" id="ie-fh" title="Flip left-right">⇋</button><button class="btn sm" id="ie-fv" title="Flip up-down">⇵</button></div>
        <div class="ie-group">
          <label title="Brightness">☀ <input type="range" id="ie-b" min="40" max="200" value="100"></label>
          <label title="Contrast">◐ <input type="range" id="ie-c" min="40" max="250" value="100"></label>
          <button class="btn sm" id="ie-inv" title="Negative (useful for X-rays)">Negative</button></div>
        <div class="ie-group">
          <button class="btn sm" id="ie-undo" title="Undo (Ctrl+Z)">↶ Undo</button><button class="btn sm" id="ie-reset">Start over</button></div>
      </div>
      <div class="ie-stage"><canvas></canvas><button class="btn primary hidden" id="ie-crop">✓ Apply crop</button></div>
      <div class="ie-foot"><span class="small" id="ie-hint">Draw on the picture with the mouse or your finger.</span>
        <span style="flex:1"></span><button class="btn" id="ie-cancel">Cancel</button><button class="btn primary" id="ie-save">💾 Save…</button></div>`;
    document.body.appendChild(ed);
    const cv = $('canvas', ed), ctx = cv.getContext('2d');
    const hasFilter = 'filter' in ctx;
    if (!hasFilter) $$('#ie-b, #ie-c, #ie-inv', ed).forEach((x) => { x.disabled = true; x.title = 'Not available in this browser'; });
    let base = document.createElement('canvas');
    base.width = im.naturalWidth; base.height = im.naturalHeight; base.getContext('2d').drawImage(im, 0, 0);
    let anns = [], adj = { b: 100, c: 100, inv: 0 }, tool = 'pen', color = COLORS[0], size = 4, cur = null, crop = null, dirty = false;
    const hist = [];
    const clone = (c) => { const n = document.createElement('canvas'); n.width = c.width; n.height = c.height; n.getContext('2d').drawImage(c, 0, 0); return n; };
    const snap = () => { hist.push({ base, anns: anns.slice(), adj: { ...adj } }); if (hist.length > 30) hist.shift(); dirty = true; };
    const unit = () => Math.max(base.width, base.height) / 900;
    const filt = () => `brightness(${adj.b}%) contrast(${adj.c}%)${adj.inv ? ' invert(1)' : ''}`;
    function drawAnn(x, a) {
      x.save(); x.strokeStyle = x.fillStyle = a.color; x.lineWidth = a.size * a.u; x.lineCap = x.lineJoin = 'round';
      if (a.type === 'pen') { x.beginPath(); a.pts.forEach(([px, py], i) => (i ? x.lineTo(px, py) : x.moveTo(px, py))); x.stroke(); }
      if (a.type === 'box') x.strokeRect(Math.min(a.x1, a.x2), Math.min(a.y1, a.y2), Math.abs(a.x2 - a.x1), Math.abs(a.y2 - a.y1));
      if (a.type === 'circle') { x.beginPath(); x.ellipse((a.x1 + a.x2) / 2, (a.y1 + a.y2) / 2, Math.abs(a.x2 - a.x1) / 2, Math.abs(a.y2 - a.y1) / 2, 0, 0, Math.PI * 2); x.stroke(); }
      if (a.type === 'arrow') {
        const ang = Math.atan2(a.y2 - a.y1, a.x2 - a.x1), hd = Math.max(12, a.size * 4) * a.u;
        x.beginPath(); x.moveTo(a.x1, a.y1); x.lineTo(a.x2, a.y2); x.stroke();
        x.beginPath(); x.moveTo(a.x2, a.y2);
        x.lineTo(a.x2 - hd * Math.cos(ang - 0.45), a.y2 - hd * Math.sin(ang - 0.45)); x.lineTo(a.x2 - hd * Math.cos(ang + 0.45), a.y2 - hd * Math.sin(ang + 0.45));
        x.closePath(); x.fill();
      }
      if (a.type === 'text') {
        x.font = `bold ${Math.round((10 + a.size * 3) * a.u)}px "Segoe UI", Arial, sans-serif`; x.textBaseline = 'top';
        x.lineWidth = Math.max(2, a.size * a.u * 0.8); x.strokeStyle = a.color === '#111111' ? '#fff' : '#000';
        x.strokeText(a.text, a.x, a.y); x.fillText(a.text, a.x, a.y);
      }
      x.restore();
    }
    // the picture with brightness etc. and the drawings, at full size
    function compose(withDraft = true) {
      const out = document.createElement('canvas'); out.width = base.width; out.height = base.height;
      const x = out.getContext('2d');
      if (hasFilter) x.filter = filt();
      x.drawImage(base, 0, 0); x.filter = 'none';
      anns.forEach((a) => drawAnn(x, a));
      if (withDraft && cur && cur.type !== 'crop') drawAnn(x, cur);
      return out;
    }
    function render() {
      cv.width = base.width; cv.height = base.height;
      ctx.drawImage(compose(), 0, 0);
      if (crop) {
        const x1 = Math.min(crop.x1, crop.x2), y1 = Math.min(crop.y1, crop.y2), w = Math.abs(crop.x2 - crop.x1), h = Math.abs(crop.y2 - crop.y1);
        ctx.save(); ctx.fillStyle = 'rgba(0,0,0,.55)';
        ctx.fillRect(0, 0, cv.width, y1); ctx.fillRect(0, y1 + h, cv.width, cv.height - y1 - h);
        ctx.fillRect(0, y1, x1, h); ctx.fillRect(x1 + w, y1, cv.width - x1 - w, h);
        ctx.strokeStyle = '#fff'; ctx.setLineDash([8 * unit(), 6 * unit()]); ctx.lineWidth = 2 * unit(); ctx.strokeRect(x1, y1, w, h); ctx.restore();
      }
      $('#ie-crop', ed).classList.toggle('hidden', !(crop && Math.abs(crop.x2 - crop.x1) > 8 && Math.abs(crop.y2 - crop.y1) > 8));
      $('#ie-undo', ed).disabled = !hist.length;
    }
    // rotate / flip / crop: everything so far is baked into the picture
    function reshape(w, h, paint) {
      snap();
      const flat = compose(false); const n = document.createElement('canvas'); n.width = w; n.height = h;
      paint(n.getContext('2d'), flat);
      base = n; anns = []; adj = { b: 100, c: 100, inv: 0 }; crop = null; syncAdj(); render();
    }
    const syncAdj = () => { $('#ie-b', ed).value = adj.b; $('#ie-c', ed).value = adj.c; $('#ie-inv', ed).classList.toggle('active', !!adj.inv); };
    const pos = (e) => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) * cv.width / r.width, (e.clientY - r.top) * cv.height / r.height]; };
    const HINT = { pen: 'Draw on the picture with the mouse or your finger.', arrow: 'Drag from where the arrow starts to where it points.', box: 'Drag to draw a box.',
      circle: 'Drag to draw a circle.', text: 'Click where the text should go.', crop: 'Drag a box around the part to keep, then press "Apply crop".' };
    $('#ie-tools', ed).onclick = (e) => {
      const b = e.target.closest('[data-tool]'); if (!b) return;
      tool = b.dataset.tool; $$('[data-tool]', ed).forEach((x) => x.classList.toggle('active', x === b));
      $('#ie-hint', ed).textContent = HINT[tool]; if (tool !== 'crop') { crop = null; render(); }
    };
    ed.addEventListener('click', (e) => {
      const c = e.target.closest('[data-col]'); if (!c) return;
      color = c.dataset.col; $$('[data-col]', ed).forEach((x) => x.classList.toggle('active', x === c));
    });
    $('#ie-size', ed).onchange = (e) => { size = Number(e.target.value); };
    cv.addEventListener('pointerdown', (e) => {
      e.preventDefault(); const [x, y] = pos(e);
      if (tool === 'text') {
        const t = prompt('Text to write on the picture:'); if (!t || !t.trim()) return;
        snap(); anns.push({ type: 'text', x, y, text: t.trim().slice(0, 120), color, size, u: unit() }); render(); return;
      }
      cv.setPointerCapture(e.pointerId);
      if (tool === 'crop') { crop = { x1: x, y1: y, x2: x, y2: y }; cur = { type: 'crop' }; }
      else if (tool === 'pen') cur = { type: 'pen', pts: [[x, y]], color, size, u: unit() };
      else cur = { type: tool, x1: x, y1: y, x2: x, y2: y, color, size, u: unit() };
      render();
    });
    cv.addEventListener('pointermove', (e) => {
      if (!cur) return; const [x, y] = pos(e);
      if (cur.type === 'crop') { crop.x2 = Math.max(0, Math.min(cv.width, x)); crop.y2 = Math.max(0, Math.min(cv.height, y)); }
      else if (cur.type === 'pen') cur.pts.push([x, y]); else { cur.x2 = x; cur.y2 = y; }
      render();
    });
    const up = () => {
      if (!cur) return;
      const ok = cur.type === 'pen' ? cur.pts.length > 1 : Math.hypot(cur.x2 - cur.x1, cur.y2 - cur.y1) > 4;
      if (cur.type !== 'crop' && ok) { snap(); anns.push(cur); }
      cur = null; render();
    };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    $('#ie-crop', ed).onclick = () => {
      const x1 = Math.round(Math.min(crop.x1, crop.x2)), y1 = Math.round(Math.min(crop.y1, crop.y2));
      const w = Math.round(Math.abs(crop.x2 - crop.x1)), h = Math.round(Math.abs(crop.y2 - crop.y1));
      reshape(w, h, (x, flat) => x.drawImage(flat, x1, y1, w, h, 0, 0, w, h));
    };
    const rot = (dir) => reshape(base.height, base.width, (x, flat) => { x.translate(flat.height / 2, flat.width / 2); x.rotate(dir * Math.PI / 2); x.drawImage(flat, -flat.width / 2, -flat.height / 2); });
    $('#ie-rl', ed).onclick = () => rot(-1);
    $('#ie-rr', ed).onclick = () => rot(1);
    $('#ie-fh', ed).onclick = () => reshape(base.width, base.height, (x, flat) => { x.translate(flat.width, 0); x.scale(-1, 1); x.drawImage(flat, 0, 0); });
    $('#ie-fv', ed).onclick = () => reshape(base.width, base.height, (x, flat) => { x.translate(0, flat.height); x.scale(1, -1); x.drawImage(flat, 0, 0); });
    let adjSnapped = false;
    const onAdj = (k) => (e) => { if (!adjSnapped) { snap(); adjSnapped = true; } adj[k] = Number(e.target.value); render(); };
    $('#ie-b', ed).oninput = onAdj('b'); $('#ie-c', ed).oninput = onAdj('c');
    $('#ie-b', ed).onchange = $('#ie-c', ed).onchange = () => { adjSnapped = false; };
    $('#ie-inv', ed).onclick = () => { snap(); adj.inv = adj.inv ? 0 : 1; syncAdj(); render(); };
    const undo = () => { const h = hist.pop(); if (!h) return; ({ base, anns, adj } = { base: h.base, anns: h.anns, adj: { ...h.adj } }); crop = null; syncAdj(); render(); };
    $('#ie-undo', ed).onclick = undo;
    $('#ie-reset', ed).onclick = () => {
      if (!dirty || !confirm('Throw away all changes and start again from the original picture?')) return;
      const b = document.createElement('canvas'); b.width = im.naturalWidth; b.height = im.naturalHeight; b.getContext('2d').drawImage(im, 0, 0);
      snap(); base = b; anns = []; adj = { b: 100, c: 100, inv: 0 }; crop = null; syncAdj(); render();
    };
    const keys = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
      if (e.key === 'Escape') { e.stopImmediatePropagation(); close(); }
    };
    document.addEventListener('keydown', keys, true);
    function close(force) {
      if (!force && dirty && !confirm('Close the editor without saving your changes?')) return;
      document.removeEventListener('keydown', keys, true); ed.remove();
    }
    $('#ie-cancel', ed).onclick = () => close();
    $('#ie-save', ed).onclick = async () => {
      if (!dirty) { toast('Nothing has been changed yet.'); return; }
      const how = await chooseModal({ title: 'Save the edited picture', message: 'Keep the original picture and add the edited one next to it, or replace the original?',
        choices: [{ label: 'Save as a new copy (keep original)', value: 'copy', cls: 'primary' }, { label: 'Replace the original', value: 'replace' }] });
      if (!how) return;
      if (how === 'replace' && !confirm('The original picture will be replaced and cannot be brought back. Continue?')) return;
      const btn = $('#ie-save', ed); btn.disabled = true; btn.textContent = 'Saving…';
      try {
        const png = /png|gif|bmp/.test(img.mime);
        const out = compose(false);
        if (!png) { const w = document.createElement('canvas'); w.width = out.width; w.height = out.height; const x = w.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, w.width, w.height); x.drawImage(out, 0, 0); out.getContext('2d').drawImage(w, 0, 0); }
        const blob = await new Promise((r) => out.toBlob(r, png ? 'image/png' : 'image/jpeg', 0.92));
        const file = new File([blob], png ? 'edited.png' : 'edited.jpg', { type: blob.type });
        const saved = await uploadFile(`/api/images/${img.id}/edited`, file, { 'X-Mode': how }, () => { });
        toast(how === 'replace' ? 'Picture replaced with the edited one.' : 'Edited picture saved as a new copy.');
        close(true); onSaved(saved, how);
      } catch (x) { toast(x.message, 'error'); btn.disabled = false; btn.textContent = '💾 Save…'; }
    };
    render();
  }

  // Printable visit report for the patient / a referral: clinical details only, nothing about billing.
  // who may print the visit report: staff who read the notes, and the front desk (print only)
  const canReport = () => can('visits.read') || can('visits.report');
  async function printVisitReport({ patient: p, visit: v, appointment: a, images = [] }) {
    const photos = images.filter((i) => i.mime !== 'application/pdf');
    let withPhotos = false;
    if (photos.length) {
      const pick = await chooseModal({ title: 'Print visit report', message: `This visit has ${photos.length} photo${photos.length > 1 ? 's' : ''} / X-ray${photos.length > 1 ? 's' : ''}. Add them to the report?`,
        choices: [{ label: 'Report only', value: 'no', cls: 'primary' }, { label: `Report with photos (${photos.length})`, value: 'yes' }] });
      if (!pick) return;
      withPhotos = pick === 'yes';
    }
    const ag = age(p.dob);
    const date = a ? a.start_at.slice(0, 10) : v.visit_date;
    const rows = [['Chief complaint', v.complaint || (a && a.reason)], ['Examination', v.examination], ['Investigations', v.investigations], ['Diagnosis', v.diagnosis], ['Treatment plan', v.treatment_plan],
      ['Treatment done', v.treatment], ['Medication', v.medicine], ['Next appointment', v.notes], ['Patient notes', v.patient_notes]].filter(([, x]) => x && String(x).trim());
    const br = (x) => esc(x).replace(/\n/g, '<br>');
    const fr = document.createElement('iframe');
    fr.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
    document.body.appendChild(fr);
    const doc = fr.contentDocument;
    doc.open();
    doc.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Visit report · ${esc(fullName(p))} · ${fmtDate(date)}</title><style>
      @page { margin: 14mm; }
      body { font-family: "Segoe UI", Arial, sans-serif; color: #111; margin: 0; font-size: 13px; line-height: 1.45; }
      .top { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #0d7c72; padding-bottom: 8px; margin-bottom: 14px; }
      .clinic { font-size: 20px; font-weight: 700; color: #0d7c72; }
      .doc-t { font-size: 15px; font-weight: 600; text-align: right; }
      .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 24px; margin-bottom: 14px; }
      .meta div span { color: #555; display: inline-block; min-width: 92px; }
      .alert { border: 1px solid #c62828; background: #fdecec; color: #8e1b1b; padding: 8px 10px; border-radius: 6px; margin-bottom: 14px; }
      h3 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: #0d7c72; margin: 14px 0 4px; border-bottom: 1px solid #ddd; padding-bottom: 2px; }
      p { margin: 0; }
      .empty { color: #666; font-style: italic; }
      .photos { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 6px; }
      .photos figure { margin: 0; break-inside: avoid; page-break-inside: avoid; }
      .photos img { width: 100%; max-height: 95mm; object-fit: contain; border: 1px solid #ddd; }
      .photos figcaption { font-size: 11px; color: #444; }
      .sign { margin-top: 36px; display: flex; justify-content: space-between; gap: 24px; break-inside: avoid; }
      .sign div { flex: 1; border-top: 1px solid #333; padding-top: 4px; font-size: 12px; }
      footer { margin-top: 18px; font-size: 11px; color: #666; border-top: 1px solid #ddd; padding-top: 6px; }
    </style></head><body>
      <div class="top"><div class="clinic">${esc(state.clinicName)}</div><div class="doc-t">Visit report<br><span style="font-weight:400;font-size:12px">${fmtDate(date)}</span></div></div>
      <div class="meta">
        <div><span>Patient</span> <b>${esc(fullName(p))}</b></div><div><span>File no.</span> ${esc(p.file_no || '—')}</div>
        <div><span>Age / sex</span> ${ag !== null ? `${ag} yrs` : '—'}${p.gender ? ` · ${esc(p.gender)}` : ''}${p.dob ? ` (born ${fmtDate(p.dob)})` : ''}</div><div><span>Phone</span> ${esc(p.phone || '—')}</div>
        <div><span>Visit date</span> ${fmtDate(date)}</div><div><span>Dentist</span> ${esc(v.dentist_name || (a && a.dentist_name) || '—')}</div>
      </div>
      ${p.allergies || p.medical_history ? `<div class="alert">${p.allergies ? `<b>⚠ Allergies:</b> ${esc(p.allergies)}` : ''}${p.allergies && p.medical_history ? '<br>' : ''}${p.medical_history ? `<b>⚠ Medical conditions:</b> ${esc(p.medical_history)}` : ''}</div>` : ''}
      ${rows.length ? rows.map(([l, x]) => `<h3>${l}</h3><p>${br(x)}</p>`).join('') : '<p class="empty">No clinical notes were recorded for this visit.</p>'}
      ${withPhotos ? `<h3>Photos &amp; X-rays</h3><div class="photos">${photos.map((i) => `<figure><img src="/api/images/${i.id}/file" alt=""><figcaption>${esc(i.category || 'Image')}${i.tooth ? ` · ${esc(i.tooth)}` : ''}${i.caption ? ` · ${esc(i.caption)}` : ''}</figcaption></figure>`).join('')}</div>` : ''}
      <div class="sign"><div>${esc(v.dentist_name || (a && a.dentist_name) || 'Dentist')}<br>Signature</div><div>Date</div><div>Clinic stamp</div></div>
      <footer>Printed ${fmtDateTime(new Date().toISOString())} · ${esc(state.clinicName)} · Confidential patient information</footer>
    </body></html>`);
    doc.close();
    toast('Preparing the visit report…');
    await Promise.all([...doc.images].map((i) => (i.complete ? null : new Promise((r) => { i.onload = r; i.onerror = r; }))));
    const w = fr.contentWindow;
    w.addEventListener('afterprint', () => setTimeout(() => fr.remove(), 500));
    setTimeout(() => fr.remove(), 10 * 60 * 1000);
    w.focus(); w.print();
  }

  let lbKeys = null;
  function closeLightbox() {
    const lb = $('.lightbox'); if (lb) lb.remove();
    if (lbKeys) { document.removeEventListener('keydown', lbKeys); lbKeys = null; }
  }
  // v = { fileUrl(img), title(img) (HTML), canEdit, canDelete, editModal(img, saved), remove(img), noun }
  function openLightbox(list, idx, onChange, v) {
    closeLightbox();
    const lb = document.createElement('div');
    lb.className = 'lightbox';
    document.body.appendChild(lb);
    function show() {
      const img = list[idx]; let url = v.fileUrl(img);
      lb.innerHTML = `<div class="lb-top"><div><b>${v.title(img)}</b>
          <span class="small" style="opacity:.7"> &nbsp;${idx + 1} / ${list.length}</span></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${img.mime === 'application/pdf' ? `<a class="btn sm" href="${url}" target="_blank" rel="noopener">Open PDF</a>` : ''}
          ${img.mime === 'application/pdf' ? '' : '<button class="btn sm" id="lb-print" title="Print this image">🖨 Print</button>'}
          ${list.length > 1 ? `<button class="btn sm" id="lb-print-all" title="Print every image in this set, one per page">🖨 Print all ${list.length}</button>` : ''}
          ${img.mime === 'application/pdf' ? '' : '<button class="btn sm" id="lb-pdf" title="Download this image as a PDF file">⬇ PDF</button>'}
          ${list.length > 1 ? `<button class="btn sm" id="lb-pdf-all" title="Download every image in this set as one PDF file">⬇ PDF all ${list.length}</button>` : ''}
          <a class="btn sm" href="${url}?download=1">Download</a>
          ${v.noun === 'image' && can('images.write') && img.mime !== 'application/pdf' ? '<button class="btn sm" id="lb-draw" title="Draw on, crop, rotate or brighten this picture">🖌 Edit image</button>' : ''}
          ${v.canEdit ? '<button class="btn sm" id="lb-edit">Edit details</button>' : ''}
          ${v.canDelete ? '<button class="btn sm" id="lb-del">Delete</button>' : ''}
          <button class="btn sm" id="lb-close">Close ✕</button></div></div>
        <div class="lb-stage">${img.mime === 'application/pdf' ? `<a class="btn" href="${url}" target="_blank" rel="noopener">Open PDF document</a>`
          : `<img src="${url}${img.size ? `?s=${img.size}` : ''}" alt="" title="Click to zoom">`}
          ${list.length > 1 ? '<button class="nav-btn prev" aria-label="Previous">‹</button><button class="nav-btn next" aria-label="Next">›</button>' : ''}</div>
        <div class="lb-info">${esc(img.caption || '')}<br><span style="opacity:.7">uploaded ${fmtDateTime(img.created_at)} · by ${esc(img.uploaded_by_name || '—')} · ${fmtSize(img.size)}${img.original_name ? ` · ${esc(img.original_name)}` : ''}</span></div>`;
      $('#lb-close', lb).onclick = closeLightbox;
      const pr = $('#lb-print', lb), pa = $('#lb-print-all', lb);
      if (pr) pr.onclick = () => printImages([img], v);
      if (pa) pa.onclick = () => printImages(list, v);
      const pd = $('#lb-pdf', lb), pdA = $('#lb-pdf-all', lb), dr = $('#lb-draw', lb);
      if (pd) pd.onclick = () => downloadPdf([img], v);
      if (pdA) pdA.onclick = () => downloadPdf(list, v);
      if (dr) dr.onclick = () => openImageEditor(img, url, (saved, how) => {
        if (how === 'replace') { list[idx] = saved; show(); } else { closeLightbox(); }
        onChange();
      });
      const im = $('.lb-stage img', lb);
      if (im) im.onclick = () => { im.style.transform = im.style.transform ? '' : 'scale(2)'; };
      const pv = $('.prev', lb), nx = $('.next', lb);
      if (pv) pv.onclick = () => step(-1);
      if (nx) nx.onclick = () => step(1);
      const ed = $('#lb-edit', lb);
      if (ed) ed.onclick = () => v.editModal(img, (u) => { list[idx] = u; show(); onChange(); });
      const del = $('#lb-del', lb);
      if (del) del.onclick = async () => {
        if (!confirm(`Delete this ${v.noun} permanently?`)) return;
        try { await v.remove(img); toast('Deleted.'); closeLightbox(); onChange(); }
        catch (x) { toast(x.message, 'error'); }
      };
    }
    function step(d) { idx = (idx + d + list.length) % list.length; show(); }
    lbKeys = (e) => {
      if ($('#modal-root').innerHTML || $('.img-editor')) return;
      if (e.key === 'Escape') closeLightbox();
      if (e.key === 'ArrowLeft') step(-1);
      if (e.key === 'ArrowRight') step(1);
    };
    document.addEventListener('keydown', lbKeys);
    show();
  }

  // ---- visits tab
  // ---- Visit history: one entry per visit with its doctor's notes, payments and photos together
  // ---- Visits tab: one list of everything that happened to this patient, newest first.
  // Each visit shows its notes, payment and photos together; upcoming appointments sit on top.
  function tabTimeline(el, id, getP) {
    el.innerHTML = '<div id="tl"></div>';
    let data = null; const imgs = {}; const pays = {}; const chgs = {};
    const viewer = {
      fileUrl: (img) => `/api/images/${img.id}/file`,
      title: (img) => `${esc(img.category || 'Image')}${img.tooth ? ` · tooth/area ${esc(img.tooth)}` : ''}`,
      who: () => `${esc(fullName(getP()))} (${esc(getP().file_no)})`, canEdit: false, canDelete: false, noun: 'image', remove: () => { },
    };
    const payLine = (y) => { pays[y.id] = y; return `<span>💳 <b>${fmtMoney(y.amount_cents)}</b> · ${esc(y.method_name)}${y.description ? ` · ${esc(y.description)}` : ''}${y.reference ? ` <span class="small muted">· ${esc(y.reference)}</span>` : ''}
      ${can('payments.edit') ? ` <button class="link-btn" data-yedit="${y.id}">correct</button>` : ''}</span>`; };
    const chargeLine = (c) => { chgs[c.id] = c; return `<span class="chg${c.billed_to === 'insurance' ? ' ins' : ''}">🦷 Cost ${costText(c)}
      ${canCost(getP()) ? ` <button class="link-btn" data-cedit="${c.id}">edit</button>` : ''}</span>`; };
    function entryHtml(en) {
      if (en.charge) return `<div class="visit"><div class="visit-head"><div><b>${fmtDate(en.charge.charged_on)}</b> · Treatment cost</div></div>
        <div class="visit-pay">${chargeLine(en.charge)}</div></div>`;
      if (en.payment) return `<div class="visit"><div class="visit-head"><div><b>${fmtDate(en.payment.paid_on)}</b> · Payment</div></div>
        <div class="visit-pay">${payLine(en.payment)}</div></div>`;
      const a = en.appointment, v = en.visit;
      if (v) imgs[v.id] = v.images;
      const notes = v ? [['Complaint', v.complaint], ['Examination', v.examination], ['Investigations', v.investigations], ['Diagnosis', v.diagnosis], ['Treatment plan', v.treatment_plan], ['Treatment', v.treatment], ['Medication', v.medicine], ['Billing', v.billing], ['Next appointment', v.notes], ['Patient notes', v.patient_notes]].filter((r) => r[1]) : [];
      const status = a && a.status !== 'done' ? ` <span class="badge ${a.status}">${STATUS_LABEL[a.status]}</span>` : '';
      return `<div class="visit"><div class="visit-head">
        <div><b>${fmtDate(v ? (a ? a.start_at.slice(0, 10) : v.visit_date) : a.start_at.slice(0, 10))}</b>${(v && v.dentist_name) || (a && a.dentist_name) ? ` · ${esc((v && v.dentist_name) || a.dentist_name)}` : ''}
          ${status}
          ${a && a.reason && !(v && v.complaint) ? `<div class="small muted">${esc(a.reason)}</div>` : ''}</div>
        <div class="nowrap">${a && mayOpen(a) ? `<a class="btn sm" href="#/visit/${a.id}">Open</a>` : ''}
          ${v && canReport() ? ` <button class="btn sm" data-vprint="${v.id}" title="Printable visit report (no billing)">🖨 Print</button>` : ''}
          ${v && !a && can('visits.write') ? ` <button class="btn sm" data-edit="${v.id}">Edit</button>` : ''}
          ${v && can('visits.delete') ? ` <button class="btn sm danger" data-del="${v.id}" title="Delete this visit's notes">✕</button>` : ''}</div></div>
        ${notes.length ? `<dl class="details">${notes.map(([l, x]) => `<dt>${l}</dt><dd>${esc(x)}</dd>`).join('')}</dl>` : ''}
        ${v && (v.charges.length || v.payments.length || v.bill_status) ? `<div class="visit-pay">${v.bill_status ? billMark(v.bill_status, v.bill_note) : ''}${v.charges.map(chargeLine).join('')}${v.payments.map(payLine).join('')}</div>` : ''}
        ${v && v.images.length ? `<div class="visit-photos" data-vid="${v.id}">${v.images.map((img, i) => `<div class="mini-thumb" data-idx="${i}">${img.mime === 'application/pdf' ? 'PDF' : `<img loading="lazy" src="/api/images/${img.id}/file" alt="">`}</div>`).join('')}</div>` : ''}
      </div>`;
    }
    async function load() {
      if (can('payments.read')) await getPaySettings().catch(() => null);
      data = await api('GET', `/api/patients/${id}/timeline`);
      const up = data.upcoming;
      $('#tl', el).innerHTML = `
        ${up.length ? `<div class="card upcoming"><h2>Coming up</h2>${up.map((a) => `<div class="up-row">
          <span><b>${fmtAppt(a.start_at)}</b>${a.reason ? ` · ${esc(a.reason)}` : ''}${a.dentist_name ? ` <span class="small muted">· ${esc(a.dentist_name)}</span>` : ''}</span>
          ${can('appointments.write') && mayOpen(a) ? `<button class="btn sm" data-aedit="${a.id}">Change</button>` : ''}</div>`).join('')}</div>` : ''}
        <div class="card"><div class="card-head"><h2>Visits</h2><div class="actions">
          ${can('visits.write') ? '<button class="btn sm" id="v-add" title="A visit that did not go through the queue, e.g. an old one">+ Past visit</button>' : ''}
          ${canCost(getP()) ? '<button class="btn sm" id="c-add" title="A treatment cost not linked to a visit, e.g. a treatment plan paid in parts">+ Cost</button>' : ''}
          ${can('payments.write') ? '<button class="btn sm" id="y-add" title="A payment not linked to a visit, e.g. part of the balance paid later">+ Payment</button>' : ''}</div></div>
        ${acctHtml(data.account, getP())}
        ${data.entries.map(entryHtml).join('') || `<div class="empty">No visits yet.${can('appointments.write') ? ' Use <b>Check in now</b> above when the patient arrives.' : ''}</div>`}</div>`;
    }
    el.onclick = async (e) => {
      const th = e.target.closest('.mini-thumb');
      if (th) return openLightbox(imgs[th.parentElement.dataset.vid], Number(th.dataset.idx), load, viewer);
      if (e.target.closest('#v-add')) return visitModal(id, null, load);
      if (e.target.closest('#y-add')) return paymentModal({ patient: getP(), balance: data.account && data.account.balance_cents, onSaved: load });
      if (e.target.closest('#c-add')) return chargeModal({ patient: getP(), onSaved: load });
      const ce = e.target.closest('[data-cedit]');
      if (ce) return chargeModal({ charge: chgs[ce.dataset.cedit], onSaved: load });
      const ye = e.target.closest('[data-yedit]');
      if (ye) return paymentModal({ payment: pays[ye.dataset.yedit], onSaved: load });
      const ae = e.target.closest('[data-aedit]');
      if (ae) return appointmentModal({ appt: data.upcoming.find((a) => a.id === Number(ae.dataset.aedit)), onSaved: load });
      const vp = e.target.closest('[data-vprint]');
      if (vp) {
        const en = data.entries.find((x) => x.visit && x.visit.id === Number(vp.dataset.vprint));
        if (can('visits.read')) return printVisitReport({ patient: getP(), visit: en.visit, appointment: en.appointment, images: en.visit.images || [] });
        try { return printVisitReport({ patient: getP(), visit: await api('GET', `/api/visits/${en.visit.id}/report`), appointment: en.appointment, images: en.visit.images || [] }); }
        catch (x) { toast(x.message, 'error'); return; }
      }
      const ed = e.target.closest('[data-edit]');
      if (ed) {
        const en = data.entries.find((x) => x.visit && x.visit.id === Number(ed.dataset.edit));
        return visitModal(id, en.visit, load);
      }
      const del = e.target.closest('[data-del]');
      if (del && confirm('Delete the notes of this visit permanently?')) {
        try { await api('DELETE', `/api/visits/${del.dataset.del}`); await load(); } catch (x) { toast(x.message, 'error'); }
      }
    };
    return { refresh: load };
  }
  async function visitModal(pid, v, onSaved) {
    const staff = await getStaff();
    const me = state.user;
    const defDentist = v ? v.dentist_id : (me.role === 'dentist' ? me.id : '');
    openModal({
      title: v ? 'Edit visit note' : 'New visit note', wide: true,
      body: `<div class="form-grid cols-3">
        ${fld('visit_date', 'Date', v ? v.visit_date : today(), { type: 'date', req: true })}
        <label class="field"><span>Dentist</span><select name="dentist_id">${dentistOptions(staff, defDentist)}</select></label></div>
        <div class="form-grid" style="margin-top:12px">
        ${fld('complaint', 'Chief complaint', v?.complaint, { textarea: true })}
        ${fld('examination', 'Examination', v?.examination, { textarea: true })}
        ${fld('investigations', 'Investigations', v?.investigations, { textarea: true })}
        ${fld('diagnosis', 'Diagnosis', v?.diagnosis, { textarea: true })}
        ${fld('treatment_plan', 'Treatment plan', v?.treatment_plan, { textarea: true })}
        ${fld('treatment', 'Treatment done', v?.treatment, { textarea: true })}
        ${fld('medicine', 'Medication', v?.medicine, { textarea: true })}
        ${fld('billing', 'Billing: what to charge', v?.billing, { textarea: true })}
        ${fld('notes', 'Next appointment', v?.notes, { textarea: true, full: true })}
        ${fld('patient_notes', 'Patient notes', v?.patient_notes, { textarea: true, full: true })}</div>`,
      onSubmit: async (d) => {
        await api(v ? 'PUT' : 'POST', v ? `/api/visits/${v.id}` : `/api/patients/${pid}/visits`, d);
        toast('Visit note saved.', 'success'); await onSaved();
      },
    });
  }

  // ---- doctor's notes tab
  function tabNotes(el, id) {
    el.innerHTML = `<div class="card"><div class="card-head"><h2>Doctor's notes</h2></div>
      <p class="small muted" style="margin-top:0">For things to remember about this patient in general. Notes about one visit go on that visit.</p>
      ${can('notes.write') ? `<form id="n-form" class="note-form">
        <textarea name="body" required rows="2" placeholder="Write a note: treatment plan, things to remember…"></textarea>
        <div class="note-form-row"><label class="check"><input type="checkbox" name="pinned"> 📌 Pin to top</label>
          <span class="form-error"></span><button class="btn primary sm">Save note</button></div>
      </form>` : ''}
      <div id="nlist"></div></div>`;
    let notes = [];
    const mayEdit = (n) => can('notes.write') && (n.author_id === state.user.id || state.user.role === 'admin');
    async function load() {
      notes = await api('GET', `/api/patients/${id}/notes`);
      $('#nlist', el).innerHTML = notes.map((n) => `<div class="note${n.pinned ? ' pinned' : ''}">
        <div class="note-head"><div><b>${esc(n.author_name || '—')}</b> <span class="small muted">· ${fmtDateTime(n.created_at)}
          ${n.updated_at !== n.created_at ? ` · edited ${fmtDateTime(n.updated_at)}` : ''}</span>
          ${n.pinned ? ' <span class="badge waiting">📌 Pinned</span>' : ''}</div>
        ${mayEdit(n) ? `<div class="nowrap"><button class="btn sm" data-npin="${n.id}">${n.pinned ? 'Unpin' : 'Pin'}</button>
          <button class="btn sm" data-nedit="${n.id}">Edit</button> <button class="btn sm danger" data-ndel="${n.id}">Delete</button></div>` : ''}</div>
        <div class="pre">${esc(n.body)}</div></div>`).join('') || (can('notes.write') ? '' : '<div class="small muted">No doctor\'s notes yet.</div>');
    }
    const form = $('#n-form', el);
    if (form) {
      form.onsubmit = async (e) => {
        e.preventDefault();
        const err = $('.form-error', form); const btn = $('button', form);
        err.textContent = ''; btn.disabled = true;
        try {
          await api('POST', `/api/patients/${id}/notes`, formData(form));
          form.reset(); toast('Note saved.', 'success'); await load();
        } catch (x) { err.textContent = x.message; }
        finally { btn.disabled = false; }
      };
    }
    $('#nlist', el).onclick = async (e) => {
      const find = (attr) => { const b = e.target.closest(`[${attr}]`); return b && notes.find((n) => n.id === Number(b.getAttribute(attr))); };
      const pin = find('data-npin'), ed = find('data-nedit'), del = find('data-ndel');
      try {
        if (pin) { await api('PUT', `/api/notes/${pin.id}`, { pinned: !pin.pinned }); await load(); }
        if (ed) openModal({
          title: "Edit doctor's note", wide: true,
          body: `<label class="field"><span>Note</span><textarea name="body" required rows="8">${esc(ed.body)}</textarea></label>`,
          onSubmit: async (d) => { await api('PUT', `/api/notes/${ed.id}`, { body: d.body }); toast('Note updated.', 'success'); await load(); },
        });
        if (del && confirm('Delete this note permanently?')) { await api('DELETE', `/api/notes/${del.id}`); await load(); }
      } catch (x) { toast(x.message, 'error'); }
    };
    return { refresh: load };
  }

  // ------------------------------------------------------------------ appointments (shared pieces)
  function apptTable(list) {
    if (!list.length) return '<div class="empty">No appointments on this day.</div>';
    const w = can('appointments.write');
    return `<div class="table-wrap"><table class="table"><thead><tr><th>Time</th><th>Patient</th><th class="hide-sm">Reason</th><th class="hide-sm">Dentist</th><th>Status</th><th></th></tr></thead><tbody>
      ${list.map((a) => `<tr${vipOf(a).on ? ' class="vip-row"' : ''}><td class="nowrap">${esc(a.start_at.slice(11, 16))}</td>
        <td><a href="#/patients/${a.patient_id}"><b>${esc(fullName(a))}</b></a> ${vipTag(a)} ${titleTag(a)} ${redTag(a)} ${medPills(a)}${vipOf(a).on && vipOf(a).note ? `<div class="small vip-why-row">⭐ ${esc(vipOf(a).note)}</div>` : ''}</td>
        <td class="hide-sm">${esc(a.reason || '—')}</td><td class="hide-sm">${esc(a.dentist_name || '—')}</td>
        <td><span class="badge ${a.status}">${STATUS_LABEL[a.status]}</span></td>
        <td class="nowrap">${a.status === 'requested' ? approveBtns(a) : mayOpen(a) ? `<a class="btn sm primary" href="#/visit/${a.id}">Open</a>${w ? ` <button class="btn sm" data-aedit="${a.id}">Edit</button>` : ''}`
          : `<span class="small muted">${esc(a.dentist_name || 'Another dentist')}'s patient</span>`}</td></tr>`).join('')}
      </tbody></table></div>`;
  }
  async function apptTableClick(e, list, reload) {
    const ed = e.target.closest('[data-aedit]');
    if (ed) appointmentModal({ appt: list.find((a) => a.id === Number(ed.dataset.aedit)), onSaved: reload });
  }

  // A booking for a red-listed patient: a dentist (their own or for any dentist) or the admin approves or declines it
  const approveBtns = (a) => can('redlist.manage') && mayOpen(a)
    ? `<button class="btn sm primary" data-approve="${a.id}">✓ Approve</button> <button class="btn sm" data-decline="${a.id}">Decline</button>`
    : '<span class="small muted">Waiting for the dentist</span>';
  // A dentist opens only their own appointments (or ones for any dentist); others are visible in lists only
  const mayOpen = (a) => state.user.role !== 'dentist' || !a.dentist_id || a.dentist_id === state.user.id;
  // Which visit steps this user may move an appointment to (the server checks the same rules)
  function mayStep(from, to) {
    if (to === 'requested' || to === 'approval') return false;   // a red-listed booking starts there; approval is sent from the visit screen
    if (from === 'requested') return to === 'cancelled' || (to === 'scheduled' && can('redlist.manage')) || state.user.role === 'admin';
    if (from === 'payment' && to === 'waiting') return false;   // sent back to correct: from the visit screen, with the reason
    if (to === 'no_show') return from === 'scheduled' || from === 'waiting';
    if (to === 'in_chair' || to === 'payment') return can('visits.write');            // dentists only
    if (to === 'done') return can('payments.write') && (from === 'payment' || state.user.role === 'admin');
    return true;
  }
  async function appointmentModal({ patient = null, appt = null, checkIn = false, date = null, onSaved }) {
    const staff = await getStaff();
    const fixedPatient = patient || (appt && { id: appt.patient_id, first_name: appt.first_name, last_name: appt.last_name, file_no: appt.file_no, redlisted_at: appt.redlisted_at, redlist_note: appt.redlist_note });
    const redNote = (p) => p && p.redlisted_at && !can('redlist.manage') ? `<div class="red-note">⛔ Red-listed${p.redlist_note ? ` (${esc(p.redlist_note)})` : ''}: this booking will wait for a dentist to approve it.</div>` : '';
    const d = appt ? appt.start_at.slice(0, 10) : (date || today());
    const t = appt ? appt.start_at.slice(11, 16) : '09:00';
    const form = openModal({
      title: appt ? 'Edit appointment' : checkIn ? 'Check in a patient (walk-in / arrived)' : 'Book an appointment',
      submitLabel: checkIn ? 'Check in' : 'Save',
      body: `<input type="hidden" name="patient_id" value="${fixedPatient ? fixedPatient.id : ''}">
        <div style="margin-bottom:12px">${fixedPatient
          ? `<div class="picked"><span><b>${esc(fullName(fixedPatient))}</b> <span class="small muted">${esc(fixedPatient.file_no || '')}</span> ${redTag(fixedPatient)}</span></div>${!appt && !checkIn ? redNote(fixedPatient) : ''}`
          : `<label class="field"><span class="req">Patient</span><input id="pp-q" type="search" placeholder="Type name, phone or file number…" autocomplete="off"></label>
             <div id="pp-picked"></div><div id="pp-res" class="picker-results hidden"></div>
             <div class="small muted" style="margin-top:6px">New patient? <a href="#/patients/new" id="pp-new">Register them first</a>.</div>`}</div>
        <div class="form-grid">
          ${checkIn ? '' : `${fld('date', 'Date', d, { type: 'date', req: true })}${fld('time', 'Time', t, { type: 'time', req: true })}`}
          ${fld('duration_min', 'Duration', appt ? appt.duration_min : 30, { options: [[15, '15 min'], [30, '30 min'], [45, '45 min'], [60, '1 hour'], [90, '1.5 hours'], [120, '2 hours']] })}
          <label class="field"><span>Dentist</span><select name="dentist_id">${dentistOptions(staff, appt?.dentist_id)}</select></label>
          ${fld('reason', 'Reason', appt?.reason, { full: true, placeholder: 'e.g. Check-up, filling, extraction, cleaning' })}
          ${appt ? fld('status', 'Status', appt.status, { options: Object.entries(STATUS_LABEL).filter(([k]) => k === appt.status || mayStep(appt.status, k)) }) : ''}
        </div>
        ${appt ? '<div style="margin-top:10px"><button type="button" class="link-btn danger-text" id="a-del">Delete this appointment</button></div>' : ''}`,
      onSubmit: async (v) => {
        if (!v.patient_id) throw new Error('Choose a patient first.');
        const body = { patient_id: v.patient_id, duration_min: v.duration_min, dentist_id: v.dentist_id || null, reason: v.reason };
        let saved = null;
        if (appt && v.status) body.status = v.status;
        if (checkIn) { body.start_at = 'now'; body.status = 'waiting'; } else body.start_at = `${v.date}T${v.time}`;
        if (appt) await api('PUT', `/api/appointments/${appt.id}`, body);
        else if (checkIn) {
          const r = await sendCheckIn((override) => api('POST', '/api/appointments', { ...body, override }));
          if (r.usedBooking) { toast('Marked as arrived for their booked appointment.', 'success'); if (onSaved) await onSaved(); return; }
        } else saved = await api('POST', '/api/appointments', body);
        if (saved && saved.status === 'requested') toast('This patient is red-listed: the booking was sent to the dentist for approval.', 'alert');
        else toast(checkIn ? 'Patient checked in. They now appear in the waiting room.' : 'Appointment saved.', 'success');
        if (onSaved) await onSaved();
      },
    });
    const del = $('#a-del', form);
    if (del) del.onclick = async () => {
      if (!confirm('Delete this appointment?')) return;
      try { await api('DELETE', `/api/appointments/${appt.id}`); closeModal(); toast('Appointment deleted.'); if (onSaved) await onSaved(); }
      catch (x) { toast(x.message, 'error'); }
    };
    if (fixedPatient) return;
    const q = $('#pp-q', form), res = $('#pp-res', form), hidden = $('[name=patient_id]', form);
    $('#pp-new', form).onclick = () => closeModal();
    q.addEventListener('input', debounce(async () => {
      const term = q.value.trim();
      if (!term) { res.classList.add('hidden'); return; }
      try {
        const list = await api('GET', `/api/patients?q=${encodeURIComponent(term)}&limit=15`);
        res.classList.remove('hidden');
        res.innerHTML = list.map((p) => `<button type="button" data-pid="${p.id}" data-name="${esc(fullName(p))}" data-file="${esc(p.file_no)}" data-red="${p.redlisted_at ? 1 : ''}"><b>${esc(fullName(p))}</b> ${redTag(p)}
          <span class="small muted">${esc(p.file_no)} · ${esc(p.phone || 'no phone')}</span></button>`).join('') || '<div class="small muted" style="padding:8px">No match.</div>';
      } catch (x) { toast(x.message, 'error'); }
    }, 200));
    res.onclick = (e) => {
      const b = e.target.closest('[data-pid]'); if (!b) return;
      hidden.value = b.dataset.pid;
      $('#pp-picked', form).innerHTML = `<div class="picked" style="margin-top:8px"><span><b>${esc(b.dataset.name)}</b> <span class="small muted">${esc(b.dataset.file)}</span></span><span class="small">✓ selected</span></div>${!checkIn && b.dataset.red ? redNote({ redlisted_at: 1 }) : ''}`;
      res.classList.add('hidden'); q.value = '';
    };
  }

  async function viewAppointments(main, m, view) {
    main.innerHTML = `<div class="page-head"><h1>Appointments</h1><div class="actions">
      ${can('appointments.write') ? '<button class="btn primary" id="a-new">+ Book appointment</button>' : ''}</div></div>
      <div class="card"><div class="card-head" style="justify-content:flex-start;flex-wrap:wrap">
        <button class="btn sm" id="d-prev">‹ Previous day</button><input type="date" id="d" style="width:auto" value="${state.apptDate}">
        <button class="btn sm" id="d-next">Next day ›</button><button class="btn sm" id="d-today">Today</button>
        <b id="d-label" style="margin-left:8px"></b></div><div id="alist"></div></div>`;
    let list = [];
    async function load() {
      list = await api('GET', `/api/appointments?date=${state.apptDate}`);
      $('#d', main).value = state.apptDate;
      $('#d-label', main).textContent = new Date(`${state.apptDate}T12:00`).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
      $('#alist', main).innerHTML = apptTable(list);
    }
    const go = (dt) => { state.apptDate = dt; load().catch((x) => toast(x.message, 'error')); };
    $('#d', main).onchange = (e) => e.target.value && go(e.target.value);
    $('#d-prev', main).onclick = () => go(addDays(state.apptDate, -1));
    $('#d-next', main).onclick = () => go(addDays(state.apptDate, 1));
    $('#d-today', main).onclick = () => go(today());
    const nb = $('#a-new', main);
    if (nb) nb.onclick = () => appointmentModal({ date: state.apptDate, onSaved: load });
    $('#alist', main).onclick = (e) => apptTableClick(e, list, load);
    view.live = ['appointment', 'patient', 'user'];
    view.refresh = load;
    await load();
  }

  // The dentist sends an insurance patient for approval with the treatment plan and what to charge (saved to the notes too)
  function askApprovalSend(d, plan, billing, mode = 'today') {
    return new Promise((resolve) => {
      let done = false;
      openModal({
        title: mode === 'later' ? '📅 Send for insurance approval another day' : '🛡 Send to the secretary for insurance approval today', submitLabel: mode === 'later' ? 'Send for approval another day' : 'Send for approval', wide: true,
        body: `<p style="margin-top:0"><b>${esc(fullName(d.patient))}</b>${d.patient.insurance_provider ? ` · ${esc(d.patient.insurance_provider)}` : ''}. ${mode === 'later' ? 'The secretary requests the approval from the insurer and can end the visit: the patient comes back another day once it is approved.' : 'The secretary gets these to ask the insurer for approval now, and sends the patient back to you with the answer.'}</p>
          <div class="form-grid">
            ${fld('plan', '📋 Treatment plan', plan, { textarea: true, placeholder: 'e.g. RCT 36 over 2 visits, then crown' })}
            ${fld('billing', '🧾 What to charge', billing, { textarea: true, placeholder: 'e.g. RCT 36; Crown 36 (PFM); X-ray (2)' })}
            ${fld('note', 'Note to the secretary (optional)', '', { full: true, placeholder: 'e.g. urgent, patient in pain' })}</div>
          <p class="small muted">Both are saved to your notes for this visit as well.</p>`,
        onSubmit: async (v) => {
          const p = String(v.plan || '').trim(), b = String(v.billing || '').trim();
          if (!p && !b) throw new Error('Write the treatment plan and what to charge.');
          done = true; resolve({ plan: p, billing: b, note: String(v.note || '').trim() });
        },
        onClose: () => { if (!done) resolve(null); },
      });
    });
  }

  // Reminder to contact the patient after a while (recall, review): set by the dentist during the visit
  const dateAfter = (n, unit) => {
    const x = new Date(`${today()}T12:00`);
    if (unit === 'd') x.setDate(x.getDate() + n); else x.setMonth(x.getMonth() + n);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  };
  const REMIND_AFTER = [['1w', '1 week', 7, 'd'], ['2w', '2 weeks', 14, 'd'], ['1m', '1 month', 1, 'm'], ['3m', '3 months', 3, 'm'], ['6m', '6 months', 6, 'm'], ['1y', '1 year', 12, 'm']];
  function reminderModal({ patient = null, apptId = null, onSaved }) {
    let who = patient;
    const form = openModal({
      title: '⏰ Reminder for the patient', submitLabel: 'Set reminder',
      body: `${patient ? `<p style="margin-top:0"><b>${esc(fullName(patient))}</b>${patient.phone ? ` · ${esc(patient.phone)}` : ''}</p>`
        : `<label class="field" style="margin-bottom:10px"><span class="req">Patient</span><input id="rm-q" type="search" placeholder="Type name, phone or file number…" autocomplete="off"></label>
           <div id="rm-picked"></div><div id="rm-res" class="picker-results hidden"></div>`}
        <div class="lbl req">Remind after</div>
        <div class="pay-options">${REMIND_AFTER.map(([k, l]) => `<label class="chip-radio"><input type="radio" name="after" value="${k}" required><span>${l}</span></label>`).join('')}
          <label class="chip-radio"><input type="radio" name="after" value="date"><span>📅 Pick a date</span></label></div>
        <div id="rm-date" class="hidden" style="margin-top:10px">${fld('due_on', 'Date', '', { type: 'date', min: today() })}</div>
        <p class="small" id="rm-when" style="margin:8px 0 0"></p>
        ${fld('note', 'What for', '', { placeholder: 'e.g. Review RCT 36, scaling recall, remove stitches' })}
        <p class="small muted">It appears on the <b>Reminders</b> page for the whole team on that date, so the front desk can call the patient.</p>`,
      onSubmit: async (v) => {
        const opt = REMIND_AFTER.find((o) => o[0] === v.after);
        const due_on = opt ? dateAfter(opt[2], opt[3]) : v.due_on;
        if (!who) throw new Error('Choose the patient first.');
        if (!due_on) throw new Error('Choose when to remind the patient.');
        await api('POST', '/api/reminders', { patient_id: who.id, appointment_id: apptId, due_on, note: v.note });
        toast(`Reminder set for ${fmtDate(due_on)}.`, 'success');
        if (onSaved) await onSaved();
      },
    });
    form.addEventListener('change', () => {
      const v = (form.querySelector('[name=after]:checked') || {}).value;
      $('#rm-date', form).classList.toggle('hidden', v !== 'date');
      const opt = REMIND_AFTER.find((o) => o[0] === v);
      const when = opt ? dateAfter(opt[2], opt[3]) : form.elements.due_on.value;
      $('#rm-when', form).innerHTML = when ? `⏰ On <b>${fmtDate(when)}</b>` : '';
    });
    if (patient) return;
    const q = $('#rm-q', form), res = $('#rm-res', form);
    let found = [];
    q.addEventListener('input', debounce(async () => {
      const term = q.value.trim();
      if (!term) { res.classList.add('hidden'); return; }
      try {
        found = await api('GET', `/api/patients?q=${encodeURIComponent(term)}&limit=15`);
        res.classList.remove('hidden');
        res.innerHTML = found.map((p) => `<button type="button" data-pid="${p.id}"><b>${esc(fullName(p))}</b> <span class="small muted">${esc(p.file_no)} · ${esc(p.phone || 'no phone')}</span></button>`).join('') || '<div class="small muted" style="padding:8px">No match.</div>';
      } catch (x) { toast(x.message, 'error'); }
    }, 200));
    res.onclick = (e) => {
      const b = e.target.closest('[data-pid]'); if (!b) return;
      who = found.find((p) => p.id === Number(b.dataset.pid));
      $('#rm-picked', form).innerHTML = `<div class="picked" style="margin:0 0 10px"><span><b>${esc(fullName(who))}</b> <span class="small muted">${esc(who.file_no)}${who.phone ? ` · ${esc(who.phone)}` : ''}</span></span><span class="small">✓ selected</span></div>`;
      res.classList.add('hidden'); q.value = '';
    };
  }
  const canRemind = () => can('visits.write') || can('appointments.write') || state.user.role === 'admin';
  const remLine = (list) => list && list.length ? `<div class="rem-line">⏰ <b>Reminder${list.length > 1 ? 's' : ''}:</b> ${list.map((r) => `${fmtDate(r.due_on)}${r.note ? ` · ${esc(r.note)}` : ''}`).join('; ')}</div>` : '';

  // The front desk's answer to an insurance approval request: resolves to { approval_status, approval_reply } or null
  function askApprovalOutcome(d) {
    return new Promise((resolve) => {
      let done = false;
      const form = openModal({
        title: '🛡 Insurance approval outcome', submitLabel: 'Send back to the dentist',
        body: `<p style="margin-top:0"><b>${esc(fullName(d.patient))}</b>${d.patient.insurance_provider ? ` · ${esc(d.patient.insurance_provider)}` : ''}</p>
          <div style="margin:0 0 12px">${apprNote({ ...d.appointment, approval_status: 'pending', approval_reply: '' }, true)}</div>
          <div class="lbl req">Outcome</div>
          <div class="pay-options appr-opts">
            <label class="chip-radio"><input type="radio" name="approval_status" value="approved" required><span>✓ Approved</span></label>
            <label class="chip-radio"><input type="radio" name="approval_status" value="denied"><span>✕ Denied</span></label>
            <label class="chip-radio"><input type="radio" name="approval_status" value="later"><span>📅 Approval another day</span></label></div>
          <label class="field" style="margin-top:12px"><span id="appr-lbl">Note</span>
            <input name="approval_reply" maxlength="300" placeholder="Approval no., what was approved, why it was denied, or when it will be done"></label>
          <p class="small muted">The patient goes back to the dentist's Waiting queue with this outcome, and the dentist is alerted.</p>`,
        onSubmit: async (v) => {
          if (!v.approval_status) throw new Error('Choose the outcome.');
          if (v.approval_status === 'denied' && !String(v.approval_reply || '').trim()) throw new Error('Write why the insurer denied the approval.');
          done = true; resolve({ approval_status: v.approval_status, approval_reply: String(v.approval_reply || '').trim() });
        },
        onClose: () => { if (!done) resolve(null); },
      });
      form.addEventListener('change', (e) => {
        if (e.target.name !== 'approval_status') return;
        const lbl = $('#appr-lbl', form); const den = e.target.value === 'denied';
        lbl.textContent = den ? 'Why was it denied?' : e.target.value === 'later' ? 'When / why another day (optional)' : 'Approval no. / details (optional)';
        lbl.classList.toggle('req', den);
      });
    });
  }

  // ------------------------------------------------------------------ the visit screen (opened from the queue)
  // Everything for one visit in one place: patient summary, queue step, doctor's notes, payment and photos.
  // All of it is saved into the patient's record (Visit history).
  async function viewVisit(main, m, view) {
    const apptId = Number(m[1]);
    const NEXT = { scheduled: ['waiting', '✓ Patient has arrived', 'appointments.write'], waiting: ['in_chair', '→ Call to the chair', 'visits.write'],
      in_chair: ['payment', '↩ Return to secretary for payment', 'visits.write'], approval: ['waiting', '🛡 Send back to the dentist with the outcome', 'payments.write'], payment: ['done', '✓ End visit', 'payments.write'],
      no_show: ['waiting', '✓ Arrived late: check in', 'appointments.write'] };
    const WAIT = { waiting: 'Waiting for the dentist to call them in', in_chair: 'With the dentist', approval: 'With the front desk for insurance approval', payment: 'Sent to the front desk for payment' };
    main.innerHTML = `<div id="v-head"></div><div class="visit-grid"><div id="v-left"></div><div id="v-right"></div></div>`;
    let d = null; let notesDirty = false; let staff = []; let payOpen = false; let costOpen = false; let notesLocked = null;
    // nothing can be added to the visit until the dentist has called the patient in
    const started = () => ['in_chair', 'approval', 'payment', 'done'].includes(d.appointment.status);
    // the dentist writes notes, photos and cash costs while the patient is in the chair; the desk may add the insurance amount
    // until the visit ends; the admin can correct a visit at any stage
    const inChair = () => d.appointment.status === 'in_chair' || (state.user.role === 'admin' && started());
    // a dentist can add or correct a cash patient's cost after the chair too (at the desk or once finished), like the admin
    const costOpenNow = () => inChair() || (insured(d.patient) && ['approval', 'payment'].includes(d.appointment.status))
      || (!insured(d.patient) && state.user.role === 'dentist' && can('charges.write') && started());
    const closedNote = (what) => `<div class="lock-note">🔒 ${what} closed: the patient has left the chair.</div>`;
    const atDesk = () => ['payment', 'done'].includes(d.appointment.status);   // payment is taken after the dentist returns the patient
    const lockNote = (what, when = 'calls the patient in') => `<div class="lock-note">🔒 ${what} can be added once the dentist ${when}.</div>`;

    // Header: who the patient is, the warnings that matter in the chair, where the visit stands and the one next action
    function renderHead() {
      const a = d.appointment, p = d.patient, ag = age(p.dob);
      const n = a.status === 'approval' && a.approval_mode === 'later' ? ['done', '✓ End visit (approval another day)', 'payments.write'] : NEXT[a.status];
      const action = a.status === 'done' ? '<span class="saved-note">✓ This visit is finished.</span>'
        : n && can(n[2]) ? `<button class="btn primary" id="v-next" data-status="${n[0]}">${a.status === 'in_chair' && insured(p) ? '↩ Send to secretary for billing' : n[1]}</button>
          ${a.status === 'scheduled' && can('appointments.write') ? '<button class="btn" data-status="no_show" title="The patient did not come: they will be red-listed">✕ Missed</button>' : ''}
          ${a.status === 'payment' && can('payments.write') ? '<button class="btn" data-status="waiting" title="A mistake in the notes or the cost: send the patient back to the dentist to correct it">↩ Return to dentist to correct</button>' : ''}
          ${a.status === 'in_chair' && insured(p) && can('visits.write') ? '<button class="btn" data-status="approval" data-mode="today" title="The insurer must approve the treatment first: the secretary gets the approval today and sends the patient back to you">🛡 Send for approval today</button><button class="btn" data-status="approval" data-mode="later" title="The approval will take time: the secretary requests it and ends the visit; the patient comes back another day">📅 Send for approval another day</button>' : ''}
          ${a.status === 'approval' && a.approval_mode === 'later' && can('payments.write') ? '<button class="btn" data-status="waiting" title="Send the patient back to the dentist after all">🛡 Send back to the dentist</button>' : ''}`
        : WAIT[a.status] ? `<span class="q-note">${WAIT[a.status]}</span>` : '';
      // earlier visits (not counting this one) and scanned paper files: tells the dentist whether there is any history to look at
      const prior = Math.max(0, (p.visit_count || 0) - (d.visit_exists ? 1 : 0)), firstVisit = !prior && !p.record_count;
      const hist = can('visits.read') ? `<button class="btn" id="v-hist" title="Earlier visits, doctor's notes, photos and old records. Opens beside this visit.">📂 Patient history${prior ? ` (${prior} visit${prior > 1 ? 's' : ''})` : ''}</button>` : '';
      $('#v-head', main).innerHTML = `<div class="card"><div class="patient-head">
        <div class="avatar">${esc(initials(p))}</div>
        <div class="info"><h1><a href="#/patients/${p.id}" title="Open the patient file">${esc(fullName(p))}</a> <span class="code small">${esc(p.file_no)}</span></h1>
          <div class="meta"><span>${ag !== null ? `${ag} yrs` : 'Age not recorded'}${p.gender ? `, ${esc(p.gender)}` : ''}</span>
            ${p.phone ? `<a class="tel" href="tel:${esc(p.phone.replace(/[^\d+]/g, ''))}">☎ ${esc(p.phone)}</a>` : ''}<span><span class="badge ${a.status}">${STATUS_LABEL[a.status]}</span> ${fmtAppt(a.start_at)}</span>${payerTag(p)}${p.vip ? `<span class="vip-pill big">⭐ VIP${p.vip_note ? ` · ${esc(p.vip_note)}` : ''}</span>` : ''}${titleTag(p, true)}
            ${can('visits.read') && firstVisit ? '<span class="first-visit" title="No earlier visits or old records in DentoSense">✨ First visit</span>' : ''}
            ${a.reason && !can('visits.read') ? `<span>Reason: <b>${esc(a.reason)}</b></span>` : ''}</div>
          ${p.medications ? `<div class="small" style="margin-top:6px"><b>Medications:</b> ${esc(p.medications)}</div>` : ''}</div>
        <div class="actions" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">${canReport() && d.visit_exists ? '<button class="btn" id="v-print" title="Printable report of this visit: notes, treatment and medicine, without billing">🖨 Print report</button>' : ''}${(can('visits.write') ? started() : canRemind()) ? '<button class="btn" id="v-remind" title="Remind the team to contact this patient after a while, e.g. a recall in 6 months">⏰ Remind patient</button>' : ''}${hist}${action}</div></div>
        ${['waiting', 'in_chair', 'approval'].includes(a.status) ? apprNote(a, true) : ''}
        ${a.return_note && ['waiting', 'in_chair'].includes(a.status) ? `<div class="back-note big">↩ <b>Sent back by the front desk to correct:</b> ${esc(a.return_note)}</div>` : ''}
        ${remLine(d.reminders)}
        ${medAlert(p)}</div>`;
    }

    function renderNotes() {
      const el = $('#v-left', main);
      if (!can('visits.read')) { el.innerHTML = ''; return; }   // clinical notes are for dentists; the front desk sees payment & photos only
      const v = d.visit || {};
      const ro = !can('visits.write') || !inChair();
      const dflt = v.dentist_id ?? d.appointment.dentist_id ?? (state.user.role === 'dentist' ? state.user.id : '');
      const p = d.patient;
      const limitLine = insured(p) ? `<div class="ins-limit">🛡 <b>${esc(PAYER_LABEL[p.payer_type])}</b>${p.insurance_provider ? ` · <b>${esc(p.insurance_provider)}</b>` : ''}${p.insurance_number ? ` <span class="muted">(member no. ${esc(p.insurance_number)})</span>` : ''} · ${d.appointment.visit_limit_hidden === 2 ? 'insurance limit for this visit: <b>🧾 Already billed</b> <span class="muted">(billed to the insurer before)</span>' : d.appointment.visit_limit_hidden ? 'insurance limit for this visit <b>Hidden</b> <span class="muted">(not disclosed by the insurer)</span>' : d.appointment.visit_limit_cents ? `insurance limit for this visit <b>${fmtMoney(d.appointment.visit_limit_cents)}</b>` : `<span class="muted">insurance limit for this visit not entered${p.insurance_limit_cents ? ` (last recorded ${fmtMoney(p.insurance_limit_cents)})` : ''}</span>`}</div>` : '';
      el.innerHTML = `<form class="card" id="v-notes"><div class="card-head"><h2>Doctor's notes</h2>
          <span class="saved-note" id="v-saved">${v.updated_at && v.updated_at !== v.created_at ? `Saved ${fmtDateTime(v.updated_at)}` : ''}</span></div>
        ${limitLine}
        <fieldset ${ro ? 'disabled' : ''} style="border:0;padding:0;margin:0">
        <div class="form-grid">
          <label class="field full"><span>Dentist</span><select name="dentist_id" style="max-width:340px">${dentistOptions(staff, dflt)}</select></label>
          ${fld('allergies', '⚠ Allergies', d.patient.allergies, { textarea: true, cls: 'field-alert', placeholder: 'e.g. Penicillin, latex. Leave empty if none.' })}
          ${fld('medical_history', '⚠ Medical conditions', d.patient.medical_history, { textarea: true, cls: 'field-alert', placeholder: 'Diabetes, heart problems, pregnancy, bleeding disorders… Leave empty if none.' })}
          <p class="small muted full" style="margin:-4px 0 0">Allergies and medical conditions are saved to the patient's file, so the red warnings everywhere update too.</p>
          ${fld('complaint', 'Chief complaint', v.complaint ?? d.appointment.reason, { textarea: true })}
          ${fld('examination', 'Examination', v.examination, { textarea: true, placeholder: 'Extra-oral and intra-oral findings…' })}
          ${fld('investigations', 'Investigations', v.investigations, { textarea: true, placeholder: 'X-rays, tests done…' })}
          ${fld('diagnosis', 'Diagnosis', v.diagnosis, { textarea: true })}
          ${fld('treatment_plan', '📋 Treatment plan', v.treatment_plan, { textarea: true, placeholder: 'Planned treatment, e.g. RCT 36 over 2 visits, then crown' })}
          ${fld('treatment', '🦷 Treatment done', v.treatment, { textarea: true, cls: 'field-desk' })}
          ${fld('medicine', '💊 Medication', v.medicine, { textarea: true, cls: 'field-desk', placeholder: 'Medicine given or prescribed, e.g. Amoxicillin 500mg 3x daily, 5 days' })}
          ${fld('billing', '🧾 Billing: what to charge', v.billing, { textarea: true, cls: 'field-desk', placeholder: 'What the front desk should charge, e.g. Consultation; Extraction 46; X-ray (1)' })}
          ${fld('notes', 'Next appointment', v.notes, { textarea: true, full: true, placeholder: 'e.g. Review in 1 week; continue root canal 36' })}
          ${fld('patient_notes', '🗒 Patient notes', v.patient_notes, { textarea: true, full: true, placeholder: 'Anything else about the patient, e.g. very anxious, prefers afternoons, advice given' })}
        </div></fieldset>
        ${can('visits.write') && started() ? '<p class="small muted" style="margin:10px 0 0">🦷 <b>Treatment done</b>, 💊 <b>Medication</b> and 🧾 <b>Billing</b> (blue boxes) are what the front desk sees when the patient is returned to them.</p>' : ''}
        ${!started() ? lockNote('Notes') : can('visits.write') && !inChair() ? closedNote('Notes') : ro ? '<p class="small muted">Read only: only dentists can write notes.</p>' : `<div style="display:flex;gap:8px;justify-content:flex-end;align-items:center;margin-top:12px">
          <span class="form-error"></span><button class="btn primary">Save notes</button></div>`}</form>`;
      const form = $('#v-notes', el);
      form.addEventListener('input', () => { notesDirty = true; state.dirty = true; $('#v-saved', el).textContent = 'Not saved yet'; $('#v-saved', el).style.color = 'var(--warn)'; });
      form.onsubmit = async (e) => { e.preventDefault(); await saveNotes(); };
    }
    async function saveNotes() {
      const form = $('#v-notes', main);
      if (!form || !notesDirty) return true;
      const err = $('.form-error', form); err.textContent = '';
      try {
        const fd = formData(form);
        d.visit = await api('PUT', `/api/appointments/${apptId}/visit`, fd);
        d.visit_exists = true; notesDirty = false; state.dirty = false;
        d.patient.allergies = fd.allergies || null; d.patient.medical_history = fd.medical_history || null; renderHead();   // red warning at the top follows
        const s = $('#v-saved', main); s.textContent = '✓ Saved to patient record'; s.style.color = '';
        return true;
      } catch (x) { err.textContent = x.message; return false; }
    }

    // The dentist's treatment, as the front desk sees it (for the bill / the insurance claim form)
    function treatBox() {
      const t = d.treatment_info || {};
      const rows = [['🦷 Treatment done', t.treatment], ['💊 Medication', t.medicine], ['🧾 What to charge', t.billing], ['📅 Next appointment', t.next]].filter(([, x]) => x);
      if (!rows.length) return started() && !(d.bill && d.bill.status) ? `<div class="treat-box empty-t">🧾 <b>Billing</b>: the dentist hasn't written what to charge yet. It appears here as soon as they save it in their notes.</div>` : '';
      return `<div class="treat-box"><div class="treat-h">From ${esc(t.dentist_name || 'the dentist')}${insured(d.patient) ? ' <span class="small muted">· for the insurance claim</span>' : ''}</div>
        <dl class="details">${rows.map(([l, x]) => `<dt>${l}</dt><dd>${esc(x)}</dd>`).join('')}</dl></div>`;
    }
    function renderRight() {
      const el = $('#v-right', main);
      let html = '';
      if (can('payments.read')) {
        const total = d.payments.reduce((s, y) => s + y.amount_cents, 0);
        const methods = (state.pay ? state.pay.methods : []).filter((x) => x.active);
        const collapsed = d.payments.length && !payOpen;   // already paid: keep the form out of the way until asked for
        const acc = d.account || { balance_cents: 0, charged_cents: 0 };
        const cw = canCost(d.patient) && costOpenNow(), pw = can('payments.write') && atDesk();
        // insurance patients: the desk only enters what the insurer will pay; payment options appear only if the patient ends up owing something
        const ins = insured(d.patient), showPay = !ins || acc.balance_cents > 0 || d.payments.length > 0;
        if (!d.patient.payer_type) {   // older patients: the payment type decides who enters the cost, so it is chosen first
          html += `<div class="card"><div class="card-head"><h2>Bill &amp; payment</h2><span class="badge waiting">Payment type needed</span></div>
            <p style="margin:4px 0 10px">How does this patient pay? This decides who enters the cost: <b>insurance</b> → the secretary enters the insurance to be billed, <b>cash / other</b> → the dentist enters the cost.</p>
            ${can('patients.write') ? `<form id="v-payer"><div class="pay-options">${Object.entries(PAYER_LABEL).map(([k, l]) => `<label class="chip-radio"><input type="radio" name="payer_type" value="${k}" required><span>${k.startsWith('insurance') ? '🛡' : '💵'} ${l}</span></label>`).join('')}</div>
              <div class="form-grid hidden" id="v-payer-ins" style="margin-top:8px">${fld('insurance_provider', 'Insurance provider', d.patient.insurance_provider, { placeholder: 'e.g. NHIF / SHA, AAR, Jubilee' })}${fld('insurance_limit', 'Insurance limit (amount covered)', '', { placeholder: 'optional' })}</div>
              <div style="display:flex;gap:8px;justify-content:flex-end;align-items:center;margin-top:10px"><span class="form-error"></span><button class="btn primary">Save payment type</button></div></form>`
            : '<p class="small muted">Ask the front desk to set it.</p>'}</div>`;
        } else
        html += `<div class="card"><div class="card-head"><h2>Bill &amp; payment</h2>
          ${acc.charged_cents && acc.balance_cents <= 0 ? '<span class="badge done">Fully paid</span>' : total ? `<span class="badge done">Paid ${fmtMoney(total)} today</span>`
            : d.payments.length ? '<span class="badge waiting">Nothing paid today</span>'
            : d.bill && d.bill.status && !d.charges.length ? `<span class="badge done">${BILL_LABEL[d.bill.status]}</span>`
            : ins && d.charges.some((c) => c.billed_to === 'insurance') ? (d.charges.filter((c) => c.billed_to === 'insurance').every((c) => c.claim_status === 'cleared') ? '<span class="badge done">Already paid</span>' : '<span class="badge payment">Already billed</span>')
            : !acc.charged_cents && acc.insurance_pending_cents ? '<span class="badge payment">Already billed</span>' : `<span class="badge waiting">${ins ? 'Amount not entered' : 'Not paid yet'}</span>`}</div>
          ${acctHtml(d.account, d.patient)}
          ${ins ? `<div class="ins-limit">🛡 <b>${esc(d.patient.insurance_provider || 'Insurance')}</b>${d.patient.insurance_number ? ` <span class="muted">(member no. ${esc(d.patient.insurance_number)})</span>` : ''} · Insurance limit for this visit: ${d.appointment.visit_limit_hidden === 2 ? '<b>🧾 Already billed</b>' : d.appointment.visit_limit_hidden ? '<b>Hidden</b> <span class="muted">(not disclosed)</span>' : d.appointment.visit_limit_cents ? `<b>${fmtMoney(d.appointment.visit_limit_cents)}</b>` : '<span class="muted">not entered</span>'}
            ${can('appointments.write') && d.appointment.status !== 'done' ? ` <button type="button" class="link-btn" data-vlimit>${d.appointment.visit_limit_cents || d.appointment.visit_limit_hidden ? 'change' : 'enter'}</button>` : ''}</div>` : ''}
          ${!can('visits.read') ? treatBox() : ''}
          <div class="sub-h">${ins ? 'Insurance to be billed' : 'Treatment cost'}</div>
          ${d.charges.map((c) => `<div class="visit-pay"><span class="chg${c.billed_to === 'insurance' ? ' ins' : ''}">🦷 ${costText(c)}
            ${cw ? ` <button type="button" class="link-btn" data-cedit="${c.id}">edit</button>` : ''}</span></div>`).join('')
            || (d.bill && d.bill.status ? `<div class="visit-pay">${billMark(d.bill.status, d.bill.note)}${cw ? ' <button type="button" class="link-btn" data-billclear>undo</button>' : ''}</div>` : '')
            || (cw ? '' : !started() && canCost(d.patient) ? lockNote(ins ? 'The insurance to be billed' : 'The treatment cost') : canCost(d.patient) ? closedNote(ins ? 'Insurance to be billed' : 'Treatment cost') : `<p class="small muted" style="margin:4px 0">${costWho(d.patient).replace(/^t/, 'T')}.</p>`)}
          ${cw && d.charges.length && !costOpen ? '<button type="button" class="link-btn" id="v-cost-more">+ Add another cost</button>' : ''}
          ${cw && !d.charges.length && !(d.bill && d.bill.status) ? `<div class="bill-alt"><span class="small muted">Nothing to charge on this visit?</span>
            <button type="button" class="btn sm" data-bill="already_billed" title="The treatment was billed on an earlier visit">🧾 Already billed</button>
            <button type="button" class="btn sm" data-bill="no_bill" title="Nothing is charged for this visit">No bill</button></div>` : ''}
          ${cw && !(d.bill && d.bill.status) ? `<form id="v-charge" class="charge-form${d.charges.length && !costOpen ? ' hidden' : ''}">
            <input name="description" required maxlength="300" placeholder="Treatment, e.g. Root canal 36" value="${d.charges.length ? '' : esc((() => { const t = d.treatment_info || {}; return t.billing ? t.billing.replace(/\s*\n+\s*/g, '; ').slice(0, 300) : d.appointment.reason || ''; })())}">
            <input name="amount" required inputmode="decimal" placeholder="${ins ? 'Insurance to be billed' : 'Cost'}${state.pay && state.pay.currency ? ` (${esc(state.pay.currency)})` : ''}" style="max-width:${ins ? 210 : 140}px">
            ${ins ? `<input type="hidden" name="billed_to" value="insurance"><span class="small muted" style="align-self:center">🛡 To be paid by ${esc(d.patient.insurance_provider || 'insurance')}</span>
              <input name="claim_ref" maxlength="100" placeholder="Claim / approval no. (optional)" style="max-width:220px">` : ''}
            <button class="btn">Save ${ins ? 'insurance to be billed' : 'cost'}</button><span class="form-error"></span></form>` : ''}
          ${showPay ? `<div class="sub-h">Payments${acc.balance_cents > 0 ? ` <span class="small muted">· part payments are fine</span>` : ''}</div>
          ${d.payments.map((y) => `<div class="visit-pay"><span>💳 <b>${fmtMoney(y.amount_cents)}</b> · ${esc(y.method_name)}${y.description ? ` · ${esc(y.description)}` : ''}
            ${y.reference ? `<span class="small muted">· ${esc(y.reference)}</span>` : ''}</span></div>`).join('')}
          ${pw && collapsed ? '<button type="button" class="link-btn" id="v-pay-more">+ Add another payment</button>' : ''}
          ${pw ? `<form id="v-pay" class="form-grid${collapsed ? ' hidden' : ''}" style="margin-top:8px">
            <label class="field"><span class="req">Amount paid${state.pay && state.pay.currency ? ` (${esc(state.pay.currency)})` : ''}</span><input name="amount" required inputmode="decimal" placeholder="${acc.balance_cents > 0 ? `Balance is ${(acc.balance_cents / 100).toFixed(2)}` : 'e.g. 1500'}"><small class="muted">Type 0 if nothing was paid</small></label>
            ${fld('reference', 'Receipt / transaction no.', '', { placeholder: 'optional' })}
            ${ZERO_WHY}
            <div class="full"><div class="lbl req">Paid by</div><div class="pay-options">${methods.map((x, i) => `<label class="chip-radio"><input type="radio" name="method_id" value="${x.id}" required ${i === 0 ? 'checked' : ''}><span>${esc(x.name)}</span></label>`).join('')}</div></div>
            ${fld('description', 'For', (d.visit && d.visit.treatment) || d.appointment.reason || '', { full: true, placeholder: 'e.g. Filling 36' })}
            <div class="full" style="display:flex;gap:8px;justify-content:flex-end;align-items:center"><span class="form-error"></span>
              <button class="btn primary">Save payment</button></div></form>`
          : d.payments.length ? '' : !atDesk() && can('payments.write') ? lockNote('Payments', 'returns the patient to the front desk') : '<p class="small muted">The front desk records the amount paid here.</p>'}` : ''}</div>`;
      }
      if (can('images.read')) {   // the clinical team adds photos; the front desk only views them
        html += `<div class="card"><div class="card-head"><h2>Photos &amp; X-rays</h2></div>
          ${!can('images.write') ? '' : !started() ? lockNote('Photos') : !inChair() ? closedNote('Photos') : `<div class="dropzone" id="dz" style="padding:12px"><div class="btns" style="margin-top:0;align-items:end">
            <button type="button" class="btn primary" id="take">📷 Take photo</button><button type="button" class="btn" id="choose">Choose files…</button>
            <select name="u-cat" style="width:auto" title="Type of image">${IMAGE_CATEGORIES.map((c) => `<option ${c === 'Intraoral photo' ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
            <input type="file" id="f-take" accept="image/*" capture="environment" hidden><input type="file" id="f-choose" accept="image/*,application/pdf" multiple hidden>
            <div id="u-status"></div></div>`}
          <div class="visit-photos" id="v-photos">${d.images.map((img, i) => `<div class="mini-thumb" data-idx="${i}">${img.mime === 'application/pdf' ? 'PDF' : `<img loading="lazy" decoding="async" src="/api/images/${img.id}/file" alt="">`}</div>`).join('')
            || '<span class="small muted">No photos for this visit.</span>'}</div></div>`;
      }
      el.innerHTML = html;
      const more = $('#v-pay-more', el);
      if (more) more.onclick = () => { payOpen = true; more.remove(); $('#v-pay', el).classList.remove('hidden'); $('#v-pay [name=amount]', el).focus(); };
      const pyf = $('#v-payer', el);
      if (pyf) {
        pyf.onchange = (e) => { if (e.target.name === 'payer_type') $('#v-payer-ins', pyf).classList.toggle('hidden', !e.target.value.startsWith('insurance')); };
        pyf.onsubmit = async (e) => {
          e.preventDefault();
          const err = $('.form-error', pyf); err.textContent = '';
          try { await api('PUT', `/api/patients/${d.patient.id}/payer`, formData(pyf)); toast('Payment type saved.', 'success'); await refresh(true); }
          catch (x) { err.textContent = x.message; }
        };
      }
      const cf = $('#v-charge', el);
      if (cf) cf.onsubmit = async (e) => {
        e.preventDefault();
        const err = $('.form-error', cf); err.textContent = '';
        try {
          await api('POST', '/api/charges', { ...formData(cf), patient_id: d.patient.id, appointment_id: apptId });
          cf.reset(); costOpen = false;
          toast(insured(d.patient) ? 'Insurance to be billed saved.' : 'Treatment cost saved.', 'success'); await refresh(true);
        } catch (x) { err.textContent = x.message; }
      };
      const cmore = $('#v-cost-more', el);
      if (cmore) cmore.onclick = () => { costOpen = true; cmore.remove(); cf.classList.remove('hidden'); cf.description.focus(); };
      el.onclick = (e) => {
        const ce = e.target.closest('[data-cedit]');
        if (ce) chargeModal({ charge: d.charges.find((c) => c.id === Number(ce.dataset.cedit)), onSaved: () => refresh(true) });
      };
      const pf = $('#v-pay', el);
      if (pf) zeroPayWire(pf);
      if (pf) pf.onsubmit = async (e) => {
        e.preventDefault();
        const err = $('.form-error', pf); err.textContent = '';
        const btn = $('button', pf); btn.disabled = true;
        try {
          await api('POST', '/api/payments', { ...formData(pf), patient_id: d.patient.id, appointment_id: apptId, paid_on: today() });
          pf.reset(); payOpen = false;   // empty and fold the form so the same payment isn't entered twice
          toast('Payment saved to the patient record.', 'success'); await refresh(true);
        } catch (x) { err.textContent = x.message; btn.disabled = false; }
      };
      if (can('images.write') && $('#dz', el)) {
        wireDropzone(el, async (files) => {
          const ok = await uploadMany(files, `/api/patients/${d.patient.id}/images`, () => ({
            'X-Appointment-Id': String(apptId), 'X-Category': $('[name=u-cat]', el).value,
          }), $('#u-status', el));
          if (ok) toast(`${ok} photo${ok > 1 ? 's' : ''} saved to the patient record.`, 'success');
          await refresh(true);
        });
      }
      const ph = $('#v-photos', el);
      if (ph) ph.onclick = (e) => {
        const t = e.target.closest('.mini-thumb'); if (!t) return;
        openLightbox(d.images, Number(t.dataset.idx), () => refresh(true), {
          fileUrl: (img) => `/api/images/${img.id}/file`,
          title: (img) => `${esc(img.category || 'Image')}${img.tooth ? ` · tooth/area ${esc(img.tooth)}` : ''}`,
          who: () => `${esc(fullName(d.patient))} (${esc(d.patient.file_no)})`, canEdit: false, canDelete: can('images.delete'), noun: 'image', remove: (img) => api('DELETE', `/api/images/${img.id}`),
        });
      };
    }

    // Patient history: a read-only panel over the visit, so the dentist can look back and close it to carry on (nothing on the visit is lost)
    function openHistory() {
      closeHistory();
      const p = d.patient;
      const tabs = [['visits', 'Past visits'], can('notes.read') && ['notes', "Doctor's notes"], can('images.read') && ['photos', 'Photos & X-rays'], can('records.read') && ['records', 'Old records']].filter(Boolean);
      const dr = document.createElement('div');
      dr.className = 'history-drawer';
      dr.innerHTML = `<div class="hd-scrim" data-hclose></div><aside class="hd-panel" role="dialog" aria-label="Patient history">
        <div class="hd-head"><div><h2>📂 ${esc(fullName(p))}'s history</h2><div class="small muted">${esc(p.file_no)} · read only: this visit stays open behind</div></div>
          <button class="btn primary" data-hclose>← Back to visit</button></div>
        ${medAlert(p)}
        <div class="tabs hd-tabs">${tabs.map(([k, l], i) => `<button class="tab${i ? '' : ' active'}" data-htab="${k}">${l}</button>`).join('')}</div>
        <div class="hd-body" id="hd-body"><div class="empty">Loading…</div></div>
        <div class="hd-foot"><a class="small" href="#/patients/${p.id}" target="_blank" rel="noopener">Open the full patient file in a new tab ↗</a></div></aside>`;
      document.body.appendChild(dr);
      const body = $('#hd-body', dr);
      const thumbs = (list, attr) => list.map((x, i) => `<div class="mini-thumb" data-${attr}="${i}" title="${esc(x.category || '')}">${x.mime === 'application/pdf' ? 'PDF' : `<img loading="lazy" src="${attr === 'rec' ? `/api/records/${x.id}/file` : `/api/images/${x.id}/file`}" alt="">`}</div>`).join('');
      const imgView = { fileUrl: (x) => `/api/images/${x.id}/file`, title: (x) => `${esc(x.category || 'Image')}${x.tooth ? ` · tooth/area ${esc(x.tooth)}` : ''}`, who: () => `${esc(fullName(p))} (${esc(p.file_no)})`, canEdit: false, canDelete: false, noun: 'image' };
      const recView = { ...imgView, fileUrl: (x) => `/api/records/${x.id}/file`, title: (x) => `${esc(x.category || 'Old record')}${x.record_date ? ` · ${fmtDate(x.record_date)}` : ''}`, noun: 'record page' };
      let shown = {};   // lists the open tab's thumbnails belong to
      const firstNote = (what) => `<div class="empty">${what}${p.record_count && can('records.read') ? `<br><span class="small">There ${p.record_count > 1 ? `are <b>${p.record_count}</b> old paper record pages` : 'is <b>1</b> old paper record page'}: see <b>Old records</b>.</span>` : ''}</div>`;
      async function show(tab) {
        body.innerHTML = '<div class="empty">Loading…</div>'; shown = {};
        try {
          if (tab === 'visits') {
            const t = await api('GET', `/api/patients/${p.id}/timeline`);
            const past = t.entries.filter((e) => e.visit && (!e.appointment || e.appointment.id !== apptId));
            body.innerHTML = past.map((e, i) => {
              const v = e.visit; shown['v' + i] = v.images;
              const rows = [['Complaint', v.complaint], ['Examination', v.examination], ['Investigations', v.investigations], ['Diagnosis', v.diagnosis], ['Treatment plan', v.treatment_plan], ['Treatment', v.treatment], ['Medication', v.medicine], ['Billing', v.billing], ['Next appointment', v.notes], ['Patient notes', v.patient_notes]].filter(([, x]) => x);
              return `<div class="hd-visit"><div class="hd-visit-h"><b>${fmtDate(v.visit_date)}</b>${v.dentist_name ? ` <span class="small muted">· ${esc(v.dentist_name)}</span>` : ''}</div>
                ${rows.length ? `<dl class="details">${rows.map(([l, x]) => `<dt>${l}</dt><dd>${esc(x)}</dd>`).join('')}</dl>` : '<div class="small muted">No notes were written for this visit.</div>'}
                ${v.charges && v.charges.length ? `<div class="visit-pay">${v.charges.map((c) => `<span class="chg${c.billed_to === 'insurance' ? ' ins' : ''}">🦷 ${costText(c)}</span>`).join('')}</div>` : ''}
                ${v.images.length ? `<div class="visit-photos" data-set="v${i}">${thumbs(v.images, 'img')}</div>` : ''}</div>`;
            }).join('') || firstNote("No earlier visits. This is the patient's first visit at the clinic.");
          } else if (tab === 'notes') {
            const ns = await api('GET', `/api/patients/${p.id}/notes`);
            body.innerHTML = ns.map((n) => `<div class="note${n.pinned ? ' pinned' : ''}"><div class="small muted">${n.pinned ? '📌 ' : ''}${esc(n.author_name || '')} · ${fmtDateTime(n.created_at)}</div><div class="pre">${esc(n.body)}</div></div>`).join('')
              || '<div class="empty">No doctor\'s notes about this patient yet.</div>';
          } else if (tab === 'photos') {
            const imgs = await api('GET', `/api/patients/${p.id}/images`); shown.all = imgs;
            body.innerHTML = imgs.length ? `<div class="visit-photos hd-grid" data-set="all">${thumbs(imgs, 'img')}</div>` : '<div class="empty">No photos or X-rays yet.</div>';
          } else if (tab === 'records') {
            const recs = await api('GET', `/api/records?patient_id=${p.id}`); shown.rec = recs;
            body.innerHTML = recs.length ? `<div class="visit-photos hd-grid" data-set="rec">${thumbs(recs, 'rec')}</div>`
              : '<div class="empty">No old paper records for this patient.<br><span class="small">Scanned paper files appear here once an administrator uploads and links them on the <b>Old records</b> page.</span></div>';
          }
        } catch (x) { body.innerHTML = `<div class="empty">${esc(x.message)}</div>`; }
      }
      dr.onclick = (e) => {
        if (e.target.closest('[data-hclose]')) return closeHistory();
        const tb = e.target.closest('[data-htab]');
        if (tb) { $$('[data-htab]', dr).forEach((b) => b.classList.toggle('active', b === tb)); return show(tb.dataset.htab); }
        const th = e.target.closest('.mini-thumb');
        if (th) { const set = th.parentElement.dataset.set; const rec = set === 'rec'; openLightbox(shown[set], Number(th.dataset[rec ? 'rec' : 'img']), () => {}, rec ? recView : imgView); }
      };
      historyKeys = (e) => { if (e.key === 'Escape' && !$('.lightbox')) closeHistory(); };
      document.addEventListener('keydown', historyKeys);
      show(tabs[0][0]);
    }
    let historyKeys = null;
    function closeHistory() {
      const dr = $('.history-drawer'); if (dr) dr.remove();
      if (historyKeys) { document.removeEventListener('keydown', historyKeys); historyKeys = null; }
    }
    window.addEventListener('hashchange', closeHistory, { once: true });
    main.addEventListener('click', async (e) => {
      if (e.target.closest('#v-hist')) openHistory();
      if (e.target.closest('#v-print')) {
        if (notesDirty && can('visits.write') && !(await saveNotes())) { toast('Save the notes first: they could not be saved.', 'error'); return; }
        let rv = d.visit;
        if (!rv && d.visit_id && !can('visits.read')) { try { rv = await api('GET', `/api/visits/${d.visit_id}/report`); } catch (x) { toast(x.message, 'error'); return; } }
        if (!rv) { toast('There are no notes for this visit yet.', 'error'); return; }
        printVisitReport({ patient: d.patient, visit: rv, appointment: d.appointment, images: d.images || [] });
      }
    });

    // Live updates refresh the header, payment and photos; the notes form is only redrawn when nobody is typing in it
    async function refresh(keepNotes) {
      try { d = await api('GET', `/api/appointments/${apptId}/visit`); }
      catch (x) { main.innerHTML = `<div class="card"><h2>${x.status === 403 ? 'You can\'t open this visit' : 'This visit is no longer available'}</h2><p class="muted">${esc(x.message)}</p><a class="btn" href="#/dashboard">Back to the queue</a></div>`; view.refresh = null; return; }
      renderHead();
      const lockKey = `${started()}/${inChair()}`, lockChanged = notesLocked !== lockKey; notesLocked = lockKey;   // called in or returned: (un)lock the notes
      if ((!keepNotes || lockChanged) && !notesDirty) renderNotes();
      // keep a half-typed payment while other things update
      const pf = $('#v-pay', main); const draft = pf ? formData(pf) : null;
      const cf = $('#v-charge', main); const cdraft = cf && cf.amount.value ? formData(cf) : null;
      renderRight();
      const cf2 = $('#v-charge', main);
      if (cdraft && cf2) { cf2.description.value = cdraft.description; cf2.amount.value = cdraft.amount; }
      const pf2 = $('#v-pay', main);
      if (draft && pf2 && (draft.amount || draft.reference)) for (const [k, v] of Object.entries(draft)) {
        const f = pf2.elements[k]; if (!f) continue;
        if (f instanceof RadioNodeList) [...f].forEach((r) => { r.checked = r.value === v; }); else f.value = v;
      }
    }
    main.addEventListener('click', async (e) => {
      const bm = e.target.closest('[data-bill], [data-billclear]');
      if (bm) {
        const st = bm.dataset.bill || null;
        let note = '';
        if (st) {
          note = prompt(`Mark this visit as "${BILL_LABEL[st]}"?\n\nReason (required)${st === 'already_billed' ? ', e.g. billed on 12 Dec with the braces plan' : ', e.g. review visit, free of charge'}:`, '');
          if (note === null) return;
          if (!note.trim()) { toast(`Write a reason for "${BILL_LABEL[st]}".`, 'error'); return; }
        }
        try { await api('PUT', `/api/appointments/${d.appointment.id}/bill`, { status: st, note }); toast(st ? `Marked as "${BILL_LABEL[st]}".` : 'Cleared.', 'success'); await refresh(true); }
        catch (x) { toast(x.message, 'error'); }
        return;
      }
      if (e.target.closest('#v-remind')) return reminderModal({ patient: d.patient, apptId, onSaved: () => refresh(true) });
      if (e.target.closest('[data-vlimit]')) {
        const v = await askVisitLimit({ name: fullName(d.patient), provider: d.patient.insurance_provider, current_cents: d.appointment.visit_limit_cents, current_hidden: d.appointment.visit_limit_hidden, last_cents: d.patient.insurance_limit_cents });
        if (v === null) return;
        try { await api('PUT', `/api/appointments/${d.appointment.id}`, { insurance_limit: v }); toast('Insurance limit saved.', 'success'); await refresh(true); }
        catch (x) { toast(x.message, 'error'); }
        return;
      }
      const b = e.target.closest('[data-status]');
      if (!b || !b.closest('#v-head')) return;
      const to = b.dataset.status;
      let extra = {};
      if (to === 'approval') {
        const nf = $('#v-notes', main), el = nf && nf.elements;
        const mode = b.dataset.mode === 'later' ? 'later' : 'today';
        const out = await askApprovalSend(d, el ? el.treatment_plan.value : (d.visit && d.visit.treatment_plan) || '', el ? el.billing.value : (d.visit && d.visit.billing) || '', mode);
        if (!out) return;
        if (el) { el.treatment_plan.value = out.plan; el.billing.value = out.billing; notesDirty = true; }
        if (!(await saveNotes())) { toast('Save the notes first: they could not be saved.', 'error'); return; }
        extra = { approval_request: out.note, approval_mode: mode };
      }
      if (to === 'waiting' && d.appointment.status === 'payment') {
        const why = prompt(`Return ${fullName(d.patient)} to the dentist to correct a mistake?\n\nWhat needs correcting (required), e.g. "wrong tooth in treatment done", "cost entered twice":`, '');
        if (why === null) return;
        if (!why.trim()) { toast('Write what needs correcting.', 'error'); return; }
        extra = { return_note: why.trim() };
      }
      if (to === 'waiting' && d.appointment.status === 'approval') {
        const out = await askApprovalOutcome(d);
        if (!out) return;
        extra = out;
      }
      if (to === 'done' && d.appointment.status === 'approval') {   // approval another day: the desk ends the visit
        const note = prompt(`End ${fullName(d.patient)}'s visit? The insurance approval will be done another day and the patient comes back once it is approved.\n\nNote (optional), e.g. "requested from AAR, call patient on Monday":`, '');
        if (note === null) return;
        extra = { approval_reply: note.trim() };
      }
      if (to === 'no_show' && !confirm(`Mark this appointment as missed?\n\n${fullName(d.patient)} will be red-listed: their next booking will need a dentist's approval.`)) return;
      if (to === 'payment') {
        if (!(await saveNotes())) { toast('Save the notes first: they could not be saved.', 'error'); return; }
        if (!d.patient.payer_type) { toast('First choose how this patient pays (insurance or cash / other) under Bill & payment.', 'error'); return; }
        if (!insured(d.patient) && !d.charges.length && !(d.bill && d.bill.status)) {   // cash patients: the cost (or "already billed" / "no bill") must be in first
          toast('Enter the treatment cost first, or choose "Already billed" or "No bill": a cash patient can only go to the secretary once the bill is set.', 'error');
          const c = $('#v-charge', main); if (c) { c.classList.remove('hidden'); c.scrollIntoView({ block: 'center' }); c.amount.focus(); }
          return;
        }
      }
      if (to === 'done' && can('payments.read') && !d.payments.length) {
        const bal = d.account ? d.account.balance_cents : 0;
        const msg = bal > 0 ? `No payment was recorded today. The patient still owes ${fmtMoney(bal)}.\nFinish anyway?`
          : !d.charges.length && !(d.bill && d.bill.status) ? (insured(d.patient) ? 'No insurance to be billed has been entered for this visit. Finish anyway?' : 'No treatment cost or payment has been recorded for this visit. Finish anyway?') : null;
        if (msg && !confirm(msg)) return;
      }
      b.disabled = true;
      try {
        await api('PUT', `/api/appointments/${apptId}`, { status: b.dataset.status, ...extra });
        if (to === 'approval') toast('Sent to the secretary for insurance approval. You will be alerted when the patient is sent back.', 'success');
        if (extra.return_note) toast('Sent back to the dentist to correct. They have been alerted.', 'success');
        if (extra.approval_status) toast('Sent back to the dentist with the outcome. They have been alerted.', 'success');
        if (to === 'payment') toast('Sent to the front desk for payment.', 'success');
        if (to === 'done') toast('Visit ended. Everything is saved in the patient record.', 'success');
        await refresh(true);
      } catch (x) { toast(x.message, 'error'); b.disabled = false; }
    });

    [staff] = await Promise.all([getStaff(), can('payments.read') ? getPaySettings() : null]);
    await refresh(false);
    view.live = ['appointment', 'visit', 'payment', 'charge', 'image', 'patient', 'payment-options', 'reminder'];
    view.filter = (ev) => ev.type === 'payment-options' || ev.id === apptId || ev.patient_id === (d && d.patient.id);
    view.handlesDirty = true;   // refresh payments/photos even while the dentist is typing notes
    view.refresh = () => refresh(false);
  }

  // ------------------------------------------------------------------ payments
  async function getPaySettings() {
    if (!state.pay) state.pay = await api('GET', '/api/payment-settings');
    return state.pay;
  }
  const fmtMoney = (cents) => `${state.pay && state.pay.currency ? `${state.pay.currency} ` : ''}${(cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // Record a new payment (patient given or picked), or correct an existing one (admin)
  async function paymentModal({ patient = null, payment = null, balance = 0, onSaved }) {
    const ps = await getPaySettings();
    const dentists = (await getStaff()).filter((x) => x.role === 'dentist');
    if (payment && payment.paid_dentist_id && !dentists.some((x) => x.id === payment.paid_dentist_id)) dentists.push({ id: payment.paid_dentist_id, full_name: payment.dentist_name });
    const dentistField = payment && payment.visit_id
      ? `<div class="field"><span>Dentist</span><div class="small" style="padding:9px 0">${esc(payment.dentist_name || 'No dentist')} <span class="muted">(from the visit)</span></div></div>`
      : `<label class="field"><span>Dentist (whose work this pays for)</span><select name="dentist_id">
          ${payment ? '' : '<option value="">Dentist of their last visit</option>'}
          ${dentists.map((x) => `<option value="${x.id}" ${payment && payment.paid_dentist_id === x.id ? 'selected' : ''}>${esc(x.full_name)}</option>`).join('')}
          <option value="none" ${payment && !payment.paid_dentist_id ? 'selected' : ''}>No dentist</option></select></label>`;
    const fixed = patient || (payment && { id: payment.patient_id, first_name: payment.first_name, last_name: payment.last_name, file_no: payment.file_no });
    // Hidden options stay selectable only on a payment that already uses them
    const methods = ps.methods.filter((m) => m.active || (payment && m.id === payment.method_id));
    const form = openModal({
      title: payment ? 'Correct payment' : 'Record a payment', submitLabel: payment ? 'Save correction' : 'Save payment',
      body: `<input type="hidden" name="patient_id" value="${fixed ? fixed.id : ''}">
        <div style="margin-bottom:12px">${fixed
          ? `<div class="picked"><span><b>${esc(fullName(fixed))}</b> <span class="small muted">${esc(fixed.file_no || '')}</span></span></div>`
          : `<label class="field"><span class="req">Patient</span><input id="pp-q" type="search" placeholder="Type name, phone or file number…" autocomplete="off"></label>
             <div id="pp-picked"></div><div id="pp-res" class="picker-results hidden"></div>`}</div>
        ${!payment && balance > 0 ? `<p class="owe-chip" style="margin:0 0 12px">Balance remaining: ${fmtMoney(balance)}. Part payments are fine.</p>` : ''}
        <div class="form-grid">
          <label class="field"><span class="req">Amount paid${ps.currency ? ` (${esc(ps.currency)})` : ''}</span>
            <input name="amount" required inputmode="decimal" placeholder="e.g. 1500" value="${payment ? (payment.amount_cents / 100).toFixed(2) : ''}"><small class="muted">Type 0 if nothing was paid</small></label>
          ${fld('paid_on', 'Date paid', payment ? payment.paid_on : today(), { type: 'date', req: true, max: today() })}
          <div class="full"><div class="lbl req">Paid by</div><div class="pay-options">${methods.map((m, i) => `<label class="chip-radio">
            <input type="radio" name="method_id" value="${m.id}" required ${(payment ? m.id === payment.method_id : i === 0) ? 'checked' : ''}><span>${esc(m.name)}</span></label>`).join('')
            || '<span class="small muted">No payment options are set up. An administrator can add them on the Payments page.</span>'}</div></div>
          ${fld('description', 'For (treatment / service)', payment?.description, { placeholder: 'e.g. Filling 36, consultation, cleaning' })}
          ${fld('reference', 'Receipt / transaction no.', payment?.reference, { placeholder: 'optional' })}
          ${ZERO_WHY}
          ${dentistField}
        </div>`,
      onSubmit: async (d) => {
        if (!d.patient_id) throw new Error('Choose a patient first.');
        if (payment) await api('PUT', `/api/payments/${payment.id}`, d);
        else await api('POST', '/api/payments', d);
        toast(payment ? 'Payment corrected.' : 'Payment recorded.', 'success');
        if (onSaved) await onSaved();
      },
    });
    zeroPayWire(form, payment && payment.amount_cents === 0);
    if (fixed) return;
    const q = $('#pp-q', form), res = $('#pp-res', form);
    q.addEventListener('input', debounce(async () => {
      const term = q.value.trim();
      if (!term) { res.classList.add('hidden'); return; }
      try {
        const list = await api('GET', `/api/patients?q=${encodeURIComponent(term)}&limit=15`);
        res.classList.remove('hidden');
        res.innerHTML = list.map((p) => `<button type="button" data-pid="${p.id}" data-name="${esc(fullName(p))}" data-file="${esc(p.file_no)}"><b>${esc(fullName(p))}</b>
          <span class="small muted">${esc(p.file_no)} · ${esc(p.phone || 'no phone')}</span></button>`).join('') || '<div class="small muted" style="padding:8px">No match.</div>';
      } catch (x) { toast(x.message, 'error'); }
    }, 200));
    res.onclick = (e) => {
      const b = e.target.closest('[data-pid]'); if (!b) return;
      $('[name=patient_id]', form).value = b.dataset.pid;
      $('#pp-picked', form).innerHTML = `<div class="picked" style="margin-top:8px"><span><b>${esc(b.dataset.name)}</b> <span class="small muted">${esc(b.dataset.file)}</span></span><span class="small">✓ selected</span></div>`;
      res.classList.add('hidden'); q.value = '';
    };
  }

  // Add or correct a treatment cost (dentist / admin only)
  async function chargeModal({ patient = null, charge = null, onSaved }) {
    const ps = await getPaySettings();
    const who = patient || { first_name: charge.first_name, last_name: charge.last_name, file_no: charge.file_no };
    const form = openModal({
      title: charge ? 'Correct treatment cost' : 'Add a treatment cost', submitLabel: 'Save cost',
      body: `<div class="picked" style="margin-bottom:12px"><span><b>${esc(fullName(who))}</b> <span class="small muted">${esc(who.file_no || '')}</span></span></div>
        <div class="form-grid">
          ${fld('description', 'Treatment / service', charge?.description, { req: true, full: true, placeholder: 'e.g. Braces (full treatment), crown 21' })}
          <label class="field"><span class="req">Amount${ps.currency ? ` (${esc(ps.currency)})` : ''}</span>
            <input name="amount" required inputmode="decimal" placeholder="e.g. 60000" value="${charge ? (charge.amount_cents / 100).toFixed(2) : ''}"></label>
          ${!charge && insured(patient) ? `<label class="field"><span>Who pays</span><select name="billed_to">
            <option value="insurance">🛡 To be paid by ${esc(patient.insurance_provider || 'insurance')}</option><option value="patient">Patient pays</option></select></label>` : ''}
          ${(!charge && insured(patient)) || (charge && charge.billed_to === 'insurance') ? fld('claim_ref', 'Claim / approval no.', charge?.claim_ref, { placeholder: 'optional' }) : ''}
        </div>
        <p class="small muted">The patient can pay this in parts; each payment lowers the balance.</p>
        ${charge ? '<button type="button" class="link-btn danger-text" id="c-del">Delete this cost</button>' : ''}`,
      onSubmit: async (d) => {
        if (charge) await api('PUT', `/api/charges/${charge.id}`, d);
        else await api('POST', '/api/charges', { ...d, patient_id: patient.id });
        toast('Treatment cost saved.', 'success');
        if (onSaved) await onSaved();
      },
    });
    const del = $('#c-del', form);
    if (del) del.onclick = async () => {
      if (!confirm(`Delete the cost of ${fmtMoney(charge.amount_cents)} for "${charge.description}"?`)) return;
      try { await api('DELETE', `/api/charges/${charge.id}`); closeModal(); toast('Cost deleted.'); if (onSaved) await onSaved(); }
      catch (x) { toast(x.message, 'error'); }
    };
  }

  function paymentsTable(list, showPatient) {
    if (!list.length) return '<div class="empty">No payments.</div>';
    const ed = can('payments.edit');   // only the payment master corrects or deletes payments
    return `<div class="table-wrap"><table class="table"><thead><tr><th>Date</th>${showPatient ? '<th>Patient</th>' : ''}<th class="num">Amount</th><th>Paid by</th><th>Dentist</th>
      <th class="hide-sm">For</th><th class="hide-sm">Receipt / ref.</th><th class="hide-sm">Received by</th>${ed ? '<th></th>' : ''}</tr></thead><tbody>
      ${list.map((y) => `<tr><td class="nowrap">${fmtDate(y.paid_on)}</td>
        ${showPatient ? `<td><a href="#/patients/${y.patient_id}"><b>${esc(fullName(y))}</b></a> <span class="small muted nowrap">${esc(y.file_no)}</span></td>` : ''}
        <td class="num nowrap"><b>${fmtMoney(y.amount_cents)}</b></td><td><span class="badge">${esc(y.method_name)}</span></td>
        <td class="small nowrap">${y.dentist_name ? esc(y.dentist_name) : '<span class="muted">—</span>'}</td>
        <td class="hide-sm">${esc(y.description || '—')}</td><td class="small hide-sm">${esc(y.reference || '—')}</td><td class="small hide-sm">${esc(y.received_by_name || '—')}</td>
        ${ed ? `<td class="nowrap"><button class="btn sm" data-yedit="${y.id}">Correct</button> <button class="btn sm danger" data-ydel="${y.id}">✕</button></td>` : ''}</tr>`).join('')}
      </tbody></table></div>`;
  }
  async function paymentsTableClick(e, list, reload) {
    const ed = e.target.closest('[data-yedit]');
    if (ed) paymentModal({ payment: list.find((y) => y.id === Number(ed.dataset.yedit)), onSaved: reload });
    const del = e.target.closest('[data-ydel]');
    if (del) {
      const y = list.find((x) => x.id === Number(del.dataset.ydel));
      if (!confirm(`Delete the payment of ${fmtMoney(y.amount_cents)} from ${fullName(y)} on ${fmtDate(y.paid_on)}?\nThis is recorded in the activity log.`)) return;
      try { await api('DELETE', `/api/payments/${y.id}`); toast('Payment deleted.'); await reload(); } catch (x) { toast(x.message, 'error'); }
    }
  }
  const totalsHtml = (r, label) => `<div class="pay-totals"><div class="stat"><div class="v">${fmtMoney(r.total_cents)}</div><div class="l">${esc(label)} · ${r.payments.length} payment${r.payments.length === 1 ? '' : 's'}</div></div>
    ${r.by_method.map((m) => `<div class="stat small-stat"><div class="v">${fmtMoney(m.cents)}</div><div class="l">${esc(m.name)}</div></div>`).join('')}</div>`;

  // ---- main menu: Payments page (+ editable payment options for the admin)
  async function viewPayments(main, m, view) {
    const range = state.payRange || (state.payRange = { from: today(), to: today() });
    const monthStart = () => `${today().slice(0, 8)}01`;
    main.innerHTML = `<div class="page-head"><div><h1>Payments</h1><div class="muted">Money received from patients. Payments are entered on the patient's visit.</div></div>${can('payments.edit') ? '<div class="actions"><button class="btn primary" id="y-new">+ Record a payment</button></div>' : ''}</div>
      <div class="card"><div class="card-head" style="justify-content:flex-start;flex-wrap:wrap">
        <label class="small muted">From <input type="date" id="y-from" style="width:auto"></label>
        <label class="small muted">to <input type="date" id="y-to" style="width:auto"></label>
        <button class="btn sm" data-range="today">Today</button><button class="btn sm" data-range="yesterday">Yesterday</button>
        <button class="btn sm" data-range="month">This month</button></div>
        <div id="ytotals"></div><div id="ydent"></div><div id="ylist"></div></div>
      <div class="card"><div class="card-head"><h2>Balances still owed</h2></div><div id="ybal"></div></div>
      <div class="card"><div class="card-head"><h2>🛡 Insurance already billed (not yet paid)</h2>${can('claims.manage') ? '<a class="btn sm" href="#/claims">Manage claims →</a>' : ''}</div>
        <p class="small muted" style="margin-top:0">Amounts insurance companies still have to pay. They are not owed by the patients and are not in the totals above${can('claims.manage') ? '; mark them as cleared or rejected on the Insurance claims page' : '; the administrator clears them when the insurer pays'}.</p>
        <div id="yins"></div></div>
      ${can('payments.options') ? `<div class="card" id="y-options"><div class="card-head"><h2>Payment options</h2></div>
        <p class="small muted" style="margin-top:0">These are the choices shown under <b>Paid by</b> when a payment is recorded.
          Renaming an option also renames it on past payments. An option that has been used can't be deleted, but you can hide it.</p>
        <div id="y-methods"></div>
        <form id="y-add-method" style="display:flex;gap:8px;margin-top:12px;max-width:480px">
          <input name="name" placeholder="New option, e.g. M-Pesa, Visa…" required maxlength="60"><button class="btn primary">Add option</button></form>
        <form id="y-currency" style="display:flex;gap:8px;align-items:end;margin-top:18px;max-width:480px">
          <label class="field" style="flex:1"><span>Currency shown before amounts</span><input name="currency" maxlength="10" placeholder="e.g. KES, USD, $, €"></label>
          <button class="btn">Save currency</button></form></div>` : ''}`;
    let list = []; let all = []; let byDentist = []; let lastLabel = '';
    if (state.payDentist === undefined) state.payDentist = null;   // null: all dentists; a dentist's id; or 'none'
    const dkey = (id) => (id ? String(id) : 'none');
    function showPayments(label) {
      const f = state.payDentist;
      list = f ? all.filter((y) => dkey(y.paid_dentist_id) === f) : all;
      const byMethod = {};
      for (const y of list) byMethod[y.method_name] = (byMethod[y.method_name] || 0) + y.amount_cents;
      const picked = f && byDentist.find((d) => dkey(d.id) === f);
      $('#ytotals', main).innerHTML = totalsHtml({ payments: list, total_cents: list.reduce((t, y) => t + y.amount_cents, 0),
        by_method: Object.entries(byMethod).map(([name, cents]) => ({ name, cents })).sort((a, b) => b.cents - a.cents) },
        picked ? `${label} · ${picked.name}` : label);
      $('#ydent', main).innerHTML = byDentist.length ? `<div class="lbl" style="margin:-4px 0 6px">By dentist <span class="small muted">· click one to see only their payments</span></div>
        <div class="dent-tiles">${byDentist.map((d) => `<button type="button" class="dent-tile${f === dkey(d.id) ? ' on' : ''}" data-dent="${dkey(d.id)}">
          <span class="v">${fmtMoney(d.cents)}</span><span class="l">${esc(d.name)} · ${d.count} payment${d.count === 1 ? '' : 's'}</span></button>`).join('')}
          ${f ? '<button type="button" class="btn sm" data-dent="">Show all dentists</button>' : ''}</div>` : '';
      $('#ylist', main).innerHTML = paymentsTable(list, true);
    }
    async function load() {
      const ps = await getPaySettings();
      $('#y-from', main).value = range.from; $('#y-to', main).value = range.to;
      const r = await api('GET', `/api/payments?from=${range.from}&to=${range.to}`);
      all = r.payments; byDentist = r.by_dentist || [];
      const label = range.from === range.to ? (range.from === today() ? 'Received today' : `Received on ${fmtDate(range.from)}`) : `Received ${fmtDate(range.from)} – ${fmtDate(range.to)}`;
      if (state.payDentist && !byDentist.some((d) => dkey(d.id) === state.payDentist)) state.payDentist = null;
      showPayments(label); lastLabel = label;
      const bals = await api('GET', '/api/balances');
      $('#ybal', main).innerHTML = bals.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Patient</th><th>Phone</th><th class="num hide-sm">Total cost</th><th class="num hide-sm">Paid</th><th class="num">Balance</th><th class="hide-sm">Last paid</th></tr></thead><tbody>
        ${bals.map((b) => `<tr><td><a href="#/patients/${b.id}"><b>${esc(fullName(b))}</b></a> <span class="small muted nowrap">${esc(b.file_no)}</span></td>
          <td class="nowrap">${b.phone ? `<a href="tel:${esc(b.phone.replace(/[^\d+]/g, ''))}">${esc(b.phone)}</a>` : '—'}</td><td class="num nowrap hide-sm">${fmtMoney(b.charged_cents)}</td><td class="num nowrap hide-sm">${fmtMoney(b.paid_cents)}</td>
          <td class="num nowrap owe-text"><b>${fmtMoney(b.balance_cents)}</b></td><td class="nowrap hide-sm">${fmtDate(b.last_paid)}</td></tr>`).join('')}</tbody></table></div>
        <p class="small muted">Total owed: <b>${fmtMoney(bals.reduce((s, b) => s + b.balance_cents, 0))}</b> by ${bals.length} patient${bals.length === 1 ? '' : 's'}.</p>`
        : '<div class="empty">Nobody owes anything. 🎉</div>';
      const due = await api('GET', '/api/insurance-due');
      const days = (x) => Math.max(0, Math.round((new Date(`${today()}T00:00`) - new Date(`${x}T00:00`)) / 864e5));
      $('#yins', main).innerHTML = due.claims.length ? `
        <div class="pay-totals">${due.by_insurer.map((b) => `<div class="stat small-stat"><div class="v">${fmtMoney(b.cents)}</div><div class="l">${esc(b.name)}</div></div>`).join('')}</div>
        <div class="table-wrap"><table class="table"><thead><tr><th>Patient</th><th>Insurer</th><th class="hide-sm">Treatment</th><th class="num">Amount</th><th class="hide-sm">Billed on</th><th>Billed for</th></tr></thead><tbody>
        ${due.claims.map((c) => `<tr><td><a href="#/patients/${c.patient_id}"><b>${esc(fullName(c))}</b></a> <span class="small muted nowrap">${esc(c.file_no)}</span></td>
          <td>${esc(c.insurer || 'Insurance')}${c.claim_ref ? ` <span class="small muted">· ${esc(c.claim_ref)}</span>` : ''}</td><td class="hide-sm">${esc(c.description)}</td>
          <td class="num nowrap"><b>${fmtMoney(c.amount_cents)}</b></td><td class="nowrap hide-sm">${fmtDate(c.charged_on)}</td>
          <td class="nowrap"><span class="${days(c.charged_on) > 30 ? 'owe-text' : ''}">${days(c.charged_on)} day${days(c.charged_on) === 1 ? '' : 's'}</span></td></tr>`).join('')}</tbody></table></div>
        <p class="small muted">Total already billed, not yet paid: <b>${fmtMoney(due.total_cents)}</b> in ${due.claims.length} claim${due.claims.length === 1 ? '' : 's'}.</p>`
        : '<div class="empty">Nothing already billed is waiting for payment.</div>';
      if (can('payments.options')) {
        $('#y-methods', main).innerHTML = `<table class="table"><thead><tr><th>Option</th><th>Shown?</th><th>Used</th><th></th></tr></thead><tbody>
          ${ps.methods.map((x, i) => `<tr><td><b>${esc(x.name)}</b></td>
            <td>${x.active ? '<span class="badge done">Shown</span>' : '<span class="badge cancelled">Hidden</span>'}</td>
            <td class="small">${x.used} payment${x.used === 1 ? '' : 's'}</td>
            <td class="nowrap"><button class="btn sm" data-mup="${x.id}" ${i === 0 ? 'disabled' : ''} title="Move up">↑</button>
              <button class="btn sm" data-mdown="${x.id}" ${i === ps.methods.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
              <button class="btn sm" data-mrename="${x.id}">Rename</button>
              <button class="btn sm" data-mtoggle="${x.id}">${x.active ? 'Hide' : 'Show'}</button>
              ${x.used ? '' : `<button class="btn sm danger" data-mdel="${x.id}">Delete</button>`}</td></tr>`).join('')}</tbody></table>`;
        const cur = $('#y-currency [name=currency]', main);
        if (document.activeElement !== cur) cur.value = ps.currency || '';
      }
    }
    const reload = () => load().catch((x) => toast(x.message, 'error'));
    const setRange = (from, to) => { range.from = from; range.to = to < from ? from : to; reload(); };
    $('#y-from', main).onchange = (e) => e.target.value && setRange(e.target.value, range.to);
    $('#y-to', main).onchange = (e) => e.target.value && setRange(range.from, e.target.value);
    main.addEventListener('click', async (e) => {
      const rb = e.target.closest('[data-range]');
      if (rb) {
        const k = rb.dataset.range;
        if (k === 'today') setRange(today(), today());
        if (k === 'yesterday') { const y = addDays(today(), -1); setRange(y, y); }
        if (k === 'month') setRange(monthStart(), today());
        return;
      }
      const dt = e.target.closest('[data-dent]');
      if (dt) { state.payDentist = dt.dataset.dent && dt.dataset.dent !== state.payDentist ? dt.dataset.dent : null; showPayments(lastLabel); return; }
      if (e.target.closest('#ylist')) return paymentsTableClick(e, list, load);
      if (e.target.closest('#y-new')) return paymentModal({ onSaved: load });   // the payment master adds a payment for any patient
      const methods = state.pay ? state.pay.methods : [];
      const pick = (attr) => { const b = e.target.closest(`[${attr}]`); return b && methods.find((x) => x.id === Number(b.getAttribute(attr))); };
      const save = async (id, body) => { state.pay = null; await api('PUT', `/api/payment-methods/${id}`, body); await load(); };
      try {
        const up = pick('data-mup'), down = pick('data-mdown'), ren = pick('data-mrename'), tog = pick('data-mtoggle'), del = pick('data-mdel');
        if (up || down) {   // swap positions with the neighbour, then renumber all
          const arr = [...methods]; const i = arr.indexOf(up || down); const j = up ? i - 1 : i + 1;
          [arr[i], arr[j]] = [arr[j], arr[i]];
          state.pay = null;
          for (let k = 0; k < arr.length; k++) if (arr[k].sort !== k) await api('PUT', `/api/payment-methods/${arr[k].id}`, { sort: k });
          await load();
        }
        if (ren) {
          const name = prompt(`Rename "${ren.name}" to:`, ren.name);
          if (name && name.trim() && name.trim() !== ren.name) { await save(ren.id, { name: name.trim() }); toast('Option renamed.', 'success'); }
        }
        if (tog) await save(tog.id, { active: !tog.active });
        if (del && confirm(`Delete the payment option "${del.name}"?`)) { state.pay = null; await api('DELETE', `/api/payment-methods/${del.id}`); await load(); }
      } catch (x) { toast(x.message, 'error'); state.pay = null; reload(); }
    });
    if (can('payments.options')) {
      const addF = $('#y-add-method', main);
      addF.onsubmit = async (e) => {
        e.preventDefault();
        try { state.pay = null; await api('POST', '/api/payment-methods', { name: addF.name.value }); addF.reset(); toast('Option added.', 'success'); await load(); }
        catch (x) { toast(x.message, 'error'); }
      };
      const curF = $('#y-currency', main);
      curF.onsubmit = async (e) => {
        e.preventDefault();
        try { state.pay = null; await api('PUT', '/api/payment-settings', { currency: curF.currency.value }); toast('Currency saved.', 'success'); await load(); }
        catch (x) { toast(x.message, 'error'); }
      };
    }
    view.live = ['payment', 'charge', 'payment-options', 'patient'];
    view.refresh = load;
    await load();
  }

  // ---- main menu: Insurance claims. Amounts billed to insurers wait here until the insurer pays (Cleared);
  // a refused claim (Rejected) moves onto the patient's own bill.
  async function viewClaims(main, m, view) {
    let status = state.claimTab || 'pending'; let insurer = ''; let data = null;
    main.innerHTML = `<div class="page-head"><div><h1>Insurance claims</h1><div class="muted">Amounts billed to insurance companies show as <b>Already billed</b> everywhere until you click <b>✓ Cleared</b> here when the insurer pays; then they show as <b>Already paid</b>.</div></div></div>
      <div class="tabs" id="cl-tabs"></div><div id="cl-body"></div>`;
    const LABEL = { pending: 'Already billed', cleared: 'Already paid', rejected: 'Rejected' };
    const days = (d) => Math.max(0, Math.round((new Date(`${today()}T00:00`) - new Date(`${d}T00:00`)) / 864e5));
    async function load() {
      await getPaySettings();
      data = await api('GET', `/api/claims?status=${status}`);
      const cnt = data.counts;
      $('#cl-tabs', main).innerHTML = Object.entries(LABEL).map(([k, l]) => `<a href="javascript:void 0" data-tab="${k}" class="${k === status ? 'active' : ''}">${l}${cnt[k] ? ` (${cnt[k].n})` : ''}</a>`).join('');
      const list = data.claims.filter((c) => !insurer || (c.insurer || 'Insurance') === insurer);
      const total = list.reduce((t, c) => t + c.amount_cents, 0);
      $('#cl-body', main).innerHTML = `<div class="card">
        <div class="pay-totals"><div class="stat"><div class="v">${fmtMoney(total)}</div><div class="l">${LABEL[status]} · ${list.length} claim${list.length === 1 ? '' : 's'}</div></div>
          ${data.by_insurer.map((x) => `<button type="button" class="stat small-stat ins-filter${insurer === x.name ? ' on' : ''}" data-ins="${esc(x.name)}"><div class="v">${fmtMoney(x.cents)}</div><div class="l">${esc(x.name)}</div></button>`).join('')}</div>
        ${insurer ? `<p class="small">Showing ${esc(insurer)} only. <button class="link-btn" data-ins="">Show all insurers</button></p>` : ''}
        ${list.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Date</th><th>Patient</th><th>Insurer</th><th class="hide-sm">For</th><th class="hide-sm">Claim no.</th><th class="num">Amount</th>
          <th>${status === 'pending' ? 'Billed for' : status === 'cleared' ? 'Paid on' : 'Rejected'}</th>${status === 'pending' ? '<th></th>' : ''}</tr></thead><tbody>
          ${list.map((c) => `<tr><td class="nowrap">${fmtDate(c.charged_on)}</td>
            <td><a href="#/patients/${c.patient_id}"><b>${esc(fullName(c))}</b></a> <span class="small muted nowrap">${esc(c.file_no)}</span>${c.insurance_number ? `<div class="small muted">Member ${esc(c.insurance_number)}</div>` : ''}</td>
            <td>${esc(c.insurer || 'Insurance')}</td><td class="hide-sm">${esc(c.description)}</td><td class="hide-sm small">${esc(c.claim_ref || '—')}</td>
            <td class="num nowrap"><b>${fmtMoney(c.amount_cents)}</b></td>
            <td class="nowrap">${status === 'pending' ? `<span class="${days(c.charged_on) > 30 ? 'owe-text' : ''}">${days(c.charged_on)} day${days(c.charged_on) === 1 ? '' : 's'}</span>`
              : `${fmtDate(c.cleared_on)}${c.cleared_by_name ? ` <span class="small muted">· ${esc(c.cleared_by_name)}</span>` : ''}${c.claim_note ? `<div class="small muted">${esc(c.claim_note)}</div>` : ''}`}</td>
            ${status === 'pending' ? `<td class="nowrap"><button class="btn sm primary" data-clear="${c.id}">✓ Cleared</button> <button class="btn sm" data-reject="${c.id}">Rejected</button></td>` : ''}</tr>`).join('')}
          </tbody></table></div>` : `<div class="empty">${status === 'pending' ? 'Nothing is waiting: every claim billed has been paid. 🎉' : 'Nothing here yet.'}</div>`}</div>`;
    }
    main.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-tab]');
      if (t) { status = state.claimTab = t.dataset.tab; insurer = ''; return load().catch((x) => toast(x.message, 'error')); }
      const f = e.target.closest('[data-ins]');
      if (f) { insurer = insurer === f.dataset.ins ? '' : f.dataset.ins; return load().catch((x) => toast(x.message, 'error')); }
      const cl = e.target.closest('[data-clear]'), rj = e.target.closest('[data-reject]');
      const c = data && data.claims.find((x) => x.id === Number((cl || rj || {}).dataset?.clear || (cl || rj || {}).dataset?.reject));
      if (cl && c) openModal({
        title: 'Insurer has paid', submitLabel: 'Mark as cleared',
        body: `<p><b>${esc(c.insurer || 'Insurance')}</b> paid <b>${fmtMoney(c.amount_cents)}</b> for ${esc(fullName(c))} (${esc(c.description)}).</p>
          <div class="form-grid">${fld('cleared_on', 'Date paid', today(), { type: 'date', req: true, max: today() })}${fld('claim_ref', 'Claim / remittance no.', c.claim_ref, { placeholder: 'optional' })}
          ${fld('note', 'Note', '', { full: true, placeholder: 'optional' })}</div>`,
        onSubmit: async (v) => { await api('POST', `/api/claims/${c.id}/clear`, v); toast('Claim cleared.', 'success'); await load(); },
      });
      if (rj && c) openModal({
        title: 'Insurer refused this claim', submitLabel: 'Move to the patient\'s bill',
        body: `<p>${esc(c.insurer || 'Insurance')} will not pay <b>${fmtMoney(c.amount_cents)}</b> for ${esc(fullName(c))} (${esc(c.description)}).</p>
          <p class="small muted">The amount is added to what the patient owes, so the front desk can collect it from them.</p>
          ${fld('note', 'Reason', '', { full: true, placeholder: 'e.g. Not covered, limit reached' })}`,
        onSubmit: async (v) => { await api('POST', `/api/claims/${c.id}/reject`, v); toast('Moved to the patient\'s bill.', 'success'); await load(); },
      });
    });
    view.live = ['charge', 'patient'];
    view.refresh = load;
    await load();
  }

  // ------------------------------------------------------------------ reminders (every role)
  // How many reminders are due today or overdue, as a badge on the menu
  function updateRemBadge() {
    if (!can('patients.read')) return;
    api('GET', '/api/reminders/due-count').then((r) => {
      const b = $('#rem-n'); if (!b) return;
      b.textContent = r.due; b.classList.toggle('hidden', !r.due);
    }).catch(() => { });
  }
  async function viewReminders(main, m, view) {
    let status = state.remTab || 'due'; let data = null;
    const mayDone = can('appointments.write') || can('visits.write');
    main.innerHTML = `<div class="page-head"><div><h1>Reminders</h1><div class="muted">Patients to contact (recalls, reviews), set by the dentist or the front desk. Mark a reminder <b>done</b> once the patient has been contacted.</div></div>
      ${canRemind() ? '<button class="btn primary" id="rm-new">+ New reminder</button>' : ''}</div>
      <div class="tabs" id="rm-tabs"></div><div id="rm-body"></div>`;
    const LABEL = { due: 'Due now', upcoming: 'Upcoming', done: 'Done' };
    const dayDiff = (dt) => Math.round((new Date(`${dt}T00:00`) - new Date(`${today()}T00:00`)) / 864e5);
    const whenTxt = (r) => { const n = dayDiff(r.due_on); return n === 0 ? '<span class="rem-today">Today</span>' : n < 0 ? `<span class="owe-text">${-n} day${n === -1 ? '' : 's'} overdue</span>` : `in ${n} day${n === 1 ? '' : 's'}`; };
    async function load() {
      data = await api('GET', `/api/reminders?status=${status}`);
      const c = data.counts;
      $('#rm-tabs', main).innerHTML = Object.entries(LABEL).map(([k, l]) => `<a href="javascript:void 0" data-tab="${k}" class="${k === status ? 'active' : ''}">${l}${c[k] ? ` (${c[k]})` : ''}</a>`).join('');
      const list = data.reminders;
      $('#rm-body', main).innerHTML = `<div class="card">${list.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Date</th><th>Patient</th><th>For</th><th class="hide-sm">Set by</th>
        <th>${status === 'done' ? 'Done' : ''}</th></tr></thead><tbody>
        ${list.map((r) => `<tr><td class="nowrap"><b>${fmtDate(r.due_on)}</b>${status !== 'done' ? `<div class="small">${whenTxt(r)}</div>` : ''}</td>
          <td><a href="#/patients/${r.patient_id}"><b>${esc(fullName(r))}</b></a> ${titleTag(r)} <span class="small muted nowrap">${esc(r.file_no)}</span>
            ${r.phone ? `<div class="small"><a class="tel" href="tel:${esc(r.phone.replace(/[^\d+]/g, ''))}">☎ ${esc(r.phone)}</a>${r.alt_phone ? ` <span class="muted">· ${esc(r.alt_phone)}</span>` : ''}</div>` : '<div class="small muted">No phone number</div>'}</td>
          <td>${esc(r.note || '—')}</td>
          <td class="hide-sm small">${esc(r.created_by_name || '—')}${r.visit_at ? `<div class="muted">visit of ${fmtDate(r.visit_at.slice(0, 10))}</div>` : ''}</td>
          <td class="nowrap">${status === 'done' ? `<span class="small">${fmtDateTime(r.done_at)}${r.done_by_name ? ` · ${esc(r.done_by_name)}` : ''}</span>${r.done_note ? `<div class="small muted">${esc(r.done_note)}</div>` : ''}
              ${mayDone ? ` <button class="link-btn" data-rundo="${r.id}">undo</button>` : ''}`
            : `${mayDone ? `<button class="btn sm primary" data-rdone="${r.id}">✓ Done</button>` : ''}
              ${can('appointments.write') ? ` <button class="btn sm" data-rbook="${r.id}">📅 Book</button>` : ''}`}
            ${state.user.role === 'admin' || r.created_by === state.user.id ? ` <button class="btn sm danger" data-rdel="${r.id}" title="Delete this reminder">✕</button>` : ''}</td></tr>`).join('')}
        </tbody></table></div>` : `<div class="empty">${status === 'due' ? 'No reminders due. 🎉' : status === 'upcoming' ? 'No upcoming reminders.' : 'Nothing done yet.'}</div>`}</div>`;
    }
    main.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-tab]');
      if (t) { status = state.remTab = t.dataset.tab; return load().catch((x) => toast(x.message, 'error')); }
      if (e.target.closest('#rm-new')) return reminderModal({ onSaved: load });
      const pick = (attr) => { const b = e.target.closest(`[${attr}]`); return b && data.reminders.find((r) => r.id === Number(b.getAttribute(attr))); };
      const dn = pick('data-rdone'), un = pick('data-rundo'), bk = pick('data-rbook'), dl = pick('data-rdel');
      try {
        if (dn) openModal({
          title: 'Reminder done', submitLabel: 'Mark as done',
          body: `<p style="margin-top:0">${esc(fullName(dn))}${dn.note ? `: ${esc(dn.note)}` : ''}</p>${fld('note', 'Outcome (optional)', '', { placeholder: 'e.g. Called, booked for 12 Jan; no answer, sent SMS' })}`,
          onSubmit: async (v) => { await api('POST', `/api/reminders/${dn.id}/done`, { note: v.note }); toast('Marked as done.', 'success'); await load(); updateRemBadge(); },
        });
        if (un) { await api('POST', `/api/reminders/${un.id}/done`, { undo: true }); toast('Reminder reopened.'); await load(); updateRemBadge(); }
        if (bk) appointmentModal({ patient: { id: bk.patient_id, first_name: bk.first_name, last_name: bk.last_name, file_no: bk.file_no }, onSaved: async () => { toast('Booked. Mark the reminder done when finished.'); } });
        if (dl && confirm(`Delete the reminder for ${fullName(dl)} (${fmtDate(dl.due_on)})?`)) { await api('DELETE', `/api/reminders/${dl.id}`); toast('Reminder deleted.'); await load(); updateRemBadge(); }
      } catch (x) { toast(x.message, 'error'); }
    });
    view.live = ['reminder', 'patient'];
    view.refresh = load;
    await load();
  }

  // ------------------------------------------------------------------ old records archive (main menu)
  const RECORD_TYPES = ['Old patient card', 'Treatment record', 'Old X-ray (photo of film)', 'Medical history form', 'Consent form',
    'Referral letter', 'Lab report', 'Prescription', 'Other'];

  // Chooses who a record belongs to: a registered patient, or just the name written on the paper
  const patientChooserHtml = () => `<input type="hidden" name="patient_id"><div class="pc-chosen"></div>
    <div class="pc-search"><input class="pc-q" type="search" placeholder="Search registered patients: name, phone or file no.…" autocomplete="off">
      <div class="pc-res picker-results hidden"></div>
      <label class="field" style="margin-top:8px"><span>…or, if this person is not registered, the name written on the record</span>
      <input name="patient_name" placeholder="e.g. John Mwangi" maxlength="200"></label></div>`;
  function wirePatientChooser(root, initial) {
    const hidden = $('[name=patient_id]', root), chosen = $('.pc-chosen', root), search = $('.pc-search', root);
    const q = $('.pc-q', root), res = $('.pc-res', root), nameInp = $('[name=patient_name]', root);
    function set(p) {
      hidden.value = p ? p.id : '';
      chosen.innerHTML = p ? `<div class="picked"><span>✓ <b>${esc(fullName(p))}</b> <span class="small muted">${esc(p.file_no || '')}</span></span>
        <button type="button" class="btn sm" data-clear>Change</button></div>` : '';
      search.classList.toggle('hidden', !!p);
      if (p) nameInp.value = '';
    }
    chosen.onclick = (e) => { if (e.target.closest('[data-clear]')) { set(null); q.focus(); } };
    q.addEventListener('input', debounce(async () => {
      const term = q.value.trim();
      if (!term) { res.classList.add('hidden'); return; }
      try {
        const list = await api('GET', `/api/patients?q=${encodeURIComponent(term)}&limit=15`);
        res.classList.remove('hidden');
        res.innerHTML = list.map((p) => `<button type="button" data-pid="${p.id}" data-first="${esc(p.first_name)}" data-last="${esc(p.last_name)}" data-file="${esc(p.file_no)}">
          <b>${esc(fullName(p))}</b> <span class="small muted">${esc(p.file_no)} · ${esc(p.phone || 'no phone')}</span></button>`).join('')
          || '<div class="small muted" style="padding:8px">No registered patient matches. Type the name in the box below instead.</div>';
      } catch (x) { toast(x.message, 'error'); }
    }, 200));
    res.onclick = (e) => {
      const b = e.target.closest('[data-pid]'); if (!b) return;
      set({ id: b.dataset.pid, first_name: b.dataset.first, last_name: b.dataset.last, file_no: b.dataset.file });
      res.classList.add('hidden'); q.value = '';
    };
    set(initial && initial.id ? initial : null);
    if (initial && !initial.id && initial.patient_name) nameInp.value = initial.patient_name;
    return () => ({ patient_id: hidden.value, patient_name: nameInp.value.trim() });
  }
  const recordOwnerName = (r) => (r.patient_id ? fullName(r) : r.patient_name);

  async function viewRecords(main, m, view) {
    const pid = m[1] ? Number(m[1]) : null;
    const patient = pid ? await api('GET', `/api/patients/${pid}`) : null;
    main.innerHTML = `<div class="page-head"><div><h1>🗂 Old records</h1>
        <div class="muted">Scans and photos of patients' old paper files${can('records.write') ? '' : ' (only an administrator can upload)'}.</div></div></div>
      ${patient ? `<div class="filter-banner"><span>Showing the old records of <b>${esc(fullName(patient))}</b> <span class="code small">${esc(patient.file_no)}</span></span>
        <span><a class="btn sm" href="#/patients/${pid}">Open patient file</a> <a class="btn sm" href="#/records">Show all records</a></span></div>` : ''}
      ${can('records.write') ? `<div class="card"><div class="dropzone" id="dz" style="text-align:left">
        <h2 style="margin-bottom:4px">Upload old paper records</h2>
        <div class="small muted">Photograph or scan each page (one picture per page, flat and in good light). Select all the pages of a document at once. They are kept in page order.</div>
        <div class="form-grid" style="margin-top:14px">
          <div class="full"><div class="lbl req">Whose record is it?</div>${patientChooserHtml()}</div>
          ${fld('u-cat', 'Document type', 'Old patient card', { options: RECORD_TYPES })}
          ${fld('u-date', 'Date of the original record', '', { type: 'date', max: today() })}
          ${fld('u-cap', 'Description', '', { full: true, placeholder: 'e.g. Treatment card from previous clinic, 2015–2019' })}
        </div>
        <div class="btns"><button type="button" class="btn primary" id="take">📷 Photograph a page</button>
          <button type="button" class="btn" id="choose">Choose files…</button>
          <span class="small muted" style="align-self:center">or drag the pictures into this box</span></div>
        <input type="file" id="f-take" accept="image/*" capture="environment" hidden>
        <input type="file" id="f-choose" accept="image/*,application/pdf" multiple hidden>
        <div id="u-status"></div></div></div>` : ''}
      <div class="card"><div class="card-head" style="flex-wrap:wrap;justify-content:flex-start">
        ${patient ? '' : '<input id="rq" type="search" placeholder="Search by patient name, file number or description…" style="flex:1;min-width:240px">'}
        <select id="rtype" style="width:auto"><option value="">All document types</option>${RECORD_TYPES.map((t) => `<option>${esc(t)}</option>`).join('')}</select>
        ${patient ? '' : '<label class="check"><input type="checkbox" id="runl"> Only records not linked to a registered patient</label>'}
      </div><div id="rlist"></div></div>`;

    let records = []; let groups = []; const f = { q: '', type: '', unlinked: false };
    const viewer = {
      fileUrl: (r) => `/api/records/${r.id}/file`,
      title: (r) => `${esc(r.category || 'Record')} · ${esc(recordOwnerName(r))}${r.record_date ? ` · dated ${fmtDate(r.record_date)}` : ''}`,
      canEdit: can('records.write'), canDelete: can('records.write'), noun: 'record page',
      editModal: (r, saved) => {
        const form = openModal({
          title: 'Old record details', wide: true,
          body: `<div class="lbl req">Whose record is it?</div>${patientChooserHtml()}
            <div class="form-grid" style="margin-top:12px">${fld('category', 'Document type', r.category, { options: RECORD_TYPES })}
            ${fld('record_date', 'Date of the original record', r.record_date, { type: 'date', max: today() })}
            ${fld('caption', 'Description', r.caption, { full: true })}</div>`,
          onSubmit: async (d) => {
            if (!d.patient_id && !d.patient_name.trim()) throw new Error('Choose a registered patient or type the name written on the record.');
            saved(await api('PUT', `/api/records/${r.id}`, d));
          },
        });
        wirePatientChooser(form, r.patient_id ? { id: r.patient_id, first_name: r.first_name, last_name: r.last_name, file_no: r.file_no } : { patient_name: r.patient_name });
      },
      remove: (r) => api('DELETE', `/api/records/${r.id}`),
    };

    if (can('records.write')) {
      const dz = $('#dz', main);
      const who = wirePatientChooser(dz, patient);
      wireDropzone(main, async (files) => {
        const w = who();
        if (!w.patient_id && !w.patient_name) { toast('First choose whose record this is: pick a registered patient or type the name on the record.', 'error'); return; }
        // Pages of one document are usually named in order (IMG_001, IMG_002…)
        files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
        const cap = $('[name=u-cap]', dz).value.trim();
        const ok = await uploadMany(files, '/api/records', (i, n) => ({
          'X-Patient-Id': w.patient_id, 'X-Patient-Name': w.patient_id ? '' : w.patient_name,
          'X-Category': $('[name=u-cat]', dz).value, 'X-Record-Date': $('[name=u-date]', dz).value,
          'X-Caption': n > 1 ? `${cap ? `${cap} – ` : ''}page ${i + 1} of ${n}` : cap,
        }), $('#u-status', dz));
        if (ok) {
          $('#u-status', dz).innerHTML = `<div class="small" style="margin-top:10px;color:var(--ok)">✓ ${ok} page${ok > 1 ? 's' : ''} saved for ${esc(w.patient_id ? $('.pc-chosen b', dz).textContent : w.patient_name)}.</div>`;
          $('[name=u-cap]', dz).value = '';
        }
        await load();
      });
    }

    function draw() {
      const shown = records.filter((r) => !f.type || r.category === f.type);
      groups = [];
      for (const r of shown) {
        const key = r.patient_id ? `p${r.patient_id}` : `n${(r.patient_name || '').toLowerCase()}`;
        if (!groups.length || groups[groups.length - 1].key !== key) groups.push({ key, first: r, items: [] });
        groups[groups.length - 1].items.push(r);
      }
      $('#rlist', main).innerHTML = groups.map((g, gi) => {
        const r = g.first;
        const head = r.patient_id
          ? `<a href="#/patients/${r.patient_id}"><b>${esc(fullName(r))}</b></a> <span class="code small">${esc(r.file_no)}</span>`
          : `<b>${esc(r.patient_name)}</b> <span class="badge waiting">Not linked to a registered patient</span>`;
        return `<div class="record-group"><div class="date-group">${head} <span class="small muted">· ${g.items.length} page${g.items.length > 1 ? 's' : ''}</span></div>
          <div class="gallery" data-g="${gi}">${g.items.map((x, i) => thumbHtml(x, i, viewer.fileUrl(x), esc(x.category || 'Record'),
          `<span class="muted">${x.record_date ? fmtDate(x.record_date) : 'Date unknown'}</span>${x.caption ? `<br>${esc(x.caption)}` : ''}`, 'doc')).join('')}</div></div>`;
      }).join('') || `<div class="empty">${records.length || f.q || f.unlinked ? 'No old records match.' : 'No old records uploaded yet.'}</div>`;
    }
    $('#rlist', main).onclick = (e) => {
      const t = e.target.closest('.thumb'); if (!t) return;
      const g = groups[Number(t.closest('[data-g]').dataset.g)];
      openLightbox(g.items, Number(t.dataset.idx), load, viewer);
    };
    async function load() {
      const qs = new URLSearchParams({ q: f.q });
      if (pid) qs.set('patient_id', pid);
      if (f.unlinked) qs.set('unlinked', '1');
      records = await api('GET', `/api/records?${qs}`);
      draw();
    }
    const rq = $('#rq', main), runl = $('#runl', main);
    if (rq) rq.addEventListener('input', debounce(() => { f.q = rq.value.trim(); load().catch((x) => toast(x.message, 'error')); }, 250));
    if (runl) runl.onchange = () => { f.unlinked = runl.checked; load().catch((x) => toast(x.message, 'error')); };
    $('#rtype', main).onchange = (e) => { f.type = e.target.value; draw(); };
    view.live = ['record', 'patient'];
    view.refresh = load;
    await load();
  }

  // ------------------------------------------------------------------ staff & roles (admin)
  async function viewUsers(main, m, view) {
    main.innerHTML = `<div class="page-head"><h1>Staff &amp; roles</h1><div class="actions"><button class="btn primary" id="u-add">+ Add staff member</button></div></div>
      <div class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th>Last login</th><th></th></tr></thead><tbody id="urows"></tbody></table></div></div>
      <div class="card"><h2 style="margin-bottom:10px">What each role can do</h2><dl class="details">
        ${Object.entries(ROLE_INFO).map(([r, t]) => `<dt><span class="badge ${r}">${ROLE_LABEL[r]}</span></dt><dd>${esc(t)}</dd>`).join('')}</dl></div>`;
    let users = [];
    const roleOpts = Object.entries(ROLE_LABEL).filter(([r]) => r !== 'paymaster');   // the payment master is built in
    async function load() {
      users = await api('GET', '/api/users');
      $('#urows', main).innerHTML = users.map((u) => `<tr><td><b>${esc(u.full_name)}</b>${u.id === state.user.id ? ' <span class="small muted">(you)</span>' : ''}</td>
        <td><span class="code">${esc(u.username)}</span></td><td><span class="badge ${u.role}">${ROLE_LABEL[u.role]}</span></td>
        <td>${u.active ? '<span class="badge done">Active</span>' : '<span class="badge cancelled">Deactivated</span>'}</td>
        <td class="small">${fmtDateTime(u.last_login)}</td><td>${u.role === 'paymaster' ? '<span class="small muted" title="Built in: fixed password, cannot be changed">🔒 Built in</span>' : `<button class="btn sm" data-uid="${u.id}">Edit</button>`}</td></tr>`).join('');
    }
    $('#u-add', main).onclick = () => openModal({
      title: 'Add staff member',
      body: `<div class="form-grid">${fld('full_name', 'Full name', '', { req: true })}${fld('username', 'Username (for login)', '', { req: true, placeholder: 'e.g. amina' })}
        ${fld('role', 'Role', 'secretary', { options: roleOpts })}${fld('password', 'Temporary password', '', { req: true, type: 'text', placeholder: 'min. 6 characters' })}</div>
        <p class="small muted">Give them the username and password. They can change the password under Settings after logging in.</p>`,
      onSubmit: async (d) => { await api('POST', '/api/users', d); toast('Staff member added.', 'success'); await load(); },
    });
    $('#urows', main).onclick = (e) => {
      const b = e.target.closest('[data-uid]'); if (!b) return;
      const u = users.find((x) => x.id === Number(b.dataset.uid));
      openModal({
        title: `Edit ${u.full_name}`,
        body: `<div class="form-grid">${fld('full_name', 'Full name', u.full_name, { req: true })}${fld('role', 'Role', u.role, { options: roleOpts })}
          ${fld('password', 'Reset password (leave empty to keep)', '', { type: 'text' })}
          <label class="check" style="align-self:end"><input type="checkbox" name="active" ${u.active ? 'checked' : ''}> Account active (can log in)</label></div>
          <p class="small muted">Changing the role, resetting the password or deactivating logs this person out of every device immediately.</p>`,
        onSubmit: async (d) => {
          if (!d.password) delete d.password;
          await api('PUT', `/api/users/${u.id}`, d); toast('Saved.', 'success'); await load();
        },
      });
    };
    view.live = ['user'];
    view.refresh = load;
    await load();
  }

  // ------------------------------------------------------------------ activity log (admin)
  async function viewActivity(main, m, view) {
    main.innerHTML = `<div class="page-head"><h1>Activity log</h1></div>
      <div class="card"><input id="aq" type="search" placeholder="Filter by staff name, action or patient…">
      <div class="table-wrap" style="margin-top:12px"><table class="table"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr></thead><tbody id="lrows"></tbody></table></div>
      <p class="small muted">Every login and every change is recorded here. Showing the latest 300 entries.</p></div>`;
    let q = '';
    async function load() {
      const rows = await api('GET', `/api/audit?limit=300&q=${encodeURIComponent(q)}`);
      $('#lrows', main).innerHTML = rows.map((r) => `<tr><td class="nowrap small">${fmtDateTime(r.at)}</td><td>${esc(r.user_name || '—')}</td>
        <td><span class="code small">${esc(r.action)}</span></td><td>${r.entity === 'patient' && r.entity_id && r.action !== 'patient.delete'
          ? `<a href="#/patients/${r.entity_id}">${esc(r.details || '')}</a>` : esc(r.details || '')}</td></tr>`).join('')
        || '<tr><td colspan="4" class="empty">Nothing found.</td></tr>';
    }
    $('#aq', main).addEventListener('input', debounce((e) => { q = e.target.value.trim(); load().catch((x) => toast(x.message, 'error')); }, 250));
    view.live = ['*'];
    view.refresh = load;
    await load();
  }

  // ------------------------------------------------------------------ settings & network
  async function viewSettings(main, m, view) {
    const info = await api('GET', '/api/server-info');
    const urls = info.addresses.map((a) => `http://${a.address}:${info.port}`);
    main.innerHTML = `<div class="page-head"><h1>Settings &amp; network</h1></div>
      <div class="grid cols-2">
      <div class="card"><h2 style="margin-bottom:8px">Connect other computers</h2>
        <p class="small muted" style="margin-top:0">On any laptop, tablet or phone connected to the <b>same clinic Wi-Fi or network</b>, open a web browser (Chrome or Edge) and type:</p>
        ${urls.map((u) => `<div style="display:flex;gap:8px;align-items:center;margin:6px 0"><span class="code" style="font-size:1.1rem">${esc(u)}</span>
          <button class="btn sm" data-copy="${esc(u)}">Copy</button></div>`).join('') || '<p class="alert-allergy">The server computer is not connected to any network right now.</p>'}
        <p class="small muted">Tip: on each computer, bookmark that address or drag it to the desktop as a shortcut. If it doesn't open, run
          <span class="code">Allow-Network-Access.bat</span> once on the server computer (see the guide).</p>
        <p class="small muted">Server computer: <b>${esc(info.hostname)}</b> · DentoSense ${esc(info.version)}</p></div>
      ${state.user.role === 'paymaster' ? '<div class="card"><h2 style="margin-bottom:8px">My password</h2><p class="small muted">This account has a fixed password: it cannot be changed here.</p></div>' : `<div class="card"><h2 style="margin-bottom:8px">My password</h2>
        <form id="pw" class="form-grid" style="grid-template-columns:1fr">
          ${fld('current_password', 'Current password', '', { type: 'password', req: true, auto: 'current-password' })}
          ${fld('new_password', 'New password (min. 6 characters)', '', { type: 'password', req: true, auto: 'new-password' })}
          ${fld('new_password2', 'Repeat new password', '', { type: 'password', req: true, auto: 'new-password' })}
          <div style="display:flex;gap:8px;align-items:center"><span class="form-error"></span><button class="btn primary">Change password</button></div></form></div>`}
      </div>
      ${can('backup.manage') ? `<div class="card"><div class="card-head"><h2>Backups</h2><div class="actions">
          <button class="btn primary" id="b-full">Create full backup now</button><a class="btn" href="/api/backups/download">Download database copy</a></div></div>
        <p class="small muted" style="margin-top:0">A copy of the database is saved automatically once a day (the last 30 are kept).
          A <b>full backup</b> also copies every photo and X-ray. Copy the backup folder to a USB drive or external disk regularly.</p>
        <p class="small">Data folder: <span class="code">${esc(info.dataDir)}</span><br>Backup folder: <span class="code">${esc(info.backupDir)}</span></p>
        <div id="blist"></div></div>` : ''}`;
    main.onclick = async (e) => {
      const c = e.target.closest('[data-copy]');
      if (c) { try { await navigator.clipboard.writeText(c.dataset.copy); toast('Copied.'); } catch { prompt('Copy this address:', c.dataset.copy); } }
    };
    const pw = $('#pw', main);
    if (pw) pw.onsubmit = async (e) => {
      e.preventDefault();
      const d = formData(pw); const err = $('.form-error', pw); err.textContent = '';
      if (d.new_password !== d.new_password2) { err.textContent = 'New passwords do not match.'; return; }
      try { await api('POST', '/api/me/password', d); pw.reset(); toast('Password changed.', 'success'); } catch (x) { err.textContent = x.message; }
    };
    if (can('backup.manage')) {
      const loadBackups = async () => {
        const b = await api('GET', '/api/backups');
        $('#blist', main).innerHTML = b.backups.length ? `<table class="table"><thead><tr><th>Backup</th><th>Type</th><th>Created</th><th>Size</th></tr></thead><tbody>
          ${b.backups.slice(0, 15).map((x) => `<tr><td><span class="code small">${esc(x.name)}</span></td><td>${x.kind === 'full' ? 'Full (database + images)' : 'Daily (database)'}</td>
          <td>${fmtDateTime(x.created)}</td><td>${x.size ? fmtSize(x.size) : '—'}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">No backups yet.</div>';
      };
      $('#b-full', main).onclick = async (e) => {
        const btn = e.target; btn.disabled = true; btn.textContent = 'Backing up…';
        try { const r = await api('POST', '/api/backups'); toast(`Full backup saved to ${r.path}`, 'success'); await loadBackups(); }
        catch (x) { toast(x.message, 'error'); }
        finally { btn.disabled = false; btn.textContent = 'Create full backup now'; }
      };
      await loadBackups();
    }
  }

  // ------------------------------------------------------------------ start
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#modal-root').innerHTML) closeModal(); });
  window.addEventListener('hashchange', render);
  (async () => {
    try {
      const r = await fetch('/api/me');
      if (r.ok) { setSession(await r.json()); startLive(); }
    } catch { }
    render();
  })();
})();
