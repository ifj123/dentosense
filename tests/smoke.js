'use strict';
// End-to-end smoke test: starts a real server on a temporary data folder and walks the clinic workflow.
//   node tests/smoke.js
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dentosense-test-'));
// the payment master's fixed password, for the test server only (the real one is built into server.js as a hash)
const PM_PASS = 'pm-test-pass';
const PM_HASH = (() => { const c = require('node:crypto'); const salt = c.randomBytes(16); return `scrypt$${salt.toString('hex')}$${c.scryptSync(PM_PASS, salt, 64).toString('hex')}`; })();

function client() {
  let cookie = '';
  return async function call(method, url, body, headers = {}) {
    const h = { 'X-DS': '1', ...headers };
    if (cookie) h.Cookie = cookie;
    let payload = body;
    if (body !== undefined && !Buffer.isBuffer(body)) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(BASE + url, { method, headers: h, body: payload });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, headers: res.headers, cookie: () => cookie };
  };
}

async function main() {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DENTOSENSE_DATA: dataDir, NO_BROWSER: '1', DENTOSENSE_TEST_PAYMASTER_HASH: PM_HASH }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  srv.stdout.on('data', (d) => { log += d; });
  srv.stderr.on('data', (d) => { log += d; });
  try {
    for (let i = 0; i < 50 && !log.includes('is running'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(log.includes('is running'), `server did not start:\n${log}`);

    const admin = client(); const sec = client(); const dent = client(); const dent2 = client(); const anon = client(); const pm = client();
    let r = await anon('GET', '/api/setup');
    assert.equal(r.data.needsSetup, true);
    r = await anon('GET', '/api/patients');
    assert.equal(r.status, 401, 'patients require login');
    r = await anon('POST', '/api/login', { username: 'x', password: 'y' }, { 'X-DS': '' });
    assert.equal(r.status, 403, 'mutations without X-DS header are rejected');

    r = await admin('POST', '/api/setup', { full_name: 'Dr Admin', username: 'admin', password: 'secret1' });
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.user.role, 'admin');
    r = await anon('POST', '/api/setup', { full_name: 'Evil', username: 'evil', password: 'secret1' });
    assert.equal(r.status, 409, 'setup only once');

    for (const [u, role] of [['amina', 'secretary'], ['drjoe', 'dentist'], ['drann', 'dentist']]) {
      r = await admin('POST', '/api/users', { full_name: u, username: u, password: 'pass123', role });
      assert.equal(r.status, 200, JSON.stringify(r.data));
    }
    r = await sec('POST', '/api/login', { username: 'amina', password: 'wrong' });
    assert.equal(r.status, 401);
    assert.equal((await sec('POST', '/api/login', { username: 'AMINA', password: 'pass123' })).status, 200);
    assert.equal((await dent('POST', '/api/login', { username: 'drjoe', password: 'pass123' })).status, 200);
    assert.equal((await dent2('POST', '/api/login', { username: 'drann', password: 'pass123' })).status, 200);
    // the payment master: built in, fixed password, untouchable by the admin
    r = await pm('POST', '/api/login', { username: 'paymaster', password: PM_PASS });
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.user.role, 'paymaster');
    const pmId = r.data.user.id;
    assert.equal((await admin('PUT', `/api/users/${pmId}`, { password: 'hacked1' })).status, 403, 'admin cannot reset its password');
    assert.equal((await admin('PUT', `/api/users/${pmId}`, { active: false })).status, 403, 'nor deactivate it');
    assert.equal((await admin('POST', '/api/users', { full_name: 'X', username: 'pm2', password: 'pass123', role: 'paymaster' })).status, 400, 'no second payment master');
    assert.equal((await pm('POST', '/api/me/password', { current_password: PM_PASS, new_password: 'other12' })).status, 403, 'fixed password');
    assert.equal((await admin('GET', '/api/users')).data.find((u) => u.id === pmId).password_hash, undefined, 'no password shown');

    // Dentist listens for live updates
    const events = [];
    const ac = new AbortController();
    const dentCookie = (await dent('GET', '/api/me')).cookie();
    const es = await fetch(`${BASE}/api/events`, { headers: { Cookie: dentCookie }, signal: ac.signal });
    const reader = es.body.getReader();
    (async () => {
      const dec = new TextDecoder(); let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read(); if (done) break;
          buf += dec.decode(value);
          let i; while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
            const line = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (line) events.push(JSON.parse(line.slice(6)));
          }
        }
      } catch { }
    })();

    // Secretary registers a patient and checks them in
    r = await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Jane', last_name: 'Doe', phone: '0712 345 678', allergies: 'Penicillin', dob: '1990-05-01', check_in: true, check_in_reason: 'Toothache' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const pid = r.data.id;
    assert.equal(r.data.file_no, 'DS-00001');
    // how the patient pays
    assert.equal((await sec('POST', '/api/patients', { first_name: 'No', last_name: 'Payer' })).status, 400, 'payment type required when registering');
    assert.equal((await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Pay', last_name: 'Bad', payer_type: 'gold' })).status, 400, 'unknown payment type');
    r = await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Ins', last_name: 'Uranced', payer_type: 'insurance_consultation', insurance_provider: 'AAR' });
    assert.equal(r.data.payer_type, 'insurance_consultation');
    r = await sec('POST', '/api/patients', { payer_type: 'insurance_treatment', first_name: 'Lim', last_name: 'It', insurance_provider: 'SHA', insurance_limit: '50,000' });
    assert.equal(r.data.insurance_limit_cents, 5000000, 'insurance limit stored at registration');
    assert.equal((await dent('GET', `/api/patients/${r.data.id}`)).data.insurance_limit_cents, 5000000, 'the dentist sees it');
    assert.equal((await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Bad', last_name: 'Limit', insurance_limit: 'lots' })).status, 400, 'limit must be an amount');
    {   // insurance patients: the front desk enters the insurance limit for each visit when the patient arrives
      const ip = r.data.id;
      const bk = (await sec('POST', '/api/appointments', { patient_id: ip, start_at: '2099-05-01T09:00' })).data;
      let x = await sec('PUT', `/api/appointments/${bk.id}`, { status: 'waiting' });
      assert.equal(x.status, 428, 'arrival asks for the limit'); assert.equal(x.data.needs_limit.last_cents, 5000000, 'and offers the last one');
      assert.equal((await sec('GET', '/api/appointments?date=2099-05-01')).data.find((y) => y.id === bk.id).status, 'scheduled', 'not moved without it');
      assert.equal((await sec('PUT', `/api/appointments/${bk.id}`, { status: 'waiting', insurance_limit: 'abc' })).status, 400);
      x = await sec('PUT', `/api/appointments/${bk.id}`, { status: 'waiting', insurance_limit: '40,000' });
      assert.equal(x.data.status, 'waiting'); assert.equal(x.data.visit_limit_cents, 4000000, 'limit stored on this visit');
      assert.equal((await dent('GET', `/api/appointments/${bk.id}/visit`)).data.appointment.visit_limit_cents, 4000000, 'the dentist sees it on the visit');
      assert.equal((await sec('GET', `/api/patients/${ip}`)).data.insurance_limit_cents, 4000000, 'and it is offered next time');
      assert.equal((await sec('PUT', `/api/appointments/${bk.id}`, { insurance_limit: '45000' })).data.visit_limit_cents, 4500000, 'the front desk can correct it');
      x = (await sec('PUT', `/api/appointments/${bk.id}`, { insurance_limit: 'hidden' })).data;
      assert.equal(x.visit_limit_hidden, 1, 'limit can be marked hidden'); assert.equal(x.visit_limit_cents, null);
      assert.equal((await sec('GET', `/api/patients/${ip}`)).data.insurance_limit_cents, 4500000, 'hidden does not overwrite the last known limit');
      x = (await sec('PUT', `/api/appointments/${bk.id}`, { insurance_limit: 'already_billed' })).data;
      assert.equal(x.visit_limit_hidden, 2, 'limit can be marked already billed'); assert.equal(x.visit_limit_cents, null);
      x = (await sec('PUT', `/api/appointments/${bk.id}`, { insurance_limit: '41000' })).data;
      assert.equal(x.visit_limit_hidden, 0); assert.equal(x.visit_limit_cents, 4100000);
      x = await sec('POST', '/api/patients', { payer_type: 'insurance_treatment', first_name: 'Hid', last_name: 'Den', check_in: true, insurance_limit: 'hidden' });
      assert.equal((await sec('GET', `/api/appointments/${x.data.checked_in_appointment_id}/visit`)).data.appointment.visit_limit_hidden, 1, 'registration check-in: hidden');
      assert.equal((await admin('DELETE', `/api/patients/${x.data.id}`)).status, 200);
      x = await sec('POST', '/api/patients', { payer_type: 'insurance_treatment', first_name: 'Bil', last_name: 'Led', check_in: true, insurance_limit: 'already_billed' });
      assert.equal((await sec('GET', `/api/appointments/${x.data.checked_in_appointment_id}/visit`)).data.appointment.visit_limit_hidden, 2, 'registration check-in: already billed');
      assert.equal((await admin('DELETE', `/api/patients/${x.data.id}`)).status, 200);
      assert.equal((await sec('POST', '/api/appointments', { patient_id: ip, start_at: '2099-05-02T09:00', status: 'waiting', override: true })).status, 428, 'walk-in check-in asks too');
      assert.equal((await sec('POST', '/api/appointments', { patient_id: ip, start_at: '2099-05-02T09:00', status: 'waiting', override: true, insurance_limit: '30000' })).data.visit_limit_cents, 3000000);
      assert.equal((await sec('POST', '/api/patients', { payer_type: 'insurance_treatment', first_name: 'New', last_name: 'Ins', check_in: true })).status, 428, 'registering with check-in asks too');
      x = await sec('POST', '/api/patients', { payer_type: 'insurance_treatment', first_name: 'New', last_name: 'Ins', check_in: true, insurance_limit: '20000' });
      assert.equal((await sec('GET', `/api/appointments/${x.data.checked_in_appointment_id}/visit`)).data.appointment.visit_limit_cents, 2000000);
      assert.equal((await admin('DELETE', `/api/patients/${x.data.id}`)).status, 200);
    }
    assert.equal((await sec('PUT', `/api/patients/${r.data.id}`, { payer_type: 'insurance_treatment', first_name: 'Lim', last_name: 'It', insurance_limit: '' })).data.insurance_limit_cents, null, 'limit can be cleared');
    assert.equal((await admin('DELETE', `/api/patients/${r.data.id}`)).status, 200);
    r = await sec('GET', '/api/patients?q=Uranced'); r = { data: (await sec('GET', `/api/patients/${r.data[0].id}`)).data };
    assert.equal((await sec('PUT', `/api/patients/${r.data.id}`, { first_name: 'Ins', last_name: 'Uranced' })).status, 400, 'payment type cannot be removed when editing');
    assert.equal((await sec('PUT', `/api/patients/${r.data.id}`, { first_name: 'Ins', last_name: 'Uranced', payer_type: 'cash' })).data.payer_type, 'cash', 'payment type can be changed');
    assert.equal((await dent('PUT', `/api/patients/${r.data.id}/payer`, { payer_type: 'insurance_treatment', insurance_provider: 'SHA' })).data.insurance_provider, 'SHA', 'quick change from the visit');
    assert.equal((await dent('POST', '/api/charges', { patient_id: r.data.id, amount: '10', description: 'x' })).status, 403, 'now insurance: the secretary enters the cost');
    assert.equal((await sec('PUT', `/api/patients/${r.data.id}/payer`, { payer_type: '' })).status, 400, 'payment type cannot be cleared');
    assert.equal((await admin('DELETE', `/api/patients/${r.data.id}`)).status, 200);
    r = await sec('POST', '/api/patients', { payer_type: 'cash', first_name: '', last_name: 'X' });
    assert.equal(r.status, 400, 'first name required');

    r = await dent('GET', '/api/appointments');
    assert.equal(r.data.length, 1); assert.equal(r.data[0].status, 'waiting');
    const apptId = r.data[0].id;

    r = await dent('GET', '/api/patients?q=0712');
    assert.equal(r.data.length, 1, 'search by phone');
    r = await dent('GET', '/api/patients?q=doe jane');
    assert.equal(r.data.length, 1, 'search by "last first"');

    // Permissions: secretary cannot read or write clinical notes, cannot manage users or delete
    assert.equal((await sec('GET', `/api/patients/${pid}/visits`)).status, 403);
    assert.equal((await sec('POST', `/api/patients/${pid}/visits`, { visit_date: '2026-01-01' })).status, 403);
    assert.equal((await sec('GET', '/api/users')).status, 403);
    assert.equal((await sec('DELETE', `/api/patients/${pid}`)).status, 403);
    { const tmp = (await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Del', last_name: 'Me' })).data;
      assert.equal((await dent('DELETE', `/api/patients/${tmp.id}`)).status, 200, 'a dentist can delete a patient');
      assert.equal((await sec('GET', `/api/patients/${tmp.id}`)).status, 404); }
    assert.equal((await dent('GET', '/api/audit')).status, 403);

    // Dentist moves patient to chair, writes a note
    assert.equal((await sec('PUT', `/api/appointments/${apptId}`, { status: 'in_chair' })).status, 403, 'only a dentist calls a patient in');
    assert.equal((await admin('PUT', `/api/appointments/${apptId}`, { status: 'in_chair' })).status, 403, 'the admin is not a dentist');
    assert.equal((await dent('PUT', `/api/appointments/${apptId}`, { status: 'in_chair' })).status, 200);
    r = await dent('POST', `/api/patients/${pid}/visits`, { visit_date: '2026-12-10', complaint: 'Pain lower left', diagnosis: 'Caries 36', treatment: 'Composite filling', teeth: '36' });
    assert.equal(r.status, 200, JSON.stringify(r.data));

    // Doctor's notes: dentist writes, secretary can't see, only the author (or admin) may edit
    r = await dent('POST', `/api/patients/${pid}/notes`, { body: 'Anxious patient, prefers mornings.', pinned: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const noteId = r.data.id;
    assert.equal((await sec('GET', `/api/patients/${pid}/notes`)).status, 403);
    assert.equal((await sec('POST', `/api/patients/${pid}/notes`, { body: 'x' })).status, 403);
    assert.equal((await dent('POST', `/api/patients/${pid}/notes`, { body: '   ' })).status, 400, 'empty note rejected');
    r = await dent('PUT', `/api/notes/${noteId}`, { body: 'Anxious patient, prefers morning appointments.' });
    assert.equal(r.status, 200); assert.notEqual(r.data.updated_at, r.data.created_at, 'edit is marked');
    // The admin is not a dentist: reads clinical notes but cannot write them
    assert.equal((await admin('POST', `/api/patients/${pid}/notes`, { body: 'Admin note' })).status, 403, 'admin cannot write doctor notes');
    assert.equal((await admin('PUT', `/api/notes/${noteId}`, { pinned: false })).status, 403);
    assert.equal((await admin('POST', `/api/patients/${pid}/visits`, { visit_date: '2026-12-10', diagnosis: 'x' })).status, 403, 'admin cannot write visit notes');
    assert.equal((await admin('GET', `/api/patients/${pid}/notes`)).status, 200, 'admin can read notes');
    r = await dent2('POST', `/api/patients/${pid}/notes`, { body: 'Second dentist note' });
    assert.equal((await dent('PUT', `/api/notes/${r.data.id}`, { body: 'hijack' })).status, 403, 'not the author');
    assert.equal((await dent('DELETE', `/api/notes/${r.data.id}`)).status, 403);
    assert.equal((await dent('PUT', `/api/notes/${noteId}`, { pinned: false })).status, 200);
    r = await dent('GET', `/api/patients/${pid}/notes`);
    assert.equal(r.data.length, 2);
    assert.equal(r.data[0].author_name, 'drann', 'unpinned notes sort newest first');
    assert.equal(r.data.find((n) => n.id === noteId).author_name, 'drjoe');
    assert.equal((await dent2('DELETE', `/api/notes/${r.data[0].id}`)).status, 200);

    // Dentist uploads a photo (raw body upload); the secretary may view photos but not add them
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    assert.equal((await sec('POST', `/api/patients/${pid}/images`, png, { 'Content-Type': 'image/png' })).status, 403, 'secretary cannot upload images');
    r = await dent('POST', `/api/patients/${pid}/images`, png, { 'Content-Type': 'image/png', 'X-Filename': encodeURIComponent('photo 1.png'), 'X-Category': encodeURIComponent('Intraoral photo'), 'X-Tooth': '36' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const imgId = r.data.id;
    r = await dent('POST', `/api/patients/${pid}/images`, Buffer.from('<svg/>'), { 'Content-Type': 'image/svg+xml' });
    assert.equal(r.status, 415, 'svg rejected');
    r = await dent('GET', `/api/images/${imgId}/file`);
    assert.equal(r.status, 200); assert.ok(Buffer.compare(r.data, png) === 0, 'image round-trips');
    assert.equal((await sec('GET', `/api/images/${imgId}/file`)).status, 200, 'secretary can view images');
    assert.equal((await sec('GET', `/api/patients/${pid}/images`)).status, 200, 'secretary can list images');
    assert.equal((await sec('DELETE', `/api/images/${imgId}`)).status, 403, 'secretary cannot delete images');
    // Edited image: saved as a copy (original kept) or over the original; the file is revalidated by ETag
    const etag = (await dent('GET', `/api/images/${imgId}/file`)).headers.get('etag');
    assert.ok(etag, 'image has an ETag');
    assert.equal((await dent('GET', `/api/images/${imgId}/file`, undefined, { 'If-None-Match': etag })).status, 304, 'unchanged image not sent again');
    const png2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
    assert.equal((await sec('POST', `/api/images/${imgId}/edited`, png2, { 'Content-Type': 'image/png' })).status, 403, 'secretary cannot edit images');
    r = await dent('POST', `/api/images/${imgId}/edited`, png2, { 'Content-Type': 'image/png', 'X-Mode': 'copy' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.notEqual(r.data.id, imgId); assert.equal(r.data.category, 'Intraoral photo'); assert.equal(r.data.tooth, '36');
    assert.equal(r.data.original_name, 'photo 1 (edited).png');
    assert.ok(Buffer.compare((await dent('GET', `/api/images/${imgId}/file`)).data, png) === 0, 'copy keeps the original');
    assert.equal((await dent('DELETE', `/api/images/${r.data.id}`)).status, 200);
    r = await dent('POST', `/api/images/${imgId}/edited`, png2, { 'Content-Type': 'image/png', 'X-Mode': 'replace' });
    assert.equal(r.status, 200); assert.equal(r.data.id, imgId);
    r = await dent('GET', `/api/images/${imgId}/file`, undefined, { 'If-None-Match': etag });
    assert.equal(r.status, 200, 'replaced image is sent again'); assert.ok(Buffer.compare(r.data, png2) === 0, 'original replaced');
    assert.equal((await dent('POST', `/api/images/${imgId}/edited`, Buffer.from('%PDF-1.4'), { 'Content-Type': 'application/pdf' })).status, 415, 'edited image must be a picture');

    // Old records archive: only admin uploads; dentist may view; secretary may not see it at all.
    // A record is linked to a registered patient, or carries just the name written on it.
    const recHdr = { 'Content-Type': 'image/png', 'X-Category': encodeURIComponent('Old patient card'), 'X-Record-Date': '2017-03-14', 'X-Patient-Id': String(pid) };
    assert.equal((await dent('POST', '/api/records', png, recHdr)).status, 403, 'dentist cannot upload old records');
    assert.equal((await sec('POST', '/api/records', png, recHdr)).status, 403, 'secretary cannot upload old records');
    assert.equal((await admin('POST', '/api/records', png, { ...recHdr, 'X-Record-Date': '14/03/2017' })).status, 400, 'bad date rejected');
    assert.equal((await admin('POST', '/api/records', png, { 'Content-Type': 'image/png' })).status, 400, 'needs a patient or a name');
    assert.equal((await admin('POST', '/api/records', png, { ...recHdr, 'X-Patient-Id': '99999' })).status, 404, 'unknown patient');
    const page1 = (await admin('POST', '/api/records', png, { ...recHdr, 'X-Caption': 'page 1 of 2' })).data;
    const page2 = (await admin('POST', '/api/records', png, { ...recHdr, 'X-Caption': 'page 2 of 2' })).data;
    assert.equal(page1.patient_id, pid); assert.equal(page1.record_date, '2017-03-14');
    await admin('POST', '/api/records', png, { 'Content-Type': 'image/png', 'X-Category': encodeURIComponent('Consent form'), 'X-Patient-Id': String(pid) });
    const loose = (await admin('POST', '/api/records', png, { 'Content-Type': 'image/png', 'X-Patient-Name': encodeURIComponent('Wanjiku Njeri') })).data;
    assert.equal(loose.patient_id, null); assert.equal(loose.patient_name, 'Wanjiku Njeri');

    r = await dent('GET', `/api/records?patient_id=${pid}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.slice(0, 2).map((x) => x.id), [page1.id, page2.id], 'pages in order, dated first');
    assert.equal(r.data[2].record_date, null, 'undated record last');
    assert.equal((await dent('GET', '/api/records?unlinked=1')).data.length, 1, 'filter: not linked');
    assert.equal((await dent('GET', '/api/records?q=wanjiku')).data.length, 1, 'search by name on record');
    assert.equal((await dent('GET', '/api/records?q=DS-00001')).data.length, 3, 'search by file number');
    assert.equal((await dent('GET', `/api/records/${page1.id}/file`)).status, 200, 'dentist can view a record page');
    assert.equal((await sec('GET', '/api/records')).status, 403);
    assert.equal((await sec('GET', `/api/records/${page1.id}/file`)).status, 403, 'secretary cannot open a record file directly');
    assert.equal((await dent('PUT', `/api/records/${page1.id}`, { caption: 'x', patient_id: pid })).status, 403, 'dentist cannot edit records');
    assert.equal((await dent('DELETE', `/api/records/${page1.id}`)).status, 403, 'dentist cannot delete records');
    r = await admin('PUT', `/api/records/${page1.id}`, { patient_id: pid, category: 'Treatment record', record_date: '2016-01-02', caption: 'Card' });
    assert.equal(r.status, 200); assert.equal(r.data.record_date, '2016-01-02');
    r = await admin('PUT', `/api/records/${loose.id}`, { patient_id: pid, category: 'Other' });   // link the loose record later
    assert.equal(r.data.patient_id, pid); assert.equal(r.data.patient_name, null);
    assert.equal((await admin('DELETE', `/api/records/${page2.id}`)).status, 200);
    r = await dent('GET', `/api/patients/${pid}/images`);
    assert.equal(r.data.length, 1, 'records do not appear among clinical images');

    // Payments: secretary records, dentist views, only admin corrects/deletes or edits the options
    let ps = (await sec('GET', '/api/payment-settings')).data;
    assert.deepEqual(ps.methods.map((m) => m.name).slice(0, 2), ['Cash', 'Mobile money'], 'default options');
    const cash = ps.methods.find((m) => m.name === 'Cash').id;
    const pay = { patient_id: pid, amount: '1,500.50', method_id: cash, paid_on: '2026-12-10', description: 'Filling 36', reference: 'R-001' };
    r = await sec('POST', '/api/payments', pay);
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.amount_cents, 150050, 'amount stored exactly in cents');
    const payId = r.data.id;
    assert.equal((await sec('POST', '/api/payments', { ...pay, amount: '-5' })).status, 400, 'negative amount rejected');
    assert.equal((await sec('POST', '/api/payments', { ...pay, amount: 'abc' })).status, 400);
    assert.equal((await sec('POST', '/api/payments', { ...pay, method_id: null })).status, 400, 'option required');
    // 0 = nothing paid: allowed, but only with a reason, which goes at the front of the note
    assert.equal((await sec('POST', '/api/payments', { ...pay, amount: '0' })).status, 400, 'zero needs a reason');
    r = await sec('POST', '/api/payments', { ...pay, amount: '0.00', zero_reason: 'Will pay next visit' });
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.amount_cents, 0);
    assert.equal(r.data.description, 'Nothing paid: Will pay next visit (for Filling 36)');
    assert.equal((await pm('PUT', `/api/payments/${r.data.id}`, { ...pay, amount: '0', description: r.data.description })).status, 200, 'a zero payment can be corrected without a new reason');
    assert.equal((await pm('DELETE', `/api/payments/${r.data.id}`)).status, 200);
    assert.equal((await dent('POST', '/api/payments', pay)).status, 403, 'dentist cannot record payments');
    assert.equal((await dent('GET', `/api/payments?patient_id=${pid}`)).status, 200, 'dentist can view payments');
    assert.equal((await sec('PUT', `/api/payments/${payId}`, pay)).status, 403, 'secretary cannot correct a payment');
    assert.equal((await sec('DELETE', `/api/payments/${payId}`)).status, 403);
    assert.equal((await sec('POST', '/api/payment-methods', { name: 'X' })).status, 403, 'secretary cannot edit options');

    r = await admin('POST', '/api/payment-methods', { name: 'M-Pesa' });
    assert.equal(r.status, 200); const mpesa = r.data.id;
    assert.equal((await admin('POST', '/api/payment-methods', { name: 'm-pesa' })).status, 409, 'duplicate option rejected');
    await sec('POST', '/api/payments', { ...pay, amount: '500', method_id: mpesa });
    r = await sec('GET', '/api/payments?from=2026-12-01&to=2026-12-31');
    assert.equal(r.data.total_cents, 200050, 'day/month total');
    assert.deepEqual(r.data.by_method.map((m) => [m.name, m.cents]), [['Cash', 150050], ['M-Pesa', 50000]], 'totals per option');
    assert.equal((await admin('PUT', '/api/payment-settings', { currency: 'KES' })).status, 200);
    assert.equal((await sec('GET', '/api/payment-settings')).data.currency, 'KES');

    assert.equal((await admin('PUT', `/api/payment-methods/${mpesa}`, { name: 'Mpesa' })).status, 200);
    r = await sec('GET', `/api/payments?patient_id=${pid}`);
    assert.ok(r.data.payments.some((y) => y.method_name === 'Mpesa'), 'rename applies to past payments');
    assert.equal((await admin('DELETE', `/api/payment-methods/${mpesa}`)).status, 409, 'used option cannot be deleted');
    assert.equal((await admin('PUT', `/api/payment-methods/${mpesa}`, { active: false })).status, 200, 'but can be hidden');
    assert.equal((await sec('POST', '/api/payments', { ...pay, method_id: mpesa })).status, 400, 'hidden option not offered');
    const unused = (await admin('POST', '/api/payment-methods', { name: 'Voucher' })).data.id;
    assert.equal((await admin('DELETE', `/api/payment-methods/${unused}`)).status, 200, 'unused option can be deleted');

    r = await pm('PUT', `/api/payments/${payId}`, { ...pay, amount: '1600' });
    assert.equal(r.data.amount_cents, 160000, 'the payment master corrects a payment');
    assert.equal((await admin('PUT', `/api/payments/${payId}`, { ...pay, amount: '1700' })).status, 403, 'the admin no longer corrects payments');
    assert.equal((await admin('DELETE', `/api/payments/${payId}`)).status, 403, 'nor deletes them');
    { const added = await pm('POST', '/api/payments', { ...pay, amount: '250' }); assert.equal(added.status, 200, 'the payment master adds payments');
      assert.equal((await pm('DELETE', `/api/payments/${added.data.id}`)).status, 200, 'and removes them'); }
    assert.equal((await pm('DELETE', `/api/payments/${payId}`)).status, 200);

    // Walk-in visit screen: register + check in -> one visit holding notes, payment and photos
    r = await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Walk', last_name: 'In', check_in: true, check_in_reason: 'Broken tooth' });
    const wpid = r.data.id; const wappt = r.data.checked_in_appointment_id;
    assert.ok(wappt, 'registration returns the new visit to open');
    r = await sec('GET', `/api/appointments/${wappt}/visit`);
    assert.equal(r.status, 200); assert.equal(r.data.patient.id, wpid); assert.equal(r.data.visit, null); assert.equal(r.data.visit_exists, false);
    assert.equal((await sec('PUT', `/api/appointments/${wappt}/visit`, { diagnosis: 'x' })).status, 403, 'secretary cannot write notes');
    const cash2 = (await sec('GET', '/api/payment-settings')).data.methods.find((m) => m.name === 'Cash').id;
    // nothing is added to a visit before the dentist calls the patient in
    assert.equal((await sec('POST', '/api/payments', { patient_id: wpid, appointment_id: wappt, amount: '2000', method_id: cash2, paid_on: '2026-12-14' })).status, 409, 'no payment before call-in');
    assert.equal((await dent('PUT', `/api/appointments/${wappt}/visit`, { diagnosis: 'x' })).status, 409, 'no notes before call-in');
    assert.equal((await dent('POST', '/api/charges', { patient_id: wpid, appointment_id: wappt, amount: '1', description: 'x' })).status, 409, 'no cost before call-in');
    assert.equal((await dent('POST', `/api/patients/${wpid}/images`, png, { 'Content-Type': 'image/png', 'X-Appointment-Id': String(wappt) })).status, 409, 'no photos before call-in');
    assert.equal((await dent('PUT', `/api/appointments/${wappt}`, { status: 'in_chair' })).status, 200, 'dentist calls the patient in');
    assert.equal((await sec('POST', '/api/payments', { patient_id: wpid, appointment_id: wappt, amount: '2000', method_id: cash2, paid_on: '2026-12-14' })).status, 409, 'no payment while in the chair');
    r = await dent('PUT', `/api/appointments/${wappt}/visit`, { diagnosis: 'Fractured 11', treatment: 'Composite build-up', teeth: '11' });
    assert.equal(r.status, 200); assert.equal(r.data.appointment_id, wappt);
    r = await sec('GET', `/api/appointments/${wappt}/visit`);
    assert.equal(r.data.visit, null, 'secretary still cannot read the clinical notes');
    assert.equal(r.data.treatment_info.billing, null, 'nothing to charge written yet');
    assert.equal((await dent('PUT', `/api/appointments/${wappt}/visit`, { investigations: 'Periapical X-ray 11', billing: 'Consultation; Composite build-up 11', medicine: 'Ibuprofen 400mg', treatment: 'Composite 11' })).status, 200);
    r = await sec('GET', `/api/appointments/${wappt}/visit`);
    assert.deepEqual([r.data.treatment_info.billing, r.data.treatment_info.medicine], ['Consultation; Composite build-up 11', 'Ibuprofen 400mg'], 'the desk sees what to charge and the medicine');
    assert.equal(r.data.treatment_info.treatment, 'Composite 11', 'the desk sees the treatment done');
    assert.equal(r.data.treatment_info.investigations, undefined);
    assert.equal((await dent('PUT', `/api/appointments/${wappt}/visit`, { notes: 'Review in 2 weeks, RCT 11' })).status, 200);
    assert.equal((await sec('GET', `/api/appointments/${wappt}/visit`)).data.treatment_info.next, 'Review in 2 weeks, RCT 11', 'the desk sees the next appointment note');
    { const vid = (await sec('GET', `/api/appointments/${wappt}/visit`)).data.visit_id; assert.ok(vid, 'the desk gets the visit id');
      const rep = await sec('GET', `/api/visits/${vid}/report`);
      assert.equal(rep.status, 200, 'the secretary can print the visit report'); assert.equal(rep.data.investigations, 'Periapical X-ray 11'); assert.equal(rep.data.notes, 'Review in 2 weeks, RCT 11');
      assert.equal(rep.data.billing, undefined, 'no billing in the report');
      assert.equal((await dent('GET', `/api/visits/${vid}/report`)).status, 200); }
    assert.equal((await dent('GET', `/api/patients/${wpid}/visits`)).data[0].investigations, 'Periapical X-ray 11', 'investigations stored on the visit');
    assert.equal((await dent('PUT', `/api/appointments/${wappt}/visit`, { examination: 'Fractured 11, mobile' })).status, 200);
    assert.equal((await dent('GET', `/api/patients/${wpid}/visits`)).data[0].examination, 'Fractured 11, mobile', 'examination stored on the visit');
    assert.equal((await dent('PUT', `/api/appointments/${wappt}/visit`, { treatment_plan: 'RCT 11 then crown', patient_notes: 'Very anxious' })).status, 200);
    const tp = (await dent('GET', `/api/patients/${wpid}/visits`)).data[0];
    assert.deepEqual([tp.treatment_plan, tp.patient_notes, tp.examination], ['RCT 11 then crown', 'Very anxious', 'Fractured 11, mobile'], 'treatment plan and patient notes stored; others kept');
    const tpd = (await sec('GET', `/api/appointments/${wappt}/visit`)).data;
    assert.equal(tpd.visit, null, 'the front desk does not see them'); assert.equal(tpd.treatment_info.treatment_plan, undefined);
    assert.equal((await dent('GET', `/api/patients/${wpid}/visits`)).data[0].investigations, 'Periapical X-ray 11', 'saving one field keeps the others');
    assert.equal(r.data.treatment_info.notes, undefined, 'and nothing else from the notes');
    assert.equal((await dent('PUT', `/api/appointments/${wappt}/visit`, { allergies: 'Latex', medical_history: 'Asthma' })).status, 200, 'allergies written in the visit notes');
    r = await sec('GET', `/api/patients/${wpid}`);
    assert.deepEqual([r.data.allergies, r.data.medical_history], ['Latex', 'Asthma'], 'stored on the patient so every warning shows them');
    assert.equal((await dent('GET', `/api/patients/${wpid}/visits`)).data[0].diagnosis, 'Fractured 11', 'other notes untouched');
    r = await dent('POST', `/api/patients/${wpid}/images`, png, { 'Content-Type': 'image/png', 'X-Appointment-Id': String(wappt) });
    assert.ok(r.data.visit_id, 'photo linked to the visit');
    assert.equal((await dent('PUT', `/api/appointments/${wappt}`, { status: 'payment' })).status, 409, 'cash patient: no return without a cost');
    const earlyCost = (await dent('POST', '/api/charges', { patient_id: wpid, appointment_id: wappt, amount: '2000', description: 'Composite build-up 11' })).data.id;
    assert.equal((await dent('PUT', `/api/appointments/${wappt}`, { status: 'payment' })).status, 200, 'dentist returns the patient once the cost is in');
    // once the patient has left the chair the dentist's part is closed (the admin can still correct it)
    assert.equal((await dent('PUT', `/api/appointments/${wappt}/visit`, { diagnosis: 'late' })).status, 409, 'no notes after leaving the chair');
    assert.equal((await dent('POST', `/api/patients/${wpid}/images`, png, { 'Content-Type': 'image/png', 'X-Appointment-Id': String(wappt) })).status, 409, 'no photos after leaving the chair');
    // the front desk can send the patient back to the dentist to correct a mistake, with the reason
    assert.equal((await sec('PUT', `/api/appointments/${wappt}`, { status: 'waiting' })).status, 400, 'sending back needs a reason');
    assert.equal((await dent('PUT', `/api/appointments/${wappt}`, { status: 'waiting', return_note: 'x' })).status, 403, 'the front desk sends them back');
    r = await sec('PUT', `/api/appointments/${wappt}`, { status: 'waiting', return_note: 'Wrong tooth in treatment done' });
    assert.equal(r.status, 200, 'desk sends the patient back'); assert.equal(r.data.status, 'waiting'); assert.equal(r.data.return_note, 'Wrong tooth in treatment done');
    assert.equal((await dent('PUT', `/api/appointments/${wappt}`, { status: 'in_chair' })).status, 200, 'dentist calls them in again');
    assert.equal((await dent('PUT', `/api/appointments/${wappt}/visit`, { treatment: 'Composite 11' })).status, 200, 'and corrects the notes');
    r = await dent('PUT', `/api/appointments/${wappt}`, { status: 'payment' });
    assert.equal(r.data.status, 'payment'); assert.equal(r.data.return_note, null, 'reason cleared once back at the desk');
    // ...except the cash cost: the dentist can still add or correct it, like the admin
    const lateCost = (await dent('POST', '/api/charges', { patient_id: wpid, appointment_id: wappt, amount: '1', description: 'x' })).data;
    assert.ok(lateCost.id, 'dentist adds a cash cost after leaving the chair');
    assert.equal((await dent('PUT', `/api/charges/${earlyCost}`, { amount: '2100', description: 'Composite build-up 11' })).data.amount_cents, 210000, 'and corrects one');
    assert.equal((await dent('DELETE', `/api/charges/${lateCost.id}`)).status, 200, 'or removes one');
    assert.equal((await dent2('POST', '/api/charges', { patient_id: wpid, appointment_id: wappt, amount: '1', description: 'x' })).status, 403, 'not on another dentist\'s visit');
    assert.equal((await admin('DELETE', `/api/charges/${earlyCost}`)).status, 200);   // the cost tests below start from none
    r = await sec('POST', '/api/payments', { patient_id: wpid, appointment_id: wappt, amount: '2000', method_id: cash2, paid_on: '2026-12-14' });
    assert.equal(r.status, 200); assert.ok(r.data.visit_id, 'payment linked to the visit');
    assert.equal((await sec('POST', '/api/payments', { patient_id: pid, appointment_id: wappt, amount: '1', method_id: cash2, paid_on: '2026-12-14' })).status, 400, 'visit of another patient');
    r = await sec('GET', `/api/appointments/${wappt}/visit`);
    assert.equal(r.data.visit_exists, true); assert.equal(r.data.visit, null, 'secretary still cannot read the notes');
    assert.equal(r.data.payments.length, 1, 'secretary sees the visit payment');
    r = await dent('GET', `/api/patients/${wpid}/visits`);
    assert.equal(r.data.length, 1, 'one visit, not several records');
    assert.equal(r.data[0].diagnosis, 'Fractured 11'); assert.equal(r.data[0].complaint, 'Broken tooth', 'reason carried into the notes');
    assert.equal(r.data[0].payments.length, 1); assert.equal(r.data[0].images.length, 1);
    // Visit flow: dentist calls in -> returns to the secretary -> secretary ends the visit after payment
    // (the walk-in above is already back at the desk) a second visit for the earlier steps
    const wappt2 = (await sec('POST', '/api/appointments', { patient_id: wpid, start_at: '2099-01-07T10:00', status: 'waiting' })).data.id;
    assert.equal((await sec('PUT', `/api/appointments/${wappt2}`, { status: 'done' })).status, 400, 'cannot end before the dentist returns the patient');
    assert.equal((await dent('PUT', `/api/appointments/${wappt2}`, { status: 'in_chair' })).status, 200);
    assert.equal((await sec('PUT', `/api/appointments/${wappt2}`, { status: 'payment' })).status, 403, 'only the dentist returns the patient');
    assert.equal((await admin('DELETE', `/api/appointments/${wappt2}`)).status, 200);
    {   // a visit with nothing to charge: "Already billed" / "No bill" (cash: the dentist; insurance: the front desk)
      const ap = (await sec('POST', '/api/appointments', { patient_id: wpid, start_at: '2020-01-08T10:00', status: 'waiting', override: true })).data.id;
      assert.equal((await dent('PUT', `/api/appointments/${ap}/bill`, { status: 'no_bill', note: 'x' })).status, 409, 'not before call-in');
      await dent('PUT', `/api/appointments/${ap}`, { status: 'in_chair' });
      assert.equal((await dent('PUT', `/api/appointments/${ap}`, { status: 'payment' })).status, 409, 'cash: no cost, no bill mark -> cannot go to the desk');
      assert.equal((await sec('PUT', `/api/appointments/${ap}/bill`, { status: 'no_bill', note: 'x' })).status, 403, 'cash: the dentist decides');
      assert.equal((await dent('PUT', `/api/appointments/${ap}/bill`, { status: 'free', note: 'x' })).status, 400);
      assert.equal((await dent('PUT', `/api/appointments/${ap}/bill`, { status: 'already_billed', note: 'Braces plan, billed 2 Jan' })).data.status, 'already_billed');
      assert.equal((await dent('PUT', `/api/appointments/${ap}`, { status: 'payment' })).data.status, 'payment', 'already billed -> can go to the desk');
      r = await sec('GET', `/api/appointments/${ap}/visit`);
      assert.deepEqual(r.data.bill, { status: 'already_billed', note: 'Braces plan, billed 2 Jan' }, 'the desk sees it');
      assert.ok((await sec('GET', `/api/patients/${wpid}/timeline`)).data.entries.some((e) => e.visit && e.visit.bill_status === 'already_billed'), 'shown in the patient file');
      assert.equal((await dent('PUT', `/api/appointments/${ap}/bill`, { status: 'already_billed', note: 'Braces plan' })).status, 200, 'the dentist can still change it after the chair');
      assert.equal((await sec('PUT', `/api/appointments/${ap}`, { status: 'done' })).data.status, 'done');
      const ip = (await sec('POST', '/api/patients', { payer_type: 'insurance_treatment', first_name: 'Nob', last_name: 'Ill', insurance_provider: 'SHA', check_in: true, insurance_limit: '1000' })).data;
      const ia = ip.checked_in_appointment_id;
      await dent('PUT', `/api/appointments/${ia}`, { status: 'in_chair' });
      // insurance approval: the dentist sends the patient to the desk, the desk sends them back with the outcome
      assert.equal((await dent('PUT', `/api/appointments/${ia}`, { status: 'approval' })).status, 400, 'say what needs approval');
      assert.equal((await dent('PUT', `/api/appointments/${ia}`, { status: 'approval', approval_request: 'urgent' })).status, 400, 'the plan / what to charge must be in the notes');
      await dent('PUT', `/api/appointments/${ia}/visit`, { treatment_plan: 'RCT 36 + crown', billing: 'RCT 36; Crown 36' });
      r = await dent('PUT', `/api/appointments/${ia}`, { status: 'approval', approval_request: 'urgent' });
      assert.equal(r.status, 200); assert.equal(r.data.status, 'approval'); assert.equal(r.data.approval_status, 'pending');
      assert.equal(r.data.approval_plan, 'RCT 36 + crown'); assert.equal(r.data.approval_billing, 'RCT 36; Crown 36', 'plan and what to charge go to the desk');
      assert.equal((await sec('GET', `/api/appointments/${ia}/visit`)).data.appointment.approval_billing, 'RCT 36; Crown 36', 'the desk sees it on the visit');
      assert.equal((await dent('PUT', `/api/appointments/${ia}`, { status: 'waiting', approval_status: 'approved' })).status, 403, 'the desk sends them back, not the dentist');
      assert.equal((await sec('PUT', `/api/appointments/${ia}`, { status: 'done' })).status, 400, 'no ending the visit from approval');
      assert.equal((await sec('PUT', `/api/appointments/${ia}`, { status: 'waiting' })).status, 400, 'outcome required');
      assert.equal((await sec('PUT', `/api/appointments/${ia}`, { status: 'waiting', approval_status: 'denied' })).status, 400, 'a denial needs a reason');
      r = await sec('PUT', `/api/appointments/${ia}`, { status: 'waiting', approval_status: 'approved', approval_reply: 'APP-77' });
      assert.equal(r.status, 200, 'desk sends the patient back'); assert.equal(r.data.status, 'waiting');
      assert.equal(r.data.approval_status, 'approved'); assert.equal(r.data.approval_reply, 'APP-77'); assert.equal(r.data.approval_request, 'urgent'); assert.equal(r.data.approval_plan, 'RCT 36 + crown');
      assert.equal((await dent('PUT', `/api/appointments/${ia}`, { status: 'in_chair' })).data.status, 'in_chair', 'dentist calls them in again');
      // approval another day: the desk requests it and may end the visit; insurer names ignore capitals
      { const lp = (await sec('POST', '/api/patients', { payer_type: 'insurance_treatment', first_name: 'Lat', last_name: 'Er', insurance_provider: '  sha ', check_in: true, insurance_limit: '1000' })).data;
        assert.equal(lp.insurance_provider, 'SHA', 'insurer typed in small letters takes the known spelling');
        assert.equal((await sec('PUT', `/api/patients/${lp.id}`, { ...lp, insurance_provider: 'Sha' })).data.insurance_provider, 'SHA', 'also when editing');
        assert.deepEqual((await sec('GET', '/api/insurers')).data.filter((n) => n.toLowerCase() === 'sha'), ['SHA'], 'one entry per insurer');
        const la = lp.checked_in_appointment_id;
        await dent('PUT', `/api/appointments/${la}`, { status: 'in_chair' });
        await dent('PUT', `/api/appointments/${la}/visit`, { treatment_plan: 'Crown 11', billing: 'Crown 11' });
        r = await dent('PUT', `/api/appointments/${la}`, { status: 'approval', approval_mode: 'later' });
        assert.equal(r.data.approval_mode, 'later'); assert.equal(r.data.status, 'approval');
        assert.equal((await dent('PUT', `/api/appointments/${la}`, { status: 'done' })).status, 403, 'the dentist does not end it');
        r = await sec('PUT', `/api/appointments/${la}`, { status: 'done', approval_reply: 'Requested from SHA, call Monday' });
        assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.status, 'done', 'the desk ends the visit');
        assert.equal(r.data.approval_status, 'later'); assert.equal(r.data.approval_reply, 'Requested from SHA, call Monday');
        assert.equal((await admin('DELETE', `/api/patients/${lp.id}`)).status, 200); }
      assert.equal((await dent('PUT', `/api/appointments/${ap}`, { status: 'approval', approval_request: 'x' })).status, 400, 'cash patients are not sent for approval');
      // reminders: the dentist sets one during the visit; everyone sees them; the desk marks them done
      const tom = new Date(Date.now() + 864e5); const ymd = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
      const rs = (await sec('POST', '/api/reminders', { patient_id: ip.id, due_on: ymd(tom), note: 'Desk recall' })).data;
      assert.ok(rs.id, 'the front desk sets reminders too');
      assert.equal((await dent('DELETE', `/api/reminders/${rs.id}`)).status, 403, 'not someone else\'s');
      assert.equal((await sec('DELETE', `/api/reminders/${rs.id}`)).status, 200, 'the secretary deletes their own');
      assert.equal((await dent('POST', '/api/reminders', { patient_id: ip.id, appointment_id: ia, due_on: '2020-01-01' })).status, 400, 'not in the past');
      const rm1 = (await dent('POST', '/api/reminders', { patient_id: ip.id, appointment_id: ia, due_on: ymd(tom), note: 'Review RCT 36' })).data;
      assert.ok(rm1.id); assert.equal(rm1.note, 'Review RCT 36');
      const rm2 = (await dent('POST', '/api/reminders', { patient_id: ip.id, due_on: ymd(new Date()), note: 'Call today' })).data;
      r = await sec('GET', '/api/reminders?status=upcoming');
      assert.ok(r.data.reminders.some((x) => x.id === rm1.id), 'upcoming list');
      r = await sec('GET', '/api/reminders?status=due');
      assert.ok(r.data.reminders.some((x) => x.id === rm2.id), 'due today'); assert.ok(r.data.counts.due >= 1);
      assert.ok((await sec('GET', '/api/reminders/due-count')).data.due >= 1);
      assert.ok((await dent('GET', `/api/appointments/${ia}/visit`)).data.reminders.some((x) => x.id === rm1.id), 'shown on the visit');
      r = await sec('POST', `/api/reminders/${rm2.id}/done`, { note: 'Called, booked' });
      assert.ok(r.data.done_at); assert.equal(r.data.done_note, 'Called, booked');
      assert.ok((await sec('GET', '/api/reminders?status=done')).data.reminders.some((x) => x.id === rm2.id), 'done list');
      assert.equal((await sec('DELETE', `/api/reminders/${rm1.id}`)).status, 403, 'only the dentist who set it deletes it');
      assert.equal((await dent2('DELETE', `/api/reminders/${rm1.id}`)).status, 403);
      assert.equal((await dent('DELETE', `/api/reminders/${rm1.id}`)).status, 200);
      assert.equal((await dent('PUT', `/api/appointments/${ia}/bill`, { status: 'no_bill', note: 'x' })).status, 403, 'insurance: the front desk decides');
      assert.equal((await sec('PUT', `/api/appointments/${ia}/bill`, { status: 'no_bill' })).status, 400, 'a reason is required');
      assert.equal((await sec('PUT', `/api/appointments/${ia}/bill`, { status: 'no_bill', note: 'Review visit' })).data.status, 'no_bill');
      await sec('POST', '/api/charges', { patient_id: ip.id, appointment_id: ia, amount: '500', description: 'Review', billed_to: 'insurance' });
      assert.equal((await sec('GET', `/api/appointments/${ia}/visit`)).data.bill.status, null, 'entering an amount replaces it');
      assert.equal((await sec('PUT', `/api/appointments/${ia}/bill`, { status: 'no_bill', note: 'x' })).status, 409, 'not while a cost is entered');
      assert.equal((await admin('DELETE', `/api/patients/${ip.id}`)).status, 200);
      assert.equal((await admin('DELETE', `/api/appointments/${ap}`)).status, 200);
    }
    assert.equal((await dent('PUT', `/api/appointments/${wappt}`, { status: 'done' })).status, 403, 'the dentist does not end the visit');
    r = await sec('PUT', `/api/appointments/${wappt}`, { status: 'done' });
    assert.equal(r.status, 200); assert.equal(r.data.status, 'done');
    r = await sec('POST', '/api/appointments', { patient_id: wpid, start_at: '2099-01-06T10:00', status: 'done' });
    assert.equal(r.data.status, 'scheduled', 'new appointments start booked');
    assert.equal((await sec('DELETE', `/api/appointments/${r.data.id}`)).status, 200);

    // Patient Visits tab: one timeline (upcoming bookings, visits with payment + photos, payments outside a visit)
    await sec('POST', '/api/appointments', { patient_id: wpid, start_at: '2099-01-05T10:00', reason: 'Review' });
    await sec('POST', '/api/payments', { patient_id: wpid, amount: '500', method_id: cash2, paid_on: '2026-12-14', description: 'Balance' });
    // payments by dentist: a visit payment counts for the visit's dentist; a later one for the last visit's dentist, or the one chosen
    {
      const st = (await sec('GET', '/api/staff')).data; const joe = st.find((x) => x.full_name === 'drjoe').id, ann = st.find((x) => x.full_name === 'drann').id;
      let ys = (await sec('GET', `/api/payments?patient_id=${wpid}`)).data.payments;
      assert.ok(ys.length >= 2 && ys.every((y) => y.paid_dentist_id === joe && y.dentist_name === 'drjoe'), 'visit and later payments count for the visit dentist');
      assert.equal((await sec('POST', '/api/payments', { patient_id: wpid, amount: '10', method_id: cash2, paid_on: '2026-12-14', dentist_id: 'x9' })).status, 400, 'dentist must be valid');
      const toAnn = (await sec('POST', '/api/payments', { patient_id: wpid, amount: '300', method_id: cash2, paid_on: '2026-12-14', dentist_id: ann })).data;
      assert.equal(toAnn.paid_dentist_id, ann, 'a later payment can be for another dentist');
      const none = (await sec('POST', '/api/payments', { patient_id: wpid, amount: '200', method_id: cash2, paid_on: '2026-12-14', dentist_id: 'none' })).data;
      assert.equal(none.paid_dentist_id, null, 'or for no dentist');
      r = (await sec('GET', '/api/payments?from=2026-12-14&to=2026-12-14')).data;
      const bd = (id) => r.by_dentist.find((d) => d.id === id);
      assert.ok(bd(joe) && bd(ann).cents === 30000 && bd(null).name === 'No dentist', 'totals per dentist');
      assert.equal(r.by_dentist.reduce((t, d) => t + d.cents, 0), r.total_cents, 'dentist totals add up');
      assert.equal((await pm('PUT', `/api/payments/${toAnn.id}`, { amount: '300', method_id: cash2, paid_on: '2026-12-14', dentist_id: joe })).data.paid_dentist_id, joe, 'admin can move a payment to another dentist');
      const vp = ys.find((y) => y.visit_id);
      assert.equal((await pm('PUT', `/api/payments/${vp.id}`, { amount: (vp.amount_cents / 100).toFixed(2), method_id: cash2, paid_on: vp.paid_on, dentist_id: ann })).data.paid_dentist_id, joe, 'a visit payment stays with the visit dentist');
      await pm('DELETE', `/api/payments/${toAnn.id}`); await pm('DELETE', `/api/payments/${none.id}`);
    }
    r = await dent('GET', `/api/patients/${wpid}/timeline`);
    assert.equal(r.status, 200);
    assert.equal(r.data.upcoming.length, 1); assert.equal(r.data.upcoming[0].reason, 'Review');
    const tv = r.data.entries.find((e) => e.visit);
    assert.equal(tv.appointment.id, wappt); assert.equal(tv.visit.diagnosis, 'Fractured 11');
    assert.equal(tv.visit.payments.length, 1); assert.equal(tv.visit.images.length, 1);
    assert.ok(r.data.entries.some((e) => e.payment && e.payment.description === 'Balance'), 'payment outside a visit listed');
    assert.equal(r.data.total_paid_cents, 250000);
    r = await sec('GET', `/api/patients/${wpid}/timeline`);
    const sv = r.data.entries.find((e) => e.visit);
    assert.equal(sv.visit.diagnosis, undefined, 'secretary timeline hides clinical notes'); assert.equal(sv.visit.notes, 'Review in 2 weeks, RCT 11', 'but shows the next appointment note'); assert.equal(sv.visit.payments.length, 1);

    // Treatment costs: only dentist/admin set them; payments in parts leave a balance
    assert.equal((await sec('POST', '/api/charges', { patient_id: wpid, amount: '5000', description: 'Crown' })).status, 403, 'secretary cannot set costs');
    r = await admin('POST', '/api/charges', { patient_id: wpid, appointment_id: wappt, amount: '4000', description: 'Composite build-up 11' });   // visit finished: only the admin corrects it
    assert.equal(r.status, 200); assert.equal(r.data.amount_cents, 400000); assert.ok(r.data.visit_id, 'cost linked to the visit');
    const chId = r.data.id;
    r = await admin('POST', '/api/charges', { patient_id: wpid, amount: '1000', description: 'Whitening plan' });
    assert.equal(r.status, 200); assert.equal(r.data.visit_id, null);
    assert.equal((await dent('POST', '/api/charges', { patient_id: wpid, amount: '1000' })).status, 400, 'cost needs a description');
    r = await sec('GET', `/api/appointments/${wappt}/visit`);
    assert.equal(r.data.charges.length, 1);
    assert.deepEqual(r.data.account, { charged_cents: 500000, paid_cents: 250000, balance_cents: 250000, insurance_pending_cents: 0, insurance_cleared_cents: 0 }, 'balance = costs - payments');
    r = await sec('GET', `/api/patients/${wpid}`);
    assert.equal(r.data.account.balance_cents, 250000);
    r = await sec('GET', '/api/balances');
    assert.ok(r.data.some((b) => b.id === wpid && b.balance_cents === 250000), 'listed as owing');
    assert.equal((await sec('PUT', `/api/charges/${chId}`, { amount: '1', description: 'x' })).status, 403);
    r = await admin('PUT', `/api/charges/${chId}`, { amount: '3000', description: 'Composite build-up 11' });
    assert.equal(r.data.amount_cents, 300000);
    r = await dent('GET', `/api/patients/${wpid}/timeline`);
    assert.equal(r.data.account.balance_cents, 150000);
    assert.equal(r.data.entries.find((e) => e.visit).visit.charges.length, 1);
    assert.ok(r.data.entries.some((e) => e.charge && e.charge.description === 'Whitening plan'), 'cost outside a visit listed');
    await sec('POST', '/api/payments', { patient_id: wpid, amount: '1500', method_id: cash2, paid_on: '2026-12-14', description: 'Final part' });
    r = await sec('GET', '/api/balances');
    assert.ok(!r.data.some((b) => b.id === wpid), 'fully paid patients drop off the list');
    assert.equal((await dent('DELETE', `/api/charges/${chId}`)).status, 200, 'finished visit: the dentist can still correct its cost');
    // insurance patient: the secretary enters the cost, the dentist can't
    const insP = (await sec('POST', '/api/patients', { first_name: 'Ivy', last_name: 'Insured', payer_type: 'insurance_treatment', insurance_provider: 'SHA' })).data.id;
    assert.equal((await dent('POST', '/api/charges', { patient_id: insP, amount: '800', description: 'Scaling' })).status, 403, 'dentist does not cost insurance patients');
    r = await sec('POST', '/api/charges', { patient_id: insP, amount: '800', description: 'Scaling' });
    assert.equal(r.status, 200, 'secretary costs insurance patients');
    assert.equal((await sec('PUT', `/api/charges/${r.data.id}`, { amount: '900', description: 'Scaling' })).data.amount_cents, 90000);
    assert.equal((await admin('DELETE', `/api/charges/${r.data.id}`)).status, 200, 'admin may correct any cost');
    // insurance claims: billed to the insurer, not the patient; cleared when paid, rejected -> patient pays
    r = await sec('POST', '/api/charges', { patient_id: insP, amount: '5000', description: 'Crown 21', billed_to: 'insurance', claim_ref: 'APP-9' });
    assert.equal(r.status, 200); assert.equal(r.data.billed_to, 'insurance'); assert.equal(r.data.claim_status, 'pending'); assert.equal(r.data.insurer, 'SHA');
    const claimA = r.data.id;
    const claimB = (await sec('POST', '/api/charges', { patient_id: insP, amount: '1000', description: 'X-ray', billed_to: 'insurance' })).data.id;
    await sec('POST', '/api/charges', { patient_id: insP, amount: '300', description: 'Co-pay', billed_to: 'patient' });
    r = await sec('GET', `/api/patients/${insP}`);
    assert.equal(r.data.account.balance_cents, 30000, 'claims are not owed by the patient');
    assert.equal(r.data.account.insurance_pending_cents, 600000);
    assert.equal((await dent('GET', '/api/claims')).status, 403, 'not the dentist');
    assert.equal((await sec('GET', '/api/claims')).status, 200, 'the front desk has the claims page too');
    r = await sec('GET', '/api/insurance-due');
    assert.equal(r.status, 200, 'Payments page lists insurance to be claimed'); assert.ok(r.data.claims.some((c) => c.id === claimA)); assert.ok(r.data.total_cents >= 600000);
    assert.equal((await anon('GET', '/api/insurance-due')).status, 401);
    r = await admin('GET', '/api/claims');
    assert.ok(r.data.claims.some((c) => c.id === claimA)); assert.ok(r.data.by_insurer.some((x) => x.name === 'SHA'));
    assert.equal((await sec('POST', '/api/charges', { patient_id: wpid, amount: '1', description: 'x', billed_to: 'insurance' })).status, 403, 'cash patient: not the secretary');
    assert.equal((await dent('POST', '/api/charges', { patient_id: wpid, amount: '1', description: 'x', billed_to: 'insurance' })).status, 400, 'cash patients have no insurer');
    r = await admin('POST', `/api/claims/${claimA}/clear`, { cleared_on: '2026-12-20', claim_ref: 'REM-1' });
    assert.equal(r.data.claim_status, 'cleared'); assert.equal(r.data.claim_ref, 'REM-1');
    assert.equal((await admin('POST', `/api/claims/${claimA}/clear`, {})).status, 400, 'cleared once');
    assert.equal((await sec('PUT', `/api/charges/${claimA}`, { amount: '1', description: 'x' })).status, 400, 'paid claims are fixed');
    r = await admin('POST', `/api/claims/${claimB}/reject`, { note: 'Not covered' });
    assert.equal(r.data.claim_status, 'rejected'); assert.equal(r.data.billed_to, 'patient');
    r = await sec('GET', `/api/patients/${insP}`);
    assert.equal(r.data.account.balance_cents, 130000, 'rejected claim moves to the patient');
    assert.equal(r.data.account.insurance_pending_cents, 0); assert.equal(r.data.account.insurance_cleared_cents, 500000);
    assert.equal((await admin('GET', '/api/claims?status=rejected')).data.claims.length, 1);
    assert.equal((await admin('DELETE', `/api/patients/${insP}`)).status, 200);
    assert.equal((await admin('DELETE', `/api/patients/${wpid}`)).status, 200);

    // Double booking: a dentist can't have two appointments at the same time; check-in warns and can override
    const staffList = (await sec('GET', '/api/staff')).data;
    const joeId = staffList.find((x) => x.full_name === 'drjoe').id, annId = staffList.find((x) => x.full_name === 'drann').id;
    const adminStaffId = staffList.find((x) => x.full_name === 'Dr Admin').id;
    const pA = (await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Ali', last_name: 'One' })).data.id;
    const pB = (await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Bea', last_name: 'Two' })).data.id;
    assert.equal((await sec('POST', '/api/appointments', { patient_id: pA, start_at: '2099-02-01T10:00', duration_min: 60, dentist_id: adminStaffId })).status, 400, 'the admin is not a dentist');
    r = await sec('POST', '/api/appointments', { patient_id: pA, start_at: '2099-02-01T10:00', duration_min: 60, dentist_id: joeId });
    assert.equal(r.status, 200); const bookA = r.data.id;
    r = await sec('POST', '/api/appointments', { patient_id: pB, start_at: '2099-02-01T10:30', duration_min: 30, dentist_id: joeId });
    assert.equal(r.status, 409, 'overlapping booking refused'); assert.ok(r.data.conflict.hard); assert.match(r.data.error, /drjoe already has Ali One at 10:00/);
    assert.equal((await sec('POST', '/api/appointments', { patient_id: pB, start_at: '2099-02-01T10:30', duration_min: 30, dentist_id: joeId, override: true })).status, 409, 'no override for bookings');
    assert.equal((await sec('POST', '/api/appointments', { patient_id: pB, start_at: '2099-02-01T11:00', dentist_id: joeId })).status, 200, 'back-to-back is fine');
    assert.equal((await sec('POST', '/api/appointments', { patient_id: pB, start_at: '2099-02-01T10:30', dentist_id: annId })).status, 200, 'another dentist is free');
    r = await sec('PUT', `/api/appointments/${bookA}`, { start_at: '2099-02-01T10:45' });
    assert.equal(r.status, 409, 'moving into another booking refused');
    // another dentist sees the appointment in the list but cannot open or change it
    assert.ok((await dent2('GET', '/api/appointments?date=2099-02-01')).data.some((x) => x.id === bookA), 'listed for every dentist');
    r = await dent2('GET', `/api/appointments/${bookA}/visit`);
    assert.equal(r.status, 403, 'not their appointment'); assert.match(r.data.error, /drjoe/);
    assert.equal((await dent2('PUT', `/api/appointments/${bookA}`, { reason: 'x' })).status, 403);
    assert.equal((await dent2('POST', '/api/charges', { patient_id: pA, appointment_id: bookA, amount: '10', description: 'x' })).status, 403);
    assert.equal((await dent('GET', `/api/appointments/${bookA}/visit`)).status, 200, 'own appointment opens');
    assert.equal((await sec('PUT', `/api/appointments/${bookA}`, { status: 'cancelled' })).status, 200);
    assert.equal((await sec('POST', '/api/appointments', { patient_id: pB, start_at: '2099-02-01T10:00', dentist_id: joeId, duration_min: 15 })).status, 200, 'cancelled slots are free again');
    {   // VIP is set on the patient (registration / Edit patient) with a short reason; their appointments carry it
      assert.equal((await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Vee', last_name: 'Aipee', vip: true })).status, 400, 'a VIP needs a reason');
      const vp = (await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Vee', last_name: 'Aipee', vip: true, vip_note: 'Board member' })).data;
      assert.equal(vp.vip, 1); assert.equal(vp.vip_note, 'Board member');
      const va = (await sec('POST', '/api/appointments', { patient_id: vp.id, start_at: '2099-02-03T10:00' })).data;
      assert.equal(va.patient_vip, 1); assert.equal(va.patient_vip_note, 'Board member', 'the booking shows the patient is VIP');
      assert.ok((await sec('GET', '/api/patients?q=Aipee')).data[0].vip, 'patient list shows VIP');
      const vu = (await sec('PUT', `/api/patients/${vp.id}`, { payer_type: 'cash', first_name: 'Vee', last_name: 'Aipee', vip: false, vip_note: 'x' })).data;
      assert.equal(vu.vip, 0); assert.equal(vu.vip_note, null, 'not VIP any more: no reason kept');
      // a title / label for any patient, VIP or not
      const tu = (await sec('PUT', `/api/patients/${vp.id}`, { payer_type: 'cash', first_name: 'Vee', last_name: 'Aipee', title: 'Pastor' })).data;
      assert.equal(tu.title, 'Pastor'); assert.equal(tu.vip, 0, 'a title without VIP');
      assert.equal((await sec('GET', `/api/appointments?patient_id=${vp.id}`)).data[0].patient_title, 'Pastor', 'bookings carry the title');
      assert.equal((await sec('GET', '/api/patients?q=Aipee')).data[0].title, 'Pastor', 'patient list shows the title');
      assert.equal((await sec('PUT', `/api/patients/${vp.id}`, { payer_type: 'cash', first_name: 'Vee', last_name: 'Aipee' })).data.title, null, 'cleared when left empty');
      assert.equal((await admin('DELETE', `/api/patients/${vp.id}`)).status, 200);
    }
    // Red list: a missed appointment red-lists the patient; front-desk bookings then wait for a dentist's approval
    const rp = (await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Red', last_name: 'Listed' })).data.id;
    const miss = (await sec('POST', '/api/appointments', { patient_id: rp, start_at: '2099-03-01T09:00', dentist_id: joeId })).data;
    assert.equal(miss.status, 'scheduled', 'not red-listed yet: booked straight away');
    assert.equal((await sec('PUT', `/api/appointments/${miss.id}`, { status: 'no_show' })).data.status, 'no_show', 'front desk marks it missed');
    r = await sec('GET', `/api/patients/${rp}`); assert.ok(r.data.redlisted_at, 'missed -> red-listed'); assert.match(r.data.redlist_note, /Missed the appointment of 1 Mar 2099, 09:00/);
    const req = (await sec('POST', '/api/appointments', { patient_id: rp, start_at: '2099-03-02T09:00', dentist_id: joeId, reason: 'Retry' })).data;
    assert.equal(req.status, 'requested', 'front-desk booking waits for approval');
    assert.equal((await sec('POST', '/api/appointments', { patient_id: pB, start_at: '2099-03-02T09:00', dentist_id: joeId })).status, 409, 'a booking waiting for approval holds its slot');
    assert.ok((await dent('GET', '/api/appointment-requests')).data.some((x) => x.id === req.id), 'the dentist sees the request');
    assert.ok(!(await dent2('GET', '/api/appointment-requests')).data.some((x) => x.id === req.id), 'another dentist does not');
    assert.equal((await sec('PUT', `/api/appointments/${req.id}`, { status: 'scheduled' })).status, 403, 'the front desk cannot approve');
    assert.equal((await sec('PUT', `/api/appointments/${req.id}`, { status: 'waiting' })).status, 403, 'nor skip the approval');
    assert.equal((await dent2('PUT', `/api/appointments/${req.id}`, { status: 'scheduled' })).status, 403, 'only that dentist approves');
    assert.equal((await dent('PUT', `/api/appointments/${req.id}`, { status: 'scheduled' })).data.status, 'scheduled', 'the dentist approves');
    assert.equal((await sec('GET', `/api/patients/${rp}`)).data.redlisted_at, null, 'approving takes them off the red list');
    await sec('PUT', `/api/appointments/${miss.id}`, { status: 'scheduled' }); await sec('PUT', `/api/appointments/${miss.id}`, { status: 'no_show' });   // red-listed again for the checks below
    const req2 = (await sec('POST', '/api/appointments', { patient_id: rp, start_at: '2099-03-03T09:00' })).data;
    assert.equal((await sec('PUT', `/api/appointments/${req2.id}`, { status: 'cancelled' })).data.status, 'cancelled', 'a request can be declined / cancelled');
    assert.equal((await dent('POST', '/api/appointments', { patient_id: rp, start_at: '2099-03-04T09:00', dentist_id: joeId })).data.status, 'scheduled', 'a dentist booking needs no approval');
    assert.equal((await sec('PUT', `/api/appointments/${req.id}`, { status: 'requested' })).status, 400, 'cannot be put back to waiting for approval');
    assert.equal((await sec('POST', `/api/patients/${rp}/redlist/clear`, {})).status, 403, 'the front desk cannot lift the red list');
    assert.equal((await dent('POST', `/api/patients/${rp}/redlist/clear`, {})).data.redlisted_at, null, 'a dentist can');
    await sec('PUT', `/api/appointments/${miss.id}`, { status: 'scheduled' }); await sec('PUT', `/api/appointments/${miss.id}`, { status: 'no_show' });
    assert.ok((await sec('GET', `/api/patients/${rp}`)).data.redlisted_at, 'missing again red-lists again');
    const walk = (await sec('POST', '/api/appointments', { patient_id: rp, start_at: 'now', status: 'waiting', dentist_id: joeId, override: true })).data;
    assert.equal(walk.status, 'waiting', 'a red-listed patient who turns up can still be checked in');
    await dent('PUT', `/api/appointments/${walk.id}`, { status: 'in_chair' });
    assert.equal((await sec('GET', `/api/patients/${rp}`)).data.redlisted_at, null, 'attending takes them off the red list');
    // A booked appointment whose time has passed is marked missed automatically (and red-lists the patient)
    const lp = (await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Late', last_name: 'Comer' })).data.id;
    const past = (await sec('POST', '/api/appointments', { patient_id: lp, start_at: '2020-01-06T09:00', dentist_id: joeId })).data;
    const future = (await sec('POST', '/api/appointments', { patient_id: lp, start_at: '2099-04-01T09:00', dentist_id: joeId })).data;
    r = await sec('GET', '/api/appointments?date=2020-01-06');
    assert.equal(r.data.find((x) => x.id === past.id).status, 'no_show', 'time passed -> missed');
    assert.equal((await sec('GET', '/api/appointments?date=2099-04-01')).data.find((x) => x.id === future.id).status, 'scheduled', 'future bookings untouched');
    {   // started 5 minutes ago, 30 minutes long: still within its slot, so not missed yet
      const t = new Date(Date.now() - 5 * 60000); const p2 = (n) => String(n).padStart(2, '0');
      const st = `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())}T${p2(t.getHours())}:${p2(t.getMinutes())}`;
      const lp2 = (await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'In', last_name: 'Slot' })).data.id;
      const cur = (await sec('POST', '/api/appointments', { patient_id: lp2, start_at: st, duration_min: 30 })).data;
      assert.equal((await sec('GET', `/api/appointments?date=${st.slice(0, 10)}`)).data.find((x) => x.id === cur.id).status, 'scheduled', 'not missed until the slot is over');
      assert.equal((await admin('DELETE', `/api/patients/${lp2}`)).status, 200);
    }
    r = await sec('GET', `/api/patients/${lp}`); assert.ok(r.data.redlisted_at, 'auto-missed -> red-listed'); assert.match(r.data.redlist_note, /6 Jan 2020, 09:00/);
    // they turn up late: check-in offers the missed booking, which can be marked arrived
    r = await sec('POST', '/api/appointments', { patient_id: lp, start_at: '2020-01-06T09:20', status: 'waiting', dentist_id: joeId });
    assert.equal(r.status, 409); assert.equal(r.data.conflict.booked.id, past.id, 'the missed booking is offered'); assert.match(r.data.error, /arrived late/);
    assert.equal((await sec('PUT', `/api/appointments/${past.id}`, { status: 'waiting' })).data.status, 'waiting', 'missed -> arrived late');
    assert.equal((await sec('GET', '/api/appointments?date=2020-01-06')).data.find((x) => x.id === past.id).status, 'waiting', 'an arrived patient is not re-marked missed');
    assert.equal((await admin('DELETE', `/api/patients/${lp}`)).status, 200);
    assert.equal((await admin('DELETE', `/api/patients/${rp}`)).status, 200);
    // check-in now: dentist busy -> warning, override allowed
    r = await sec('POST', '/api/appointments', { patient_id: pA, start_at: 'now', status: 'waiting', dentist_id: annId });
    assert.equal(r.status, 200);
    r = await sec('POST', '/api/appointments', { patient_id: pB, start_at: 'now', status: 'waiting', dentist_id: annId });
    assert.equal(r.status, 409, 'check-in warns about the busy dentist'); assert.equal(r.data.conflict.clashes.length, 1); assert.ok(!r.data.conflict.hard);
    r = await sec('POST', '/api/appointments', { patient_id: pB, start_at: 'now', status: 'waiting', dentist_id: annId, override: true });
    assert.equal(r.status, 200, 'override checks in anyway');
    r = await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Cy', last_name: 'Three', check_in: true, check_in_dentist_id: annId });
    assert.equal(r.status, 409, 'registration + check-in warns too');
    assert.equal((await sec('GET', '/api/patients?q=Three')).data.length, 0, 'nothing saved until confirmed');
    r = await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Cy', last_name: 'Three', check_in: true, check_in_dentist_id: annId, override: true });
    assert.equal(r.status, 200); assert.ok(r.data.checked_in_appointment_id);
    // check-in of a patient who already has a booking today -> pointed to it
    const later = new Date(Date.now() + 3 * 3600e3); const pad2 = (n) => String(n).padStart(2, '0');
    const laterAt = `${later.getFullYear()}-${pad2(later.getMonth() + 1)}-${pad2(later.getDate())}T${pad2(later.getHours())}:${pad2(later.getMinutes())}`;
    const pC = (await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Di', last_name: 'Four' })).data.id;
    if (laterAt.slice(0, 10) === new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)) {
      const bk = (await sec('POST', '/api/appointments', { patient_id: pC, start_at: laterAt, dentist_id: joeId })).data.id;
      r = await sec('POST', '/api/appointments', { patient_id: pC, start_at: 'now', status: 'waiting' });
      assert.equal(r.status, 409); assert.equal(r.data.conflict.booked.id, bk, 'today\'s booking offered');
    }
    // a patient for "any dentist" can be opened by every dentist; calling them in assigns the dentist
    const pD = (await sec('POST', '/api/patients', { payer_type: 'cash', first_name: 'Ed', last_name: 'Five' })).data.id;
    const anyAppt = (await sec('POST', '/api/appointments', { patient_id: pD, start_at: 'now', status: 'waiting', override: true })).data.id;
    assert.equal((await dent2('GET', `/api/appointments/${anyAppt}/visit`)).status, 200);
    r = await dent2('PUT', `/api/appointments/${anyAppt}`, { status: 'in_chair' });
    assert.equal(r.status, 200); assert.equal(r.data.dentist_id, annId, 'called in -> theirs');
    assert.equal((await dent('GET', `/api/appointments/${anyAppt}/visit`)).status, 403, 'now only for that dentist');
    assert.equal((await admin('DELETE', `/api/patients/${pD}`)).status, 200);
    for (const x of [pA, pB, pC, (await sec('GET', '/api/patients?q=Three')).data[0].id]) assert.equal((await admin('DELETE', `/api/patients/${x}`)).status, 200);

    // Patient record shows everything
    r = await dent('GET', `/api/patients/${pid}`);
    assert.equal(r.data.image_count, 1); assert.equal(r.data.visit_count, 1); assert.equal(r.data.note_count, 1);
    assert.equal(r.data.record_count, 3);
    assert.equal(r.data.payment_count, 1);

    // Live updates reached the dentist
    await new Promise((res) => setTimeout(res, 300));
    const types = events.map((e) => e.type);
    assert.ok(types.includes('patient') && types.includes('appointment') && types.includes('image'), `events: ${types}`);
    assert.ok(events.some((e) => e.by === 'amina' && /registered Jane Doe/.test(e.summary)));

    // Admin deactivates secretary -> her session dies at once
    const users = (await admin('GET', '/api/users')).data;
    const aminaId = users.find((u) => u.username === 'amina').id;
    assert.equal((await admin('PUT', `/api/users/${aminaId}`, { active: false })).status, 200);
    assert.equal((await sec('GET', '/api/me')).status, 401);
    const adminId = users.find((u) => u.username === 'admin').id;
    assert.equal((await admin('PUT', `/api/users/${adminId}`, { role: 'dentist' })).status, 400, 'last admin protected');

    // Audit + backups + deletion
    r = await admin('GET', '/api/audit');
    assert.ok(r.data.length >= 8);
    r = await admin('POST', '/api/backups');
    assert.equal(r.status, 200); assert.ok(fs.existsSync(path.join(r.data.path, 'dentosense.db')));
    r = await admin('GET', '/api/backups/download');
    assert.equal(r.status, 200); assert.equal(r.data.subarray(0, 15).toString(), 'SQLite format 3');
    assert.equal((await admin('DELETE', `/api/patients/${pid}`)).status, 200);
    assert.equal((await admin('GET', `/api/patients/${pid}`)).status, 404);
    assert.ok(!fs.existsSync(path.join(dataDir, 'uploads', String(pid))), 'patient images removed from disk');
    assert.equal(fs.readdirSync(path.join(dataDir, 'uploads', 'records')).length, 0, 'their old record files removed too');

    // Static files and path traversal
    r = await anon('GET', '/');
    assert.equal(r.status, 200);
    r = await anon('GET', '/..%2fserver.js');
    assert.equal(r.status, 404);

    ac.abort();
    console.log('All smoke tests passed.');
  } finally {
    srv.kill();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
