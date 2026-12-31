'use strict';
/**
 * DentoSense — dental clinic management server.
 *
 * Zero dependencies: runs on plain Node.js (v22.13+) using the built-in SQLite module.
 * ONE computer in the clinic runs this server. Every other computer / tablet / phone on the
 * same network (Wi-Fi or cable) opens it in a web browser. No internet connection is needed.
 *
 * Layout on disk (everything lives inside the app folder, so copying the folder copies it all):
 *   data/dentosense.db      the database (patients, visits, appointments, users, audit log)
 *   data/uploads/<id>/...   photos, X-rays and documents, one folder per patient
 *   data/backups/...        automatic daily copies of the database + manual full backups
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { exec } = require('node:child_process');
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch {
  console.error(`\n  DentoSense needs Node.js 22.13 or newer (this computer has ${process.version}).` +
    '\n  Use the bundled runtime (run tools\\make-portable.ps1) or install a newer Node.js from https://nodejs.org\n');
  process.exit(1);
}

const VERSION = require('./package.json').version;
const ROOT = __dirname;

// ---------------------------------------------------------------------------
// Configuration (config.json next to this file; environment variables override)
// ---------------------------------------------------------------------------
let fileConfig = {};
try { fileConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); }
catch (e) { if (e.code !== 'ENOENT') console.warn('config.json could not be read:', e.message); }

const resolveDir = (p, fallback) => path.resolve(ROOT, p && String(p).trim() ? p : fallback);
const CONFIG = {
  clinicName: fileConfig.clinicName || 'DentoSense Dental Clinic',
  port: Number(process.env.PORT || fileConfig.port || 3000),
  openBrowser: process.env.NO_BROWSER ? false : fileConfig.openBrowserOnStart !== false,
  sessionHours: Number(fileConfig.sessionHours || 12),
  dailyBackupsToKeep: Number(fileConfig.dailyBackupsToKeep || 30),
};
const DATA_DIR = resolveDir(process.env.DENTOSENSE_DATA || fileConfig.dataDir, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const BACKUP_DIR = resolveDir(fileConfig.backupDir, path.join(DATA_DIR, 'backups'));
const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_JSON = 1024 * 1024;          // 1 MB
const MAX_UPLOAD = 40 * 1024 * 1024;   // 40 MB per file

for (const d of [DATA_DIR, UPLOAD_DIR, BACKUP_DIR]) fs.mkdirSync(d, { recursive: true });

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
const db = new DatabaseSync(path.join(DATA_DIR, 'dentosense.db'));
db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`);
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','dentist','secretary','assistant','paymaster')),
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS patients (
  id INTEGER PRIMARY KEY,
  file_no TEXT UNIQUE,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  gender TEXT, dob TEXT, phone TEXT, alt_phone TEXT, email TEXT, address TEXT,
  occupation TEXT, national_id TEXT,
  emergency_name TEXT, emergency_phone TEXT,
  insurance_provider TEXT, insurance_number TEXT,
  allergies TEXT, medical_history TEXT, medications TEXT,
  referred_by TEXT, notes TEXT,
  created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_patients_name ON patients(last_name, first_name);
CREATE INDEX IF NOT EXISTS idx_patients_updated ON patients(updated_at);
CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  visit_date TEXT NOT NULL,
  complaint TEXT, diagnosis TEXT, treatment TEXT, teeth TEXT, notes TEXT,
  dentist_id INTEGER REFERENCES users(id),
  created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_visits_patient ON visits(patient_id, visit_date);
CREATE TABLE IF NOT EXISTS doctor_notes (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  author_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_patient ON doctor_notes(patient_id, created_at);
CREATE TABLE IF NOT EXISTS images (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  stored_name TEXT NOT NULL,
  original_name TEXT, mime TEXT NOT NULL, size INTEGER NOT NULL,
  category TEXT, tooth TEXT, caption TEXT,
  uploaded_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_images_patient ON images(patient_id, created_at);
CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  start_at TEXT NOT NULL,
  duration_min INTEGER NOT NULL DEFAULT 30,
  dentist_id INTEGER REFERENCES users(id),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled',
  created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_appt_start ON appointments(start_at);
CREATE INDEX IF NOT EXISTS idx_appt_patient ON appointments(patient_id);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  user_id INTEGER, user_name TEXT,
  action TEXT NOT NULL, entity TEXT, entity_id INTEGER, details TEXT
);
-- Old paper records archive. A record is either linked to a registered patient (patient_id),
-- or only carries the name written on it (patient_name) until someone links it.
CREATE TABLE IF NOT EXISTS old_records (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER REFERENCES patients(id) ON DELETE CASCADE,
  patient_name TEXT,
  stored_name TEXT NOT NULL,
  original_name TEXT, mime TEXT NOT NULL, size INTEGER NOT NULL,
  category TEXT, record_date TEXT, caption TEXT,
  uploaded_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_old_records_patient ON old_records(patient_id);
-- Payments. Amounts are stored in cents (whole numbers) so totals never have rounding errors.
CREATE TABLE IF NOT EXISTS payment_methods (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  paid_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  method_id INTEGER REFERENCES payment_methods(id),
  method_name TEXT NOT NULL,
  description TEXT, reference TEXT,
  received_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_patient ON payments(patient_id);
CREATE INDEX IF NOT EXISTS idx_payments_date ON payments(paid_on);
-- Treatment costs: what the patient owes. Only a dentist or the admin sets them; payments (which can be made in
-- parts, over several visits) reduce the balance. Balance = all costs - all payments of the patient.
CREATE TABLE IF NOT EXISTS charges (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  visit_id INTEGER REFERENCES visits(id) ON DELETE SET NULL,
  charged_on TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  description TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_charges_patient ON charges(patient_id);
CREATE INDEX IF NOT EXISTS idx_charges_visit ON charges(visit_id);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
`);

// One visit = one trip through the queue. Notes, payments and photos taken during it all point to the same
// visit, so the patient file can show each visit as one entry. (Columns are added this way so that
// existing databases are upgraded in place, keeping their data.)
function addColumn(table, column, definition) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
addColumn('visits', 'appointment_id', 'INTEGER REFERENCES appointments(id) ON DELETE SET NULL');
// investigations done, what the front desk should charge, and medicine given / prescribed
addColumn('visits', 'investigations', 'TEXT');
addColumn('visits', 'examination', 'TEXT');
addColumn('visits', 'treatment_plan', 'TEXT');   // planned treatment (may span several visits)
addColumn('visits', 'patient_notes', 'TEXT');    // other notes about the patient for this visit
// VIP appointments: flagged when booking, with a short reason the team sees on the card
addColumn('appointments', 'vip', 'INTEGER NOT NULL DEFAULT 0');
addColumn('appointments', 'vip_note', 'TEXT');
// VIP is a property of the patient (set at registration / Edit patient), with a short reason
addColumn('patients', 'vip', 'INTEGER NOT NULL DEFAULT 0');
addColumn('patients', 'vip_note', 'TEXT');
// a short title / label for the patient (e.g. Staff, Pastor, Board member), shown beside their name like VIP
addColumn('patients', 'title', 'TEXT');
// insurance approval during a visit: the dentist sends an insurance patient to the front desk for the insurer's approval,
// the desk sends them back with the outcome (approved / denied / to be done another day)
addColumn('appointments', 'approval_status', 'TEXT');    // pending | approved | denied | later
addColumn('appointments', 'approval_request', 'TEXT');   // what the dentist needs approved
addColumn('appointments', 'approval_reply', 'TEXT');     // the front desk's note (approval no., reason denied, when)
addColumn('appointments', 'approval_plan', 'TEXT');      // the treatment plan and what to charge, as sent with the request
addColumn('appointments', 'approval_billing', 'TEXT');
// today: the secretary gets the approval now and sends the patient back to the dentist;
// later: approval another day: the secretary requests it and may end the visit, the patient comes back once approved
addColumn('appointments', 'approval_mode', 'TEXT');
// the front desk can send a patient back from payment to the dentist to correct a mistake, with the reason (cleared when the dentist returns them)
addColumn('appointments', 'return_note', 'TEXT');
// Reminders to contact a patient (recall, review), set by the dentist during a visit; listed for every role on the Reminders page
db.exec(`CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  appointment_id INTEGER REFERENCES appointments(id) ON DELETE SET NULL,
  due_on TEXT NOT NULL,
  note TEXT,
  created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL,
  done_at TEXT, done_by INTEGER REFERENCES users(id), done_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(done_at, due_on);
CREATE INDEX IF NOT EXISTS idx_reminders_patient ON reminders(patient_id);`);   // clinical examination findings (between complaint and investigations)
// Red list: a patient who missed an appointment. While red-listed, bookings made by the front desk wait for a dentist's approval.
addColumn('patients', 'redlisted_at', 'TEXT');
// how much the insurer covers for this patient (shown to the dentist during the visit)
addColumn('patients', 'insurance_limit_cents', 'INTEGER');
addColumn('patients', 'redlist_note', 'TEXT');
addColumn('visits', 'billing', 'TEXT');
addColumn('visits', 'medicine', 'TEXT');
addColumn('payments', 'visit_id', 'INTEGER REFERENCES visits(id) ON DELETE SET NULL');
// which dentist a payment counts for: a visit payment follows the visit's dentist; a payment made later
// (not on a visit) stores its own, by default the dentist of the patient's last visit
addColumn('payments', 'dentist_id', 'INTEGER REFERENCES users(id)');
// insurance patients: the insurance limit is entered by the front desk on each arrival, for that visit
addColumn('appointments', 'visit_limit_cents', 'INTEGER');
addColumn('appointments', 'visit_limit_hidden', 'INTEGER NOT NULL DEFAULT 0');   // 1 = the insurer does not disclose the limit, 2 = already billed to the insurer
// a visit with nothing to charge: "already_billed" (charged on an earlier visit) or "no_bill" (free), with an optional note
addColumn('visits', 'bill_status', 'TEXT');
addColumn('visits', 'bill_note', 'TEXT');
addColumn('images', 'visit_id', 'INTEGER REFERENCES visits(id) ON DELETE SET NULL');
// How the patient pays: insurance covering treatment, insurance covering consultation only, or cash / other
addColumn('patients', 'payer_type', 'TEXT');
// Insurance claims: a cost billed to the insurance company instead of the patient. It waits as 'pending' until the
// insurer pays ('cleared'); if the insurer refuses ('rejected') it is moved onto the patient's own bill.
addColumn('charges', 'billed_to', "TEXT NOT NULL DEFAULT 'patient'");
addColumn('charges', 'claim_status', 'TEXT');
addColumn('charges', 'insurer', 'TEXT');
addColumn('charges', 'claim_ref', 'TEXT');
addColumn('charges', 'cleared_on', 'TEXT');
addColumn('charges', 'cleared_by', 'INTEGER REFERENCES users(id)');
addColumn('charges', 'claim_note', 'TEXT');
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_visits_appt ON visits(appointment_id) WHERE appointment_id IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_payments_visit ON payments(visit_id);
         CREATE INDEX IF NOT EXISTS idx_images_visit ON images(visit_id);`);

// Default payment options on first start; the admin can rename, hide, delete or add more.
if (db.prepare(`SELECT COUNT(*) AS n FROM payment_methods`).get().n === 0) {
  const ins = db.prepare(`INSERT INTO payment_methods (name, sort, created_at) VALUES (?,?,?)`);
  ['Cash', 'Mobile money', 'Card', 'Bank transfer', 'Cheque'].forEach((n, i) => ins.run(n, i, new Date().toISOString()));
}

const RECORDS_DIR = path.join(UPLOAD_DIR, 'records');
fs.mkdirSync(RECORDS_DIR, { recursive: true });

// Upgrade: an earlier test version kept old records inside the patient images (images.kind = 'record').
// Move any such rows and their files into the old_records archive. Safe to run on every start.
if (db.prepare(`PRAGMA table_info(images)`).all().some((c) => c.name === 'kind')) {
  for (const r of db.prepare(`SELECT * FROM images WHERE kind = 'record'`).all()) {
    const from = path.join(UPLOAD_DIR, String(r.patient_id), path.basename(r.stored_name));
    try { if (fs.existsSync(from)) fs.renameSync(from, path.join(RECORDS_DIR, path.basename(r.stored_name))); }
    catch (e) { console.warn('Could not move old record file', from, e.message); continue; }
    db.prepare(`INSERT INTO old_records (patient_id, stored_name, original_name, mime, size, category, record_date, caption, uploaded_by, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(r.patient_id, r.stored_name, r.original_name, r.mime, r.size, r.category,
      r.record_date ?? null, r.caption, r.uploaded_by, r.created_at, r.created_at);
    db.prepare(`DELETE FROM images WHERE id = ?`).run(r.id);
  }
}

// SQLite cannot change a CHECK rule, so a table whose rule changed is rebuilt once from its own stored definition
// (which includes every column added later), keeping all rows and indexes. Runs only while the old rule is there.
function changeCheck(table, oldRule, newRule) {
  const t = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
  if (!t || !t.sql.includes(oldRule)) return;
  const idx = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`).all(table).map((r) => r.sql);
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;');   // other tables keep pointing at the same name
  db.exec('BEGIN');
  try {
    db.exec(t.sql.replace(new RegExp(`CREATE TABLE (IF NOT EXISTS )?"?${table}"?`), `CREATE TABLE ${table}_rebuild`).replace(oldRule, newRule));
    db.exec(`INSERT INTO ${table}_rebuild SELECT * FROM ${table}; DROP TABLE ${table}; ALTER TABLE ${table}_rebuild RENAME TO ${table};`);
    for (const q of idx) db.exec(q);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  finally { db.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;'); }
}
// Upgrade: a payment may now be 0 (nothing paid, with the reason in its "For" note)
changeCheck('payments', 'CHECK (amount_cents > 0)', 'CHECK (amount_cents >= 0)');
// Upgrade: the payment master role
changeCheck('users', "CHECK (role IN ('admin','dentist','secretary','assistant'))", "CHECK (role IN ('admin','dentist','secretary','assistant','paymaster'))");

const stmtCache = new Map();
function st(sql) {
  let s = stmtCache.get(sql);
  if (!s) { s = db.prepare(sql); stmtCache.set(sql, s); }
  return s;
}
const fix = (p) => p.map((v) => (v === undefined ? null : v));
const all = (sql, ...p) => st(sql).all(...fix(p));
const get = (sql, ...p) => st(sql).get(...fix(p));
const run = (sql, ...p) => st(sql).run(...fix(p));
function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---------------------------------------------------------------------------
// Roles & permissions
// ---------------------------------------------------------------------------
// patients.delete: admin and dentists. visits.report: print the visit report without reading the notes on screen (secretary).
// Admin-only permissions: users.manage, visits.delete, records.write (upload/edit/delete
// old records), payments.options (payment options & currency),
// charges.write / charges.insurance (set/correct a treatment cost): for cash / other patients the dentist sets the cost,
// for insurance patients the secretary does; the admin may do either (see assertCanSetCost),
// audit.read, backup.manage
// The admin runs the clinic but is not a dentist: no writing of clinical notes or doctor's notes, and an admin
// cannot be chosen as the dentist of an appointment. The admin can still read the notes and sets treatment costs.
const ROLES = {
  admin: ['users.manage', 'audit.read', 'backup.manage', 'patients.read', 'patients.write', 'patients.delete',
    'visits.read', 'visits.delete', 'notes.read', 'images.read', 'images.write', 'images.delete', 'records.read', 'records.write',
    'payments.read', 'payments.write', 'payments.options', 'charges.write', 'claims.manage', 'appointments.read', 'appointments.write', 'redlist.manage'],
  dentist: ['patients.read', 'patients.write', 'patients.delete', 'visits.read', 'visits.write', 'notes.read', 'notes.write',
    'images.read', 'images.write', 'images.delete', 'records.read', 'payments.read', 'charges.write',
    'appointments.read', 'appointments.write', 'redlist.manage'],
  secretary: ['patients.read', 'patients.write', 'payments.read', 'payments.write', 'charges.insurance', 'claims.manage', 'images.read', 'visits.report',   // photos view-only, prints visit reports; front desk handles bills, payments and insurance claims
    'appointments.read', 'appointments.write'],
  assistant: ['patients.read', 'visits.read', 'notes.read', 'images.read', 'images.write', 'records.read',
    'appointments.read'],
  // one built-in account (username paymaster) with a fixed password: the only one who corrects, removes or adds any payment
  paymaster: ['patients.read', 'payments.read', 'payments.write', 'payments.edit'],
};
const can = (user, perm) => {
  const p = ROLES[user.role] || [];
  return p.includes('*') || p.includes(perm);
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
const nowIso = () => new Date().toISOString();
const pad = (n, w = 2) => String(n).padStart(w, '0');
const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localDateTime = (d = new Date()) => `${localDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

function str(v, max = 500) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (s.length > max) throw new HttpError(400, `A field is too long (max ${max} characters).`);
  return s;
}
function required(v, label, max) {
  const s = str(v, max);
  if (!s) throw new HttpError(400, `${label} is required.`);
  return s;
}
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const isDateTime = (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s);
const intId = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Invalid id.');
  return n;
};
const likeTerm = (q) => `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(pw), Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}
// The payment master: one built-in account with a fixed password, kept in this file only as a scrypt hash (it can't be
// read back). It is created / restored on every start; nobody, the admin included, can edit it, reset its password or deactivate it.
const PAYMASTER = { username: 'paymaster', full_name: 'Payment Master',
  hash: process.env.DENTOSENSE_TEST_PAYMASTER_HASH || 'scrypt$06cb0047d03aa3f70afbb2ab638e9ff5$58d97acd209393ad3bdf122e19569ebb84d75747814f9b9c5c7eb1e37bdc64758e747210bdf7d7e8fb31cff41269d0739312994a3ba7793ae5e5e432c13b8c35' };
if (PAYMASTER.hash) {
  const u = get(`SELECT id FROM users WHERE username = ?`, PAYMASTER.username);
  if (!u) run(`INSERT INTO users (username, full_name, role, password_hash, created_at) VALUES (?,?,?,?,?)`, PAYMASTER.username, PAYMASTER.full_name, 'paymaster', PAYMASTER.hash, nowIso());
  else run(`UPDATE users SET full_name = ?, role = 'paymaster', password_hash = ?, active = 1 WHERE id = ?`, PAYMASTER.full_name, PAYMASTER.hash, u.id);
}
const FIXED_ACCOUNT = 'The payment master account is built in: its password is fixed and it cannot be changed, reset or deactivated.';
function checkNewPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 6) throw new HttpError(400, 'Password must be at least 6 characters.');
  if (pw.length > 200) throw new HttpError(400, 'Password is too long.');
}

function audit(user, action, entity, entityId, details) {
  run(`INSERT INTO audit_log (at, user_id, user_name, action, entity, entity_id, details) VALUES (?,?,?,?,?,?,?)`,
    nowIso(), user ? user.id : null, user ? user.full_name : null, action, entity, entityId ?? null,
    details ?? null);
}

const patientName = (id) => {
  const p = get(`SELECT first_name, last_name FROM patients WHERE id = ?`, id);
  return p ? `${p.first_name} ${p.last_name}` : `patient #${id}`;
};

// ---------------------------------------------------------------------------
// Live updates (Server-Sent Events): every open browser gets a message whenever data changes
// ---------------------------------------------------------------------------
const liveClients = new Set();
function broadcast(user, ev) {
  const msg = `data: ${JSON.stringify({ ...ev, by: user?.full_name, by_id: user?.id, at: nowIso() })}\n\n`;
  for (const c of liveClients) { try { c.res.write(msg); } catch { /* closed */ } }
}
function disconnectUser(userId) {
  for (const c of liveClients) {
    if (c.userId === userId) { try { c.res.write(`data: {"type":"logout"}\n\n`); c.res.end(); } catch { } liveClients.delete(c); }
  }
}
setInterval(() => { for (const c of liveClients) { try { c.res.write(': ping\n\n'); } catch { } } }, 25000).unref();

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
const COOKIE = 'ds_session';
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const ms = CONFIG.sessionHours * 3600 * 1000;
  run(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)`, token, userId, Date.now() + ms);
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ms / 1000}`);
}
function sessionUser(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const row = get(`SELECT s.token, s.expires_at, u.id, u.username, u.full_name, u.role
                   FROM sessions s JOIN users u ON u.id = s.user_id
                   WHERE s.token = ? AND u.active = 1`, token);
  if (!row || row.expires_at < Date.now()) return null;
  const ms = CONFIG.sessionHours * 3600 * 1000;
  if (row.expires_at - Date.now() < ms - 3600 * 1000) {        // slide the expiry at most once per hour
    run(`UPDATE sessions SET expires_at = ? WHERE token = ?`, Date.now() + ms, token);
  }
  return { id: row.id, username: row.username, full_name: row.full_name, role: row.role, token };
}
setInterval(() => run(`DELETE FROM sessions WHERE expires_at < ?`, Date.now()), 3600 * 1000).unref();

// Simple brute-force protection for the login form
const loginFailures = new Map();
function loginGuard(key) {
  const f = loginFailures.get(key);
  if (f && f.count >= 8 && Date.now() - f.last < 5 * 60 * 1000) {
    throw new HttpError(429, 'Too many failed attempts. Wait 5 minutes and try again.');
  }
}
function loginFailed(key) {
  const f = loginFailures.get(key) || { count: 0, last: 0 };
  if (Date.now() - f.last > 5 * 60 * 1000) f.count = 0;
  f.count++; f.last = Date.now();
  loginFailures.set(key, f);
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Upload is too large.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req, MAX_JSON);
  if (!buf.length) return {};
  try {
    const v = JSON.parse(buf.toString('utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch { throw new HttpError(400, 'Invalid JSON.'); }
}
function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const routes = [];
function route(method, pattern, perm, handler) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, perm, handler });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};
function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400).end(); return; }
  if (rel === '/') rel = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(404).end(); return; }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  });
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; connect-src 'self'; object-src 'none'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};

async function handle(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    return serveStatic(req, res, url.pathname);
  }
  // Every state-changing call must carry this header. Browsers do not let other websites
  // add custom headers to cross-site requests, so this blocks cross-site request forgery.
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-ds'] !== '1') {
    throw new HttpError(403, 'Missing request header.');
  }
  let match = null; let methodMismatch = false;
  for (const r of routes) {
    const m = r.re.exec(url.pathname);
    if (!m) continue;
    if (r.method !== req.method) { methodMismatch = true; continue; }
    match = { r, m }; break;
  }
  if (!match) throw new HttpError(methodMismatch ? 405 : 404, 'Not found.');
  const { r, m } = match;
  const params = {};
  r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
  const user = sessionUser(req);
  if (r.perm) {
    if (!user) throw new HttpError(401, 'Please log in.');
    if (r.perm !== 'auth' && !can(user, r.perm)) throw new HttpError(403, 'Your account does not have permission to do this.');
  }
  const ctx = {
    req, res, url, params, user,
    query: Object.fromEntries(url.searchParams),
    ip: req.socket.remoteAddress,
    body: () => readJson(req),
  };
  const result = await r.handler(ctx);
  if (res.headersSent || res.writableEnded) return;
  sendJson(res, 200, result === undefined ? { ok: true } : result);
}

// ---------------------------------------------------------------------------
// API: setup, auth, account
// ---------------------------------------------------------------------------
const userCount = () => get(`SELECT COUNT(*) AS n FROM users WHERE role <> 'paymaster'`).n;   // the built-in payment master doesn't count: setup still creates the first admin
const publicUser = (u) => ({ id: u.id, username: u.username, full_name: u.full_name, role: u.role });
const meResponse = (u) => ({ user: publicUser(u), permissions: ROLES[u.role], clinicName: CONFIG.clinicName, version: VERSION });

route('GET', '/api/setup', null, () => ({ needsSetup: userCount() === 0, clinicName: CONFIG.clinicName, version: VERSION }));

route('POST', '/api/setup', null, async (ctx) => {
  const b = await ctx.body();
  if (userCount() > 0) throw new HttpError(409, 'Setup has already been completed.');
  const full_name = required(b.full_name, 'Full name', 100);
  const username = required(b.username, 'Username', 32);
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) throw new HttpError(400, 'Username must be 3-32 letters, numbers, dots, dashes or underscores.');
  checkNewPassword(b.password);
  const id = Number(run(`INSERT INTO users (username, full_name, role, password_hash, created_at) VALUES (?,?,?,?,?)`,
    username, full_name, 'admin', hashPassword(b.password), nowIso()).lastInsertRowid);
  const user = get(`SELECT * FROM users WHERE id = ?`, id);
  audit(user, 'setup', 'user', id, 'Created first administrator account');
  createSession(ctx.res, id);
  return meResponse(user);
});

route('POST', '/api/login', null, async (ctx) => {
  const b = await ctx.body();
  const username = String(b.username || '').trim();
  const key = `${ctx.ip}|${username.toLowerCase()}`;
  loginGuard(key);
  const user = get(`SELECT * FROM users WHERE username = ?`, username);
  if (!user || !verifyPassword(b.password || '', user.password_hash)) {
    loginFailed(key);
    throw new HttpError(401, 'Wrong username or password.');
  }
  if (!user.active) throw new HttpError(403, 'This account has been deactivated. Ask the administrator.');
  loginFailures.delete(key);
  createSession(ctx.res, user.id);
  audit(user, 'login', 'user', user.id, `from ${ctx.ip}`);
  return meResponse(user);
});

route('POST', '/api/logout', 'auth', (ctx) => {
  run(`DELETE FROM sessions WHERE token = ?`, ctx.user.token);
  ctx.res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
});

route('GET', '/api/me', 'auth', (ctx) => meResponse(ctx.user));

route('POST', '/api/me/password', 'auth', async (ctx) => {
  const b = await ctx.body();
  const u = get(`SELECT * FROM users WHERE id = ?`, ctx.user.id);
  if (u.role === 'paymaster') throw new HttpError(403, FIXED_ACCOUNT);
  if (!verifyPassword(b.current_password || '', u.password_hash)) throw new HttpError(400, 'Current password is wrong.');
  checkNewPassword(b.new_password);
  run(`UPDATE users SET password_hash = ? WHERE id = ?`, hashPassword(b.new_password), u.id);
  run(`DELETE FROM sessions WHERE user_id = ? AND token <> ?`, u.id, ctx.user.token);
  audit(ctx.user, 'password.change', 'user', u.id, 'Changed own password');
});

// Live update stream
route('GET', '/api/events', 'auth', (ctx) => {
  ctx.res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive',
  });
  ctx.res.write(`retry: 3000\ndata: {"type":"hello"}\n\n`);
  const client = { res: ctx.res, userId: ctx.user.id };
  liveClients.add(client);
  ctx.req.on('close', () => liveClients.delete(client));
});

// ---------------------------------------------------------------------------
// API: staff, users (admin)
// ---------------------------------------------------------------------------
route('GET', '/api/staff', 'auth', () =>
  all(`SELECT id, full_name, role FROM users WHERE active = 1 ORDER BY full_name`));

route('GET', '/api/users', 'users.manage', () =>
  all(`SELECT id, username, full_name, role, active, created_at,
         (SELECT MAX(at) FROM audit_log a WHERE a.user_id = users.id AND a.action = 'login') AS last_login
       FROM users ORDER BY active DESC, full_name`));

route('POST', '/api/users', 'users.manage', async (ctx) => {
  const b = await ctx.body();
  const full_name = required(b.full_name, 'Full name', 100);
  const username = required(b.username, 'Username', 32);
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) throw new HttpError(400, 'Username must be 3-32 letters, numbers, dots, dashes or underscores.');
  if (!ROLES[b.role]) throw new HttpError(400, 'Choose a role.');
  if (b.role === 'paymaster' || username.toLowerCase() === PAYMASTER.username) throw new HttpError(400, 'There is one payment master account and it is built in; it cannot be added here.');
  checkNewPassword(b.password);
  if (get(`SELECT id FROM users WHERE username = ?`, username)) throw new HttpError(409, 'That username is already taken.');
  const id = Number(run(`INSERT INTO users (username, full_name, role, password_hash, created_at) VALUES (?,?,?,?,?)`,
    username, full_name, b.role, hashPassword(b.password), nowIso()).lastInsertRowid);
  audit(ctx.user, 'user.create', 'user', id, `${full_name} (${username}) as ${b.role}`);
  broadcast(ctx.user, { type: 'user', action: 'created', id, summary: `added staff account ${full_name}` });
  return get(`SELECT id, username, full_name, role, active, created_at FROM users WHERE id = ?`, id);
});

route('PUT', '/api/users/:id', 'users.manage', async (ctx) => {
  const id = intId(ctx.params.id);
  const b = await ctx.body();
  const u = get(`SELECT * FROM users WHERE id = ?`, id);
  if (!u) throw new HttpError(404, 'User not found.');
  if (u.role === 'paymaster') throw new HttpError(403, FIXED_ACCOUNT);
  const full_name = b.full_name !== undefined ? required(b.full_name, 'Full name', 100) : u.full_name;
  const role = b.role !== undefined ? b.role : u.role;
  if (!ROLES[role]) throw new HttpError(400, 'Invalid role.');
  if (role === 'paymaster') throw new HttpError(400, 'There is one payment master account and it is built in.');
  const active = b.active !== undefined ? (b.active ? 1 : 0) : u.active;
  const activeAdmins = get(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> ?`, id).n;
  if (u.role === 'admin' && u.active && (role !== 'admin' || !active) && activeAdmins === 0) {
    throw new HttpError(400, 'There must always be at least one active administrator.');
  }
  run(`UPDATE users SET full_name = ?, role = ?, active = ? WHERE id = ?`, full_name, role, active, id);
  const changes = [];
  if (full_name !== u.full_name) changes.push(`name → ${full_name}`);
  if (role !== u.role) changes.push(`role ${u.role} → ${role}`);
  if (active !== u.active) changes.push(active ? 'reactivated' : 'deactivated');
  if (b.password) {
    checkNewPassword(b.password);
    run(`UPDATE users SET password_hash = ? WHERE id = ?`, hashPassword(b.password), id);
    changes.push('password reset');
  }
  if (!active || b.password || role !== u.role) {
    run(`DELETE FROM sessions WHERE user_id = ?`, id);   // force a fresh login
    disconnectUser(id);
  }
  audit(ctx.user, 'user.update', 'user', id, `${u.full_name}: ${changes.join(', ') || 'no changes'}`);
  broadcast(ctx.user, { type: 'user', action: 'updated', id, summary: `updated staff account ${full_name}` });
  return get(`SELECT id, username, full_name, role, active, created_at FROM users WHERE id = ?`, id);
});

// ---------------------------------------------------------------------------
// API: patients
// ---------------------------------------------------------------------------
const PAYER_TYPES = ['insurance_treatment', 'insurance_consultation', 'cash'];
const PATIENT_FIELDS = {
  first_name: 100, last_name: 100, gender: 20, dob: 10, phone: 40, alt_phone: 40, email: 200, address: 500,
  occupation: 100, national_id: 60, emergency_name: 100, emergency_phone: 40, insurance_provider: 100,
  insurance_number: 100, payer_type: 30, title: 40, allergies: 2000, medical_history: 5000, medications: 2000, referred_by: 200, notes: 10000,
};
// Insurers are one entity whatever the capitals: "aar", "AAR " and "Aar" are all AAR. A newly typed name takes the
// spelling already used by other patients or claims (so totals per insurer add up); a new insurer keeps the spelling typed.
const insurerKey = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
function insurerName(name, selfPid = null) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ');
  if (!clean) return null;
  const known = get(`SELECT name FROM (
      SELECT insurance_provider AS name FROM patients WHERE insurance_provider IS NOT NULL AND id IS NOT ?
      UNION ALL SELECT insurer AS name FROM charges WHERE insurer IS NOT NULL AND patient_id IS NOT ?)
    WHERE lower(trim(name)) = ? GROUP BY name ORDER BY COUNT(*) DESC, name LIMIT 1`, selfPid, selfPid, insurerKey(clean));
  return known ? known.name.trim().replace(/\s+/g, ' ') : clean;
}
// Upgrade / tidy-up on every start: insurer names that differ only in capitals or spaces become the most used spelling
{
  const names = all(`SELECT insurance_provider AS name FROM patients WHERE insurance_provider IS NOT NULL
                     UNION ALL SELECT insurer FROM charges WHERE insurer IS NOT NULL`);
  const groups = new Map();
  for (const { name } of names) {
    const k = insurerKey(name); if (!k) continue;
    const g = groups.get(k) || new Map(); g.set(name, (g.get(name) || 0) + 1); groups.set(k, g);
  }
  for (const g of groups.values()) {
    const best = [...g.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0][0].trim().replace(/\s+/g, ' ');
    for (const spelling of g.keys()) {
      if (spelling === best) continue;
      run(`UPDATE patients SET insurance_provider = ? WHERE insurance_provider = ?`, best, spelling);
      run(`UPDATE charges SET insurer = ? WHERE insurer = ?`, best, spelling);
    }
  }
}
function sumByInsurer(rows) {   // totals per insurer, case-insensitive
  const m = new Map();
  for (const r of rows) { const k = insurerKey(r.insurer) || 'insurance'; const e = m.get(k) || { name: r.insurer ? r.insurer.trim() : 'Insurance', cents: 0 }; e.cents += r.amount_cents; m.set(k, e); }
  return [...m.values()].sort((a, b) => b.cents - a.cents);
}
function cleanPatient(b, selfPid = null) {
  const p = {};
  for (const [k, max] of Object.entries(PATIENT_FIELDS)) p[k] = str(b[k], max);
  p.insurance_provider = insurerName(p.insurance_provider, selfPid);
  if (!p.first_name) throw new HttpError(400, 'First name is required.');
  if (!p.last_name) throw new HttpError(400, 'Last name is required.');
  if (p.dob && !isDate(p.dob)) throw new HttpError(400, 'Date of birth is not a valid date.');
  if (p.payer_type && !PAYER_TYPES.includes(p.payer_type)) throw new HttpError(400, 'Choose how the patient will pay.');
  p.insurance_limit_cents = String(b.insurance_limit ?? '').trim() ? parseAmount(b.insurance_limit) : null;   // optional
  p.vip = b.vip === true || b.vip === 'on' || b.vip === 1 || b.vip === '1' ? 1 : 0;
  p.vip_note = p.vip ? str(b.vip_note, 200) : null;
  if (p.vip && !p.vip_note) throw new HttpError(400, 'Add a short note on why this patient is VIP.');
  return p;
}
function getPatient(id) {
  const p = get(`SELECT p.*, cu.full_name AS created_by_name, uu.full_name AS updated_by_name,
                   (SELECT COUNT(*) FROM images i WHERE i.patient_id = p.id) AS image_count,
                   (SELECT COUNT(*) FROM old_records r WHERE r.patient_id = p.id) AS record_count,
                   (SELECT COUNT(*) FROM payments y WHERE y.patient_id = p.id) AS payment_count,
                   (SELECT COUNT(*) FROM visits v WHERE v.patient_id = p.id) AS visit_count,
                   (SELECT COUNT(*) FROM doctor_notes n WHERE n.patient_id = p.id) AS note_count,
                   (SELECT MAX(visit_date) FROM visits v WHERE v.patient_id = p.id) AS last_visit
                 FROM patients p
                 LEFT JOIN users cu ON cu.id = p.created_by
                 LEFT JOIN users uu ON uu.id = p.updated_by
                 WHERE p.id = ?`, id);
  if (!p) throw new HttpError(404, 'Patient not found.');
  return p;
}

route('GET', '/api/patients', 'patients.read', (ctx) => {
  const q = String(ctx.query.q || '').trim().slice(0, 100);
  const limit = Math.min(Math.max(Number(ctx.query.limit) || 100, 1), 500);
  const like = likeTerm(q);
  return all(`SELECT p.id, p.file_no, p.first_name, p.last_name, p.gender, p.dob, p.phone, p.allergies, p.medical_history, p.redlisted_at, p.vip, p.vip_note, p.title, p.updated_at,
                (SELECT MAX(visit_date) FROM visits v WHERE v.patient_id = p.id) AS last_visit,
                (SELECT COUNT(*) FROM images i WHERE i.patient_id = p.id) AS image_count
              FROM patients p
              WHERE ?1 = '' OR p.first_name LIKE ?2 ESCAPE '\\' OR p.last_name LIKE ?2 ESCAPE '\\'
                 OR (p.first_name || ' ' || p.last_name) LIKE ?2 ESCAPE '\\'
                 OR (p.last_name || ' ' || p.first_name) LIKE ?2 ESCAPE '\\'
                 OR p.phone LIKE ?2 ESCAPE '\\' OR p.alt_phone LIKE ?2 ESCAPE '\\'
                 OR p.file_no LIKE ?2 ESCAPE '\\' OR p.national_id LIKE ?2 ESCAPE '\\'
              ORDER BY p.updated_at DESC LIMIT ?3`, q, like, limit);
});

route('POST', '/api/patients', 'patients.write', async (ctx) => {
  const b = await ctx.body();
  const limitHidden = LIMIT_WORDS[String(b.insurance_limit ?? '').trim().toLowerCase()] || 0;   // hidden (not disclosed) or already billed
  if (limitHidden) b.insurance_limit = '';
  const p = cleanPatient(b);
  if (!p.payer_type) throw new HttpError(400, 'Choose how the patient will pay: insurance (treatment or consultation) or cash / other.');
  const now = nowIso();
  let apptId = null;
  const checkInDentist = b.check_in ? checkDentist(b.check_in_dentist_id) : null;
  const checkInAt = localDateTime();
  if (b.check_in && insuredP(p) && !p.insurance_limit_cents && !limitHidden) {
    throw new HttpError(428, `Enter the insurance limit for this visit (${p.first_name} ${p.last_name}, ${p.insurance_provider || 'insurance'}).`,
      { needs_limit: { name: `${p.first_name} ${p.last_name}`, provider: p.insurance_provider, last_cents: null } });
  }
  const id = tx(() => {
    const cols = Object.keys(p);
    const newId = Number(run(
      `INSERT INTO patients (${cols.join(', ')}, created_by, created_at, updated_by, updated_at)
       VALUES (${cols.map(() => '?').join(', ')}, ?, ?, ?, ?)`,
      ...cols.map((c) => p[c]), ctx.user.id, now, ctx.user.id, now).lastInsertRowid);
    run(`UPDATE patients SET file_no = ? WHERE id = ?`, `DS-${pad(newId, 5)}`, newId);
    if (b.check_in && can(ctx.user, 'appointments.write')) {
      checkInWarnings(null, checkInDentist, checkInAt, 30, b.override === true);
      apptId = Number(run(`INSERT INTO appointments (patient_id, start_at, duration_min, dentist_id, reason, status, visit_limit_cents, visit_limit_hidden, created_by, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`, newId, checkInAt, 30, checkInDentist, str(b.check_in_reason, 300) || 'Walk-in',
      'waiting', insuredP(p) ? p.insurance_limit_cents : null, insuredP(p) ? limitHidden : 0, ctx.user.id, now, now).lastInsertRowid);
    }
    return newId;
  });
  const name = `${p.first_name} ${p.last_name}`;
  audit(ctx.user, 'patient.create', 'patient', id, name);
  broadcast(ctx.user, { type: 'patient', action: 'created', id, patient_id: id, summary: `registered ${name}` });
  if (apptId) broadcast(ctx.user, { type: 'appointment', action: 'created', id: apptId, patient_id: id, dentist_id: checkInDentist, status: 'waiting', summary: `checked in ${name}` });
  return { ...getPatient(id), checked_in_appointment_id: apptId };   // the screen opens this visit next
});

route('GET', '/api/patients/:id', 'patients.read', (ctx) => {
  const id = intId(ctx.params.id);
  return { ...getPatient(id), account: can(ctx.user, 'payments.read') ? accountOf(id) : null };
});

route('PUT', '/api/patients/:id', 'patients.write', async (ctx) => {
  const id = intId(ctx.params.id);
  const before = getPatient(id);
  const p = cleanPatient(await ctx.body(), id);
  if (!p.payer_type) throw new HttpError(400, 'Choose how the patient will pay: insurance (treatment or consultation) or cash / other.');   // every patient is either insurance or cash / other
  const cols = Object.keys(p);
  run(`UPDATE patients SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_by = ?, updated_at = ? WHERE id = ?`,
    ...cols.map((c) => p[c]), ctx.user.id, nowIso(), id);
  const changed = cols.filter((c) => (before[c] ?? null) !== p[c]);
  audit(ctx.user, 'patient.update', 'patient', id, `${p.first_name} ${p.last_name}: ${changed.join(', ') || 'no changes'}`);
  broadcast(ctx.user, { type: 'patient', action: 'updated', id, patient_id: id, summary: `updated ${p.first_name} ${p.last_name}'s details` });
  return getPatient(id);
});

// Set or change only how the patient pays (e.g. from the visit screen); this decides who enters the cost
route('PUT', '/api/patients/:id/payer', 'patients.write', async (ctx) => {
  const id = intId(ctx.params.id);
  const before = getPatient(id);
  const b = await ctx.body();
  if (!PAYER_TYPES.includes(b.payer_type)) throw new HttpError(400, 'Choose how the patient will pay: insurance (treatment or consultation) or cash / other.');
  const provider = b.insurance_provider !== undefined ? insurerName(str(b.insurance_provider, 100), id) : before.insurance_provider;
  const limit = b.insurance_limit !== undefined ? (String(b.insurance_limit).trim() ? parseAmount(b.insurance_limit) : null) : before.insurance_limit_cents;
  run(`UPDATE patients SET payer_type = ?, insurance_provider = ?, insurance_limit_cents = ?, updated_by = ?, updated_at = ? WHERE id = ?`, b.payer_type, provider, limit, ctx.user.id, nowIso(), id);
  const name = `${before.first_name} ${before.last_name}`;
  audit(ctx.user, 'patient.update', 'patient', id, `${name}: pays by ${before.payer_type || 'not set'} → ${b.payer_type}`);
  broadcast(ctx.user, { type: 'patient', action: 'updated', id, patient_id: id, summary: `set how ${name} pays` });
  return getPatient(id);
});

// The printable visit report (clinical details, no billing) for staff who may print it but not read the notes on screen
route('GET', '/api/visits/:id/report', 'patients.read', (ctx) => {
  if (!can(ctx.user, 'visits.read') && !can(ctx.user, 'visits.report')) throw new HttpError(403, 'You do not have permission to print visit reports.');
  const v = get(`${VISIT_SELECT} WHERE v.id = ?`, intId(ctx.params.id));
  if (!v) throw new HttpError(404, 'This visit no longer exists.');
  const out = { id: v.id, patient_id: v.patient_id, visit_date: v.visit_date, dentist_name: v.dentist_name, appointment_id: v.appointment_id };
  for (const k of ['complaint', 'examination', 'investigations', 'diagnosis', 'treatment_plan', 'treatment', 'medicine', 'notes', 'patient_notes']) out[k] = v[k];
  audit(ctx.user, 'visit.report', 'patient', v.patient_id, `Printed the visit report of ${v.visit_date} for ${patientName(v.patient_id)}`);
  return out;
});

route('DELETE', '/api/patients/:id', 'patients.delete', async (ctx) => {
  const id = intId(ctx.params.id);
  const p = getPatient(id);
  const recordFiles = all(`SELECT stored_name FROM old_records WHERE patient_id = ?`, id);
  run(`DELETE FROM patients WHERE id = ?`, id);   // visits, images, old records, appointments cascade
  for (const r of recordFiles) await fsp.rm(path.join(RECORDS_DIR, path.basename(r.stored_name)), { force: true });
  await fsp.rm(path.join(UPLOAD_DIR, String(id)), { recursive: true, force: true });
  audit(ctx.user, 'patient.delete', 'patient', id, `${p.first_name} ${p.last_name} (${p.file_no})`);
  broadcast(ctx.user, { type: 'patient', action: 'deleted', id, patient_id: id, summary: `deleted patient ${p.first_name} ${p.last_name}` });
});

// ---------------------------------------------------------------------------
// API: visits (clinical notes)
// ---------------------------------------------------------------------------
function cleanVisit(b) {
  const v = {
    visit_date: required(b.visit_date, 'Visit date', 10),
    complaint: str(b.complaint, 2000), examination: str(b.examination, 5000), treatment_plan: str(b.treatment_plan, 5000), patient_notes: str(b.patient_notes, 5000), investigations: str(b.investigations, 5000), diagnosis: str(b.diagnosis, 5000), treatment: str(b.treatment, 5000),
    billing: str(b.billing, 3000), medicine: str(b.medicine, 3000), teeth: str(b.teeth, 200), notes: str(b.notes, 10000),
    dentist_id: b.dentist_id ? intId(b.dentist_id) : null,
  };
  if (!isDate(v.visit_date)) throw new HttpError(400, 'Visit date is not a valid date.');
  return v;
}
const VISIT_SELECT = `SELECT v.*, d.full_name AS dentist_name, c.full_name AS created_by_name
                      FROM visits v LEFT JOIN users d ON d.id = v.dentist_id LEFT JOIN users c ON c.id = v.created_by`;

// The visit belonging to a queue entry, created the first time anything (note, payment, photo) is saved for it.
// A dentist only opens and works on their own appointments (or ones for "any dentist"); the list of
// everyone's appointments stays visible to them.
function assertOwnAppt(user, a) {
  if (user.role !== 'dentist' || !a.dentist_id || a.dentist_id === user.id) return;
  const d = get(`SELECT full_name FROM users WHERE id = ?`, a.dentist_id);
  throw new HttpError(403, `This appointment is for ${d ? d.full_name : 'another dentist'}. Only they can open it.`);
}
const VISIT_STARTED = ['in_chair', 'approval', 'payment', 'done'];
// The dentist's part of a visit (notes, photos, cash costs) is written while the patient is in the chair; the front desk's
// insurance amount may still be entered once the patient is back at the desk. The admin can correct a visit at any stage.
function assertChairWindow(user, apptId, deskToo = false) {
  if (user.role === 'admin') return;
  const a = get(`SELECT * FROM appointments WHERE id = ?`, apptId);
  if (!a) throw new HttpError(404, 'Appointment not found.');
  assertOwnAppt(user, a);   // another dentist's patient: refused as before
  if (!VISIT_STARTED.includes(a.status)) throw new HttpError(409, 'The dentist has not called this patient in yet. Visit details can be added once the patient is in the chair.');
  if (a.status === 'in_chair' || (deskToo && ['approval', 'payment'].includes(a.status))) return;
  throw new HttpError(409, 'The patient has left the chair, so this visit can no longer be changed. Ask an administrator if something needs correcting.');
}
// Costs of a cash patient's visit: the dentist may add or correct them after the patient has left the chair too
// (at the desk or once the visit is finished), as the admin can. Insurance amounts and everything else keep the usual window.
function assertCostWindow(user, apptId, insured) {
  if (user.role === 'dentist' && !insured && can(user, 'charges.write')) {
    const a = get(`SELECT * FROM appointments WHERE id = ?`, apptId);
    if (!a) throw new HttpError(404, 'Appointment not found.');
    assertOwnAppt(user, a);
    if (!VISIT_STARTED.includes(a.status)) throw new HttpError(409, 'The dentist has not called this patient in yet. Visit details can be added once the patient is in the chair.');
    return;
  }
  assertChairWindow(user, apptId, insured);
}
const isInsured = (pid) => String((get(`SELECT payer_type FROM patients WHERE id = ?`, pid) || {}).payer_type || '').startsWith('insurance');
const chargeAppt = (c) => c.visit_id ? (get(`SELECT appointment_id FROM visits WHERE id = ?`, c.visit_id) || {}).appointment_id : null;
function ensureVisit(apptId, user, patientId) {
  const a = get(`SELECT * FROM appointments WHERE id = ?`, apptId);
  if (!a) throw new HttpError(404, 'Appointment not found.');
  assertOwnAppt(user, a);
  if (patientId && a.patient_id !== patientId) throw new HttpError(400, 'That appointment belongs to another patient.');
  // notes, costs, payments and photos belong to a visit, and a visit starts when the dentist calls the patient in
  if (!VISIT_STARTED.includes(a.status)) throw new HttpError(409, 'The dentist has not called this patient in yet. Visit details can be added once the patient is in the chair.');
  let v = get(`SELECT * FROM visits WHERE appointment_id = ?`, apptId);
  if (!v) {
    const now = nowIso();
    const id = Number(run(`INSERT INTO visits (patient_id, appointment_id, visit_date, dentist_id, complaint, created_by, created_at, updated_at)
                           VALUES (?,?,?,?,?,?,?,?)`, a.patient_id, apptId, a.start_at.slice(0, 10), a.dentist_id, a.reason,
    user.id, now, now).lastInsertRowid);
    v = get(`SELECT * FROM visits WHERE id = ?`, id);
  }
  return v;
}

// Visit history: every visit with the payments and photos that belong to it (as far as the user may see them)
route('GET', '/api/patients/:id/visits', 'visits.read', (ctx) => {
  const pid = intId(ctx.params.id);
  const visits = all(`${VISIT_SELECT} WHERE v.patient_id = ? ORDER BY v.visit_date DESC, v.id DESC`, pid);
  const pays = can(ctx.user, 'payments.read') ? all(`${PAYMENT_SELECT} WHERE y.patient_id = ? AND y.visit_id IS NOT NULL ORDER BY y.id`, pid) : [];
  const imgs = can(ctx.user, 'images.read') ? all(`${IMAGE_SELECT} WHERE i.patient_id = ? AND i.visit_id IS NOT NULL ORDER BY i.id`, pid) : [];
  return visits.map((v) => ({ ...v, payments: pays.filter((y) => y.visit_id === v.id), images: imgs.filter((i) => i.visit_id === v.id) }));
});

// The patient's Visits tab: one timeline instead of separate lists. Upcoming appointments first, then every
// visit (with its notes, payments and photos), plus payments made outside a visit. Filtered by role:
// e.g. the secretary sees dates, reasons and payments, but not the clinical notes.
route('GET', '/api/patients/:id/timeline', 'patients.read', (ctx) => {
  const pid = intId(ctx.params.id);
  getPatient(pid);
  const u = ctx.user;
  const seeNotes = can(u, 'visits.read'), seePay = can(u, 'payments.read'), seeImg = can(u, 'images.read');
  const visits = all(`${VISIT_SELECT} WHERE v.patient_id = ?`, pid);
  const appts = can(u, 'appointments.read') ? all(`${APPT_SELECT} WHERE a.patient_id = ?`, pid) : [];
  const pays = seePay ? all(`${PAYMENT_SELECT} WHERE y.patient_id = ? ORDER BY y.id`, pid) : [];
  const chgs = seePay ? all(`${CHARGE_SELECT} WHERE c.patient_id = ? ORDER BY c.id`, pid) : [];
  const imgs = seeImg ? all(`${IMAGE_SELECT} WHERE i.patient_id = ? AND i.visit_id IS NOT NULL ORDER BY i.id`, pid) : [];
  const NOTE_FIELDS = ['complaint', 'examination', 'investigations', 'diagnosis', 'treatment_plan', 'treatment', 'patient_notes', 'billing', 'medicine', 'notes'];   // (the old teeth field is no longer shown)
  const visitOut = (v) => {
    const o = { id: v.id, visit_date: v.visit_date, dentist_id: v.dentist_id, dentist_name: v.dentist_name, appointment_id: v.appointment_id,
      payments: pays.filter((y) => y.visit_id === v.id), charges: chgs.filter((c) => c.visit_id === v.id), images: imgs.filter((i) => i.visit_id === v.id),
      bill_status: seePay ? v.bill_status : null, bill_note: seePay ? v.bill_note : null };
    if (seeNotes) for (const k of NOTE_FIELDS) o[k] = v[k];
    else o.notes = v.notes;   // the front desk books the next appointment, so it sees that note (only)
    return o;
  };
  const visitByAppt = new Map(visits.filter((v) => v.appointment_id).map((v) => [v.appointment_id, v]));
  const today = localDate();
  const upcoming = []; const entries = [];
  for (const a of appts) {
    const v = visitByAppt.get(a.id);
    if (!v && (a.status === 'scheduled' || a.status === 'requested') && a.start_at.slice(0, 10) >= today) { upcoming.push(a); continue; }
    entries.push({ date: a.start_at, appointment: a, visit: v ? visitOut(v) : null });
  }
  const apptIds = new Set(appts.map((a) => a.id));
  for (const v of visits) if (!v.appointment_id || !apptIds.has(v.appointment_id)) entries.push({ date: v.visit_date, appointment: null, visit: visitOut(v) });
  for (const y of pays) if (!y.visit_id) entries.push({ date: y.paid_on, payment: y });
  for (const c of chgs) if (!c.visit_id) entries.push({ date: c.charged_on, charge: c });
  entries.sort((a, b) => b.date.localeCompare(a.date));
  upcoming.sort((a, b) => a.start_at.localeCompare(b.start_at));
  return { upcoming, entries, total_paid_cents: seePay ? pays.reduce((s, y) => s + y.amount_cents, 0) : null, account: seePay ? accountOf(pid) : null };
});

// Everything the visit screen needs for one queue entry, filtered by what the user may see
route('GET', '/api/appointments/:id/visit', 'appointments.read', (ctx) => {
  autoMarkMissed();
  const id = intId(ctx.params.id);
  const appointment = get(`${APPT_SELECT} WHERE a.id = ?`, id);
  if (!appointment) throw new HttpError(404, 'This visit no longer exists.');
  assertOwnAppt(ctx.user, appointment);
  const v = get(`${VISIT_SELECT} WHERE v.appointment_id = ?`, id);
  return {
    appointment,
    patient: getPatient(appointment.patient_id),
    visit: v && can(ctx.user, 'visits.read') ? v : null,
    visit_exists: !!v,
    visit_id: v ? v.id : null,
    payments: v && can(ctx.user, 'payments.read') ? all(`${PAYMENT_SELECT} WHERE y.visit_id = ? ORDER BY y.id`, v.id) : [],
    charges: v && can(ctx.user, 'payments.read') ? all(`${CHARGE_SELECT} WHERE c.visit_id = ? ORDER BY c.id`, v.id) : [],
    account: can(ctx.user, 'payments.read') ? accountOf(appointment.patient_id) : null,
    images: v && can(ctx.user, 'images.read') ? all(`${IMAGE_SELECT} WHERE i.visit_id = ? ORDER BY i.id`, v.id) : [],
    // what the front desk needs for the bill and the insurance claim, without the rest of the clinical notes
    bill: v && can(ctx.user, 'payments.read') ? { status: v.bill_status, note: v.bill_note } : null,
    treatment_info: v && can(ctx.user, 'payments.read') ? { treatment: v.treatment, billing: v.billing, medicine: v.medicine, next: v.notes, dentist_name: v.dentist_name, updated_at: v.updated_at } : null,
    reminders: all(`${REMINDER_SELECT} WHERE r.patient_id = ? AND r.done_at IS NULL ORDER BY r.due_on, r.id`, appointment.patient_id),
  };
});

// Save the doctor's notes for this visit (creates the visit if needed)
route('PUT', '/api/appointments/:id/visit', 'visits.write', async (ctx) => {
  const apptId = intId(ctx.params.id);
  const b = await ctx.body();
  assertChairWindow(ctx.user, apptId);
  const v0 = ensureVisit(apptId, ctx.user);
  // Fields that were not sent keep their current value
  const merged = {};
  for (const k of ['visit_date', 'complaint', 'examination', 'treatment_plan', 'patient_notes', 'investigations', 'diagnosis', 'treatment', 'billing', 'medicine', 'teeth', 'notes', 'dentist_id']) merged[k] = b[k] !== undefined ? b[k] : v0[k];
  const v = cleanVisit(merged);
  run(`UPDATE visits SET visit_date = ?, complaint = ?, examination = ?, treatment_plan = ?, patient_notes = ?, investigations = ?, diagnosis = ?, treatment = ?, billing = ?, medicine = ?, teeth = ?, notes = ?, dentist_id = ?, updated_at = ? WHERE id = ?`,
    v.visit_date, v.complaint, v.examination, v.treatment_plan, v.patient_notes, v.investigations, v.diagnosis, v.treatment, v.billing, v.medicine, v.teeth, v.notes, v.dentist_id, nowIso(), v0.id);
  // allergies and medical conditions are written in the visit notes but kept on the patient, so every red warning stays current
  if (b.allergies !== undefined || b.medical_history !== undefined) {
    const pt = get(`SELECT allergies, medical_history FROM patients WHERE id = ?`, v0.patient_id);
    const al = b.allergies !== undefined ? str(b.allergies, PATIENT_FIELDS.allergies) : pt.allergies;
    const mh = b.medical_history !== undefined ? str(b.medical_history, PATIENT_FIELDS.medical_history) : pt.medical_history;
    if ((al ?? null) !== (pt.allergies ?? null) || (mh ?? null) !== (pt.medical_history ?? null)) {
      run(`UPDATE patients SET allergies = ?, medical_history = ?, updated_by = ?, updated_at = ? WHERE id = ?`, al, mh, ctx.user.id, nowIso(), v0.patient_id);
      audit(ctx.user, 'patient.update', 'patient', v0.patient_id, `${patientName(v0.patient_id)}: allergies / medical conditions updated during a visit`);
      broadcast(ctx.user, { type: 'patient', action: 'updated', id: v0.patient_id, patient_id: v0.patient_id, summary: `updated ${patientName(v0.patient_id)}'s allergies / medical conditions` });
    }
  }
  audit(ctx.user, 'visit.update', 'patient', v0.patient_id, `Visit notes ${v.visit_date} for ${patientName(v0.patient_id)}`);
  broadcast(ctx.user, { type: 'visit', action: 'updated', id: v0.id, patient_id: v0.patient_id, summary: `saved visit notes for ${patientName(v0.patient_id)}` });
  return get(`${VISIT_SELECT} WHERE v.id = ?`, v0.id);
});

route('POST', '/api/patients/:id/visits', 'visits.write', async (ctx) => {
  const pid = intId(ctx.params.id);
  getPatient(pid);
  const v = cleanVisit(await ctx.body());
  const now = nowIso();
  const id = Number(run(`INSERT INTO visits (patient_id, visit_date, complaint, examination, treatment_plan, patient_notes, investigations, diagnosis, treatment, billing, medicine, teeth, notes, dentist_id, created_by, created_at, updated_at)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, pid, v.visit_date, v.complaint, v.examination, v.treatment_plan, v.patient_notes, v.investigations, v.diagnosis, v.treatment, v.billing, v.medicine, v.teeth,
  v.notes, v.dentist_id, ctx.user.id, now, now).lastInsertRowid);
  audit(ctx.user, 'visit.create', 'patient', pid, `Visit ${v.visit_date} for ${patientName(pid)}`);
  broadcast(ctx.user, { type: 'visit', action: 'created', id, patient_id: pid, summary: `added a visit note for ${patientName(pid)}` });
  return get(`${VISIT_SELECT} WHERE v.id = ?`, id);
});

route('PUT', '/api/visits/:id', 'visits.write', async (ctx) => {
  const id = intId(ctx.params.id);
  const old = get(`SELECT * FROM visits WHERE id = ?`, id);
  if (!old) throw new HttpError(404, 'Visit not found.');
  const body = await ctx.body();
  for (const k of ['examination', 'treatment_plan', 'patient_notes', 'investigations', 'billing', 'medicine', 'teeth']) if (body[k] === undefined) body[k] = old[k];   // not on every form: keep what is stored
  const v = cleanVisit(body);
  run(`UPDATE visits SET visit_date = ?, complaint = ?, examination = ?, treatment_plan = ?, patient_notes = ?, investigations = ?, diagnosis = ?, treatment = ?, billing = ?, medicine = ?, teeth = ?, notes = ?, dentist_id = ?, updated_at = ? WHERE id = ?`,
    v.visit_date, v.complaint, v.examination, v.treatment_plan, v.patient_notes, v.investigations, v.diagnosis, v.treatment, v.billing, v.medicine, v.teeth, v.notes, v.dentist_id, nowIso(), id);
  audit(ctx.user, 'visit.update', 'patient', old.patient_id, `Visit ${v.visit_date} for ${patientName(old.patient_id)}`);
  broadcast(ctx.user, { type: 'visit', action: 'updated', id, patient_id: old.patient_id, summary: `updated a visit note for ${patientName(old.patient_id)}` });
  return get(`${VISIT_SELECT} WHERE v.id = ?`, id);
});

route('DELETE', '/api/visits/:id', 'visits.delete', (ctx) => {
  const id = intId(ctx.params.id);
  const old = get(`SELECT * FROM visits WHERE id = ?`, id);
  if (!old) throw new HttpError(404, 'Visit not found.');
  run(`DELETE FROM visits WHERE id = ?`, id);
  audit(ctx.user, 'visit.delete', 'patient', old.patient_id, `Visit ${old.visit_date} for ${patientName(old.patient_id)}`);
  broadcast(ctx.user, { type: 'visit', action: 'deleted', id, patient_id: old.patient_id, summary: `deleted a visit note for ${patientName(old.patient_id)}` });
});

// ---------------------------------------------------------------------------
// API: doctor's notes (running clinical notes on a patient, not tied to one visit)
// Only the author of a note (or an admin) may edit or delete it.
// ---------------------------------------------------------------------------
const NOTE_SELECT = `SELECT n.*, u.full_name AS author_name, u.role AS author_role
                     FROM doctor_notes n LEFT JOIN users u ON u.id = n.author_id`;
function ownNote(ctx) {
  const n = get(`SELECT * FROM doctor_notes WHERE id = ?`, intId(ctx.params.id));
  if (!n) throw new HttpError(404, 'Note not found.');
  if (n.author_id !== ctx.user.id && ctx.user.role !== 'admin') {
    throw new HttpError(403, 'Only the doctor who wrote this note (or an administrator) can change it.');
  }
  return n;
}

route('GET', '/api/patients/:id/notes', 'notes.read', (ctx) =>
  all(`${NOTE_SELECT} WHERE n.patient_id = ? ORDER BY n.pinned DESC, n.created_at DESC, n.id DESC`, intId(ctx.params.id)));

route('POST', '/api/patients/:id/notes', 'notes.write', async (ctx) => {
  const pid = intId(ctx.params.id);
  getPatient(pid);
  const b = await ctx.body();
  const body = required(b.body, 'Note', 20000);
  const now = nowIso();
  const id = Number(run(`INSERT INTO doctor_notes (patient_id, body, pinned, author_id, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
    pid, body, b.pinned ? 1 : 0, ctx.user.id, now, now).lastInsertRowid);
  audit(ctx.user, 'note.create', 'patient', pid, `Doctor's note for ${patientName(pid)}`);
  broadcast(ctx.user, { type: 'note', action: 'created', id, patient_id: pid, summary: `added a doctor's note for ${patientName(pid)}` });
  return get(`${NOTE_SELECT} WHERE n.id = ?`, id);
});

route('PUT', '/api/notes/:id', 'notes.write', async (ctx) => {
  const n = ownNote(ctx);
  const b = await ctx.body();
  const body = b.body !== undefined ? required(b.body, 'Note', 20000) : n.body;
  const pinned = b.pinned !== undefined ? (b.pinned ? 1 : 0) : n.pinned;
  // Pinning alone is not an edit of the text, so it does not mark the note as "edited"
  const updated = body !== n.body ? nowIso() : n.updated_at;
  run(`UPDATE doctor_notes SET body = ?, pinned = ?, updated_at = ? WHERE id = ?`, body, pinned, updated, n.id);
  audit(ctx.user, 'note.update', 'patient', n.patient_id, `Doctor's note for ${patientName(n.patient_id)}`);
  broadcast(ctx.user, { type: 'note', action: 'updated', id: n.id, patient_id: n.patient_id, summary: `updated a doctor's note for ${patientName(n.patient_id)}` });
  return get(`${NOTE_SELECT} WHERE n.id = ?`, n.id);
});

route('DELETE', '/api/notes/:id', 'notes.write', (ctx) => {
  const n = ownNote(ctx);
  run(`DELETE FROM doctor_notes WHERE id = ?`, n.id);
  audit(ctx.user, 'note.delete', 'patient', n.patient_id, `Doctor's note for ${patientName(n.patient_id)}`);
  broadcast(ctx.user, { type: 'note', action: 'deleted', id: n.id, patient_id: n.patient_id, summary: `deleted a doctor's note for ${patientName(n.patient_id)}` });
});

// ---------------------------------------------------------------------------
// File upload helpers (shared by clinical images and the old records archive)
// The body is the raw file; details travel in headers, so no multipart parser is needed.
// ---------------------------------------------------------------------------
const UPLOAD_TYPES = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'image/bmp': '.bmp', 'image/tiff': '.tif', 'application/pdf': '.pdf',
};
function header(ctx, name, max) {
  const v = ctx.req.headers[name];
  if (!v) return null;
  try { return str(decodeURIComponent(String(v)), max); } catch { return null; }
}
async function receiveUpload(ctx, dir) {
  const mime = String(ctx.req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = UPLOAD_TYPES[mime];
  if (!ext) throw new HttpError(415, 'Only photos (JPG, PNG, WEBP, GIF, BMP, TIFF) and PDF files can be uploaded.');
  const buf = await readBody(ctx.req, MAX_UPLOAD);
  if (!buf.length) throw new HttpError(400, 'The file is empty.');
  await fsp.mkdir(dir, { recursive: true });
  const stored = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  await fsp.writeFile(path.join(dir, stored), buf);
  return { stored, mime, size: buf.length };
}
async function sendStoredFile(ctx, file, row, fallbackName) {
  let stat;
  try { stat = await fsp.stat(file); } catch { throw new HttpError(404, 'The file is missing from disk.'); }
  const fname = (row.original_name || `${fallbackName}${UPLOAD_TYPES[row.mime] || ''}`).replace(/["\r\n\\]/g, '_');
  // each stored file has a unique name, so it makes a safe ETag: an edited (replaced) image shows at once
  const etag = `"${path.basename(file).replace(/[^\w.-]/g, '')}-${stat.size}"`;
  if (ctx.req.headers['if-none-match'] === etag && !ctx.query.download) {
    ctx.res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, no-cache' }); ctx.res.end(); return;
  }
  ctx.res.writeHead(200, {
    'Content-Type': row.mime,
    'Content-Length': stat.size,
    'Cache-Control': 'private, no-cache',
    ETag: etag,
    'Content-Disposition': `${ctx.query.download ? 'attachment' : 'inline'}; filename="${fname.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fname)}`,
  });
  fs.createReadStream(file).pipe(ctx.res);
}

// ---------------------------------------------------------------------------
// API: clinical images (photos and X-rays taken at the clinic)
// ---------------------------------------------------------------------------
const IMAGE_SELECT = `SELECT i.id, i.patient_id, i.visit_id, i.original_name, i.mime, i.size, i.category, i.tooth, i.caption,
                        i.created_at, u.full_name AS uploaded_by_name
                      FROM images i LEFT JOIN users u ON u.id = i.uploaded_by`;

route('GET', '/api/patients/:id/images', 'images.read', (ctx) =>
  all(`${IMAGE_SELECT} WHERE i.patient_id = ? ORDER BY i.created_at DESC, i.id DESC`, intId(ctx.params.id)));

route('POST', '/api/patients/:id/images', 'images.write', async (ctx) => {
  const pid = intId(ctx.params.id);
  getPatient(pid);
  const apptId = header(ctx, 'x-appointment-id', 20);
  if (apptId) assertChairWindow(ctx.user, intId(apptId));
  const visitId = apptId ? ensureVisit(intId(apptId), ctx.user, pid).id : null;   // photo taken during a visit
  const f = await receiveUpload(ctx, path.join(UPLOAD_DIR, String(pid)));
  const category = header(ctx, 'x-category', 50) || 'Other';
  const id = Number(run(`INSERT INTO images (patient_id, visit_id, stored_name, original_name, mime, size, category, tooth, caption, uploaded_by, created_at)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?)`, pid, visitId, f.stored, header(ctx, 'x-filename', 255), f.mime, f.size,
  category, header(ctx, 'x-tooth', 100), header(ctx, 'x-caption', 500), ctx.user.id, nowIso()).lastInsertRowid);
  audit(ctx.user, 'image.upload', 'patient', pid, `${category} image for ${patientName(pid)}`);
  broadcast(ctx.user, { type: 'image', action: 'created', id, patient_id: pid, summary: `added an image to ${patientName(pid)}'s file` });
  return get(`${IMAGE_SELECT} WHERE i.id = ?`, id);
});

route('GET', '/api/images/:id/file', 'images.read', async (ctx) => {
  const img = get(`SELECT * FROM images WHERE id = ?`, intId(ctx.params.id));
  if (!img) throw new HttpError(404, 'Image not found.');
  await sendStoredFile(ctx, path.join(UPLOAD_DIR, String(img.patient_id), path.basename(img.stored_name)), img, `image-${img.id}`);
});

// An image edited in the browser (drawn on, cropped, rotated, brightness...). X-Mode: copy keeps the original
// and adds the edited picture next to it (same visit, type, tooth and caption); replace overwrites the original.
route('POST', '/api/images/:id/edited', 'images.write', async (ctx) => {
  const id = intId(ctx.params.id);
  const img = get(`SELECT * FROM images WHERE id = ?`, id);
  if (!img) throw new HttpError(404, 'Image not found.');
  if (img.mime === 'application/pdf') throw new HttpError(400, 'PDF documents cannot be edited here.');
  const mode = header(ctx, 'x-mode', 10) === 'replace' ? 'replace' : 'copy';
  const dir = path.join(UPLOAD_DIR, String(img.patient_id));
  const f = await receiveUpload(ctx, dir);
  if (f.mime === 'application/pdf') { await fsp.rm(path.join(dir, f.stored), { force: true }); throw new HttpError(415, 'Send the edited picture as an image.'); }
  const base = String(img.original_name || `image-${id}`).replace(/\.[a-z0-9]{2,5}$/i, '');
  const name = `${base}${UPLOAD_TYPES[f.mime]}`;
  let newId = id;
  if (mode === 'replace') {
    run(`UPDATE images SET stored_name = ?, mime = ?, size = ?, original_name = ? WHERE id = ?`, f.stored, f.mime, f.size, name, id);
    await fsp.rm(path.join(dir, path.basename(img.stored_name)), { force: true });
  } else {
    newId = Number(run(`INSERT INTO images (patient_id, visit_id, stored_name, original_name, mime, size, category, tooth, caption, uploaded_by, created_at)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?)`, img.patient_id, img.visit_id, f.stored, `${base} (edited)${UPLOAD_TYPES[f.mime]}`, f.mime, f.size,
    img.category, img.tooth, img.caption, ctx.user.id, nowIso()).lastInsertRowid);
  }
  audit(ctx.user, 'image.edit', 'patient', img.patient_id, `Image #${id} for ${patientName(img.patient_id)} edited${mode === 'replace' ? ' (original replaced)' : ` (saved as copy #${newId})`}`);
  broadcast(ctx.user, { type: 'image', action: mode === 'replace' ? 'updated' : 'created', id: newId, patient_id: img.patient_id,
    summary: `edited an image in ${patientName(img.patient_id)}'s file` });
  return get(`${IMAGE_SELECT} WHERE i.id = ?`, newId);
});

route('PUT', '/api/images/:id', 'images.write', async (ctx) => {
  const id = intId(ctx.params.id);
  const img = get(`SELECT * FROM images WHERE id = ?`, id);
  if (!img) throw new HttpError(404, 'Image not found.');
  const b = await ctx.body();
  run(`UPDATE images SET category = ?, tooth = ?, caption = ? WHERE id = ?`,
    str(b.category, 50) || 'Other', str(b.tooth, 100), str(b.caption, 500), id);
  audit(ctx.user, 'image.update', 'patient', img.patient_id, `Image #${id} details for ${patientName(img.patient_id)}`);
  broadcast(ctx.user, { type: 'image', action: 'updated', id, patient_id: img.patient_id, summary: `edited an image in ${patientName(img.patient_id)}'s file` });
  return get(`${IMAGE_SELECT} WHERE i.id = ?`, id);
});

route('DELETE', '/api/images/:id', 'images.delete', async (ctx) => {
  const id = intId(ctx.params.id);
  const img = get(`SELECT * FROM images WHERE id = ?`, id);
  if (!img) throw new HttpError(404, 'Image not found.');
  run(`DELETE FROM images WHERE id = ?`, id);
  await fsp.rm(path.join(UPLOAD_DIR, String(img.patient_id), path.basename(img.stored_name)), { force: true });
  audit(ctx.user, 'image.delete', 'patient', img.patient_id, `${img.category || 'Image'} (${img.original_name || id}) from ${patientName(img.patient_id)}`);
  broadcast(ctx.user, { type: 'image', action: 'deleted', id, patient_id: img.patient_id, summary: `removed an image from ${patientName(img.patient_id)}'s file` });
});

// ---------------------------------------------------------------------------
// API: old records archive (main menu "Old records"). Pictures/scans of old paper files.
// Viewing needs records.read (admin, dentist, assistant); uploading, editing and deleting are admin-only.
// ---------------------------------------------------------------------------
const RECORD_SELECT = `SELECT r.id, r.patient_id, r.patient_name, r.original_name, r.mime, r.size, r.category, r.record_date,
                         r.caption, r.created_at, r.updated_at, u.full_name AS uploaded_by_name,
                         p.first_name, p.last_name, p.file_no
                       FROM old_records r LEFT JOIN patients p ON p.id = r.patient_id LEFT JOIN users u ON u.id = r.uploaded_by`;
const recordOwner = (r) => (r.patient_id ? patientName(r.patient_id) : `"${r.patient_name}" (not linked)`);

// Either link to a registered patient, or give the name written on the record.
function recordPatient(patientId, patientName) {
  if (patientId) { const id = intId(patientId); getPatient(id); return { patient_id: id, patient_name: null }; }
  const name = str(patientName, 200);
  if (!name) throw new HttpError(400, 'Choose a registered patient or type the name written on the record.');
  return { patient_id: null, patient_name: name };
}

route('GET', '/api/records', 'records.read', (ctx) => {
  const q = String(ctx.query.q || '').trim().slice(0, 100);
  const like = likeTerm(q);
  const pid = ctx.query.patient_id ? intId(ctx.query.patient_id) : null;
  const unlinked = ctx.query.unlinked === '1' ? 1 : 0;
  const limit = Math.min(Math.max(Number(ctx.query.limit) || 600, 1), 2000);
  // Grouped by patient (alphabetical), then newest document first, undated last, pages in upload order
  return all(`${RECORD_SELECT}
    WHERE (?1 IS NULL OR r.patient_id = ?1) AND (?2 = 0 OR r.patient_id IS NULL)
      AND (?3 = '' OR r.patient_name LIKE ?4 ESCAPE '\\' OR p.first_name LIKE ?4 ESCAPE '\\' OR p.last_name LIKE ?4 ESCAPE '\\'
           OR (p.first_name || ' ' || p.last_name) LIKE ?4 ESCAPE '\\' OR p.file_no LIKE ?4 ESCAPE '\\'
           OR r.caption LIKE ?4 ESCAPE '\\' OR r.category LIKE ?4 ESCAPE '\\')
    ORDER BY COALESCE(p.last_name || ' ' || p.first_name, r.patient_name) COLLATE NOCASE, r.patient_id,
             r.record_date IS NULL, r.record_date DESC, r.id ASC
    LIMIT ?5`, pid, unlinked, q, like, limit);
});

route('POST', '/api/records', 'records.write', async (ctx) => {
  const who = recordPatient(header(ctx, 'x-patient-id', 20), header(ctx, 'x-patient-name', 200));
  const recordDate = header(ctx, 'x-record-date', 10);
  if (recordDate && !isDate(recordDate)) throw new HttpError(400, 'The record date is not a valid date.');
  const f = await receiveUpload(ctx, RECORDS_DIR);
  const category = header(ctx, 'x-category', 60) || 'Other';
  const now = nowIso();
  const id = Number(run(`INSERT INTO old_records (patient_id, patient_name, stored_name, original_name, mime, size, category, record_date, caption, uploaded_by, created_at, updated_at)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, who.patient_id, who.patient_name, f.stored, header(ctx, 'x-filename', 255),
  f.mime, f.size, category, recordDate, header(ctx, 'x-caption', 500), ctx.user.id, now, now).lastInsertRowid);
  const owner = recordOwner(who);
  audit(ctx.user, 'record.upload', who.patient_id ? 'patient' : 'record', who.patient_id || id, `${category} for ${owner}`);
  broadcast(ctx.user, { type: 'record', action: 'created', id, patient_id: who.patient_id, summary: `added an old record page for ${owner}` });
  return get(`${RECORD_SELECT} WHERE r.id = ?`, id);
});

route('GET', '/api/records/:id/file', 'records.read', async (ctx) => {
  const r = get(`SELECT * FROM old_records WHERE id = ?`, intId(ctx.params.id));
  if (!r) throw new HttpError(404, 'Record not found.');
  await sendStoredFile(ctx, path.join(RECORDS_DIR, path.basename(r.stored_name)), r, `old-record-${r.id}`);
});

route('PUT', '/api/records/:id', 'records.write', async (ctx) => {
  const id = intId(ctx.params.id);
  const old = get(`SELECT * FROM old_records WHERE id = ?`, id);
  if (!old) throw new HttpError(404, 'Record not found.');
  const b = await ctx.body();
  const who = recordPatient(b.patient_id, b.patient_name);
  const recordDate = str(b.record_date, 10);
  if (recordDate && !isDate(recordDate)) throw new HttpError(400, 'The record date is not a valid date.');
  run(`UPDATE old_records SET patient_id = ?, patient_name = ?, category = ?, record_date = ?, caption = ?, updated_at = ? WHERE id = ?`,
    who.patient_id, who.patient_name, str(b.category, 60) || 'Other', recordDate, str(b.caption, 500), nowIso(), id);
  const relinked = old.patient_id !== who.patient_id ? ` (was ${recordOwner(old)})` : '';
  audit(ctx.user, 'record.update', who.patient_id ? 'patient' : 'record', who.patient_id || id, `Old record #${id} for ${recordOwner(who)}${relinked}`);
  broadcast(ctx.user, { type: 'record', action: 'updated', id, patient_id: who.patient_id, summary: `updated an old record page for ${recordOwner(who)}` });
  return get(`${RECORD_SELECT} WHERE r.id = ?`, id);
});

route('DELETE', '/api/records/:id', 'records.write', async (ctx) => {
  const id = intId(ctx.params.id);
  const r = get(`SELECT * FROM old_records WHERE id = ?`, id);
  if (!r) throw new HttpError(404, 'Record not found.');
  run(`DELETE FROM old_records WHERE id = ?`, id);
  await fsp.rm(path.join(RECORDS_DIR, path.basename(r.stored_name)), { force: true });
  audit(ctx.user, 'record.delete', r.patient_id ? 'patient' : 'record', r.patient_id || id, `${r.category || 'Old record'} (${r.original_name || id}) for ${recordOwner(r)}`);
  broadcast(ctx.user, { type: 'record', action: 'deleted', id, patient_id: r.patient_id, summary: `deleted an old record page for ${recordOwner(r)}` });
});

// ---------------------------------------------------------------------------
// API: payments and editable payment options
// Reading: admin, dentist, secretary. Recording: admin, secretary.
// Correcting/deleting a payment and editing the payment options/currency: admin only.
// ---------------------------------------------------------------------------
const getSetting = (key, fallback = '') => { const r = get(`SELECT value FROM settings WHERE key = ?`, key); return r ? r.value : fallback; };
const setSetting = (key, value) => run(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value);
// once: appointments marked VIP before VIP moved to the patient make that patient VIP (with the latest reason)
if (!getSetting('vip_moved_to_patients')) {
  run(`UPDATE patients SET vip = 1, vip_note = COALESCE(vip_note, (SELECT a.vip_note FROM appointments a WHERE a.patient_id = patients.id AND a.vip = 1 ORDER BY a.start_at DESC LIMIT 1))
       WHERE id IN (SELECT patient_id FROM appointments WHERE vip = 1)`);
  setSetting('vip_moved_to_patients', nowIso());
}
// once, after the upgrade that added payments.dentist_id: payments made outside a visit before then count for
// the dentist of the patient's latest visit on or before the payment date (or their first visit, if none before)
if (!getSetting('payments_dentist_filled')) {
  run(`UPDATE payments SET dentist_id = COALESCE(
      (SELECT v.dentist_id FROM visits v WHERE v.patient_id = payments.patient_id AND v.dentist_id IS NOT NULL AND v.visit_date <= payments.paid_on ORDER BY v.visit_date DESC, v.id DESC LIMIT 1),
      (SELECT v.dentist_id FROM visits v WHERE v.patient_id = payments.patient_id AND v.dentist_id IS NOT NULL ORDER BY v.visit_date, v.id LIMIT 1))
    WHERE visit_id IS NULL AND dentist_id IS NULL`);
  setSetting('payments_dentist_filled', nowIso());
}

// "1,500.50" -> 150050 cents
function parseAmount(v) {
  const s = String(v ?? '').replace(/[\s,]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new HttpError(400, 'Enter the amount as a number, e.g. 1500 or 1500.50');
  const cents = Math.round(Number(s) * 100);
  if (cents <= 0) throw new HttpError(400, 'The amount must be more than zero.');
  if (cents > 100000000000) throw new HttpError(400, 'The amount is too large.');
  return cents;
}
const fmtCents = (c) => `${getSetting('currency')} ${(c / 100).toFixed(2)}`.trim();

const METHOD_SELECT = `SELECT m.*, (SELECT COUNT(*) FROM payments y WHERE y.method_id = m.id) AS used FROM payment_methods m`;
route('GET', '/api/payment-settings', 'payments.read', () => ({
  currency: getSetting('currency'),
  methods: all(`${METHOD_SELECT} ORDER BY m.sort, m.name COLLATE NOCASE`),
}));

route('PUT', '/api/payment-settings', 'payments.options', async (ctx) => {
  const b = await ctx.body();
  const currency = str(b.currency, 10) || '';
  setSetting('currency', currency);
  audit(ctx.user, 'payments.settings', null, null, `Currency set to "${currency}"`);
  broadcast(ctx.user, { type: 'payment-options', action: 'updated', summary: 'changed the payment currency' });
});

route('POST', '/api/payment-methods', 'payments.options', async (ctx) => {
  const name = required((await ctx.body()).name, 'Option name', 60);
  if (get(`SELECT id FROM payment_methods WHERE name = ?`, name)) throw new HttpError(409, 'That payment option already exists.');
  const sort = get(`SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM payment_methods`).s;
  const id = Number(run(`INSERT INTO payment_methods (name, sort, created_at) VALUES (?,?,?)`, name, sort, nowIso()).lastInsertRowid);
  audit(ctx.user, 'payments.option.create', null, id, `Added payment option "${name}"`);
  broadcast(ctx.user, { type: 'payment-options', action: 'created', id, summary: `added the payment option "${name}"` });
  return get(`${METHOD_SELECT} WHERE m.id = ?`, id);
});

route('PUT', '/api/payment-methods/:id', 'payments.options', async (ctx) => {
  const id = intId(ctx.params.id);
  const m = get(`SELECT * FROM payment_methods WHERE id = ?`, id);
  if (!m) throw new HttpError(404, 'Payment option not found.');
  const b = await ctx.body();
  const name = b.name !== undefined ? required(b.name, 'Option name', 60) : m.name;
  if (get(`SELECT id FROM payment_methods WHERE name = ? AND id <> ?`, name, id)) throw new HttpError(409, 'That payment option already exists.');
  const active = b.active !== undefined ? (b.active ? 1 : 0) : m.active;
  const sort = b.sort !== undefined ? Math.trunc(Number(b.sort) || 0) : m.sort;
  tx(() => {
    run(`UPDATE payment_methods SET name = ?, active = ?, sort = ? WHERE id = ?`, name, active, sort, id);
    if (name !== m.name) run(`UPDATE payments SET method_name = ? WHERE method_id = ?`, name, id);   // a rename applies to past payments too
  });
  const what = [name !== m.name && `renamed "${m.name}" → "${name}"`, active !== m.active && (active ? `showed "${name}"` : `hid "${name}"`)].filter(Boolean);
  audit(ctx.user, 'payments.option.update', null, id, what.join(', ') || `Payment option "${name}"`);
  broadcast(ctx.user, { type: 'payment-options', action: 'updated', id, summary: `changed payment options (${what.join(', ') || name})` });
  return get(`${METHOD_SELECT} WHERE m.id = ?`, id);
});

route('DELETE', '/api/payment-methods/:id', 'payments.options', (ctx) => {
  const id = intId(ctx.params.id);
  const m = get(`${METHOD_SELECT} WHERE m.id = ?`, id);
  if (!m) throw new HttpError(404, 'Payment option not found.');
  if (m.used) throw new HttpError(409, `"${m.name}" has been used for ${m.used} payment(s), so it can't be deleted. Hide it instead.`);
  run(`DELETE FROM payment_methods WHERE id = ?`, id);
  audit(ctx.user, 'payments.option.delete', null, id, `Deleted payment option "${m.name}"`);
  broadcast(ctx.user, { type: 'payment-options', action: 'deleted', id, summary: `deleted the payment option "${m.name}"` });
});

function cleanPayment(b) {
  const paid_on = required(b.paid_on, 'Payment date', 10);
  if (!isDate(paid_on)) throw new HttpError(400, 'The payment date is not a valid date.');
  const method = b.method_id ? get(`SELECT * FROM payment_methods WHERE id = ?`, intId(b.method_id)) : null;
  if (!method) throw new HttpError(400, 'Choose how the patient paid.');
  let description = str(b.description, 300);
  // 0 is allowed: the patient paid nothing this time. A reason is then required and kept at the front of the note.
  const amount_cents = /^\s*0+(\.0{1,2})?\s*$/.test(String(b.amount ?? '')) ? 0 : parseAmount(b.amount);
  if (amount_cents === 0 && !/^Nothing paid/.test(description || '')) {
    const why = str(b.zero_reason, 200);
    if (!why) throw new HttpError(400, 'Nothing paid (0): write why, e.g. "Will pay next visit".');
    description = `Nothing paid: ${why}${description ? ` (for ${description})` : ''}`.slice(0, 300);
  }
  return {
    paid_on, amount_cents, method_id: method.id, method_name: method.name, description, reference: str(b.reference, 100),
  };
}
const PAYMENT_SELECT = `SELECT y.*, p.first_name, p.last_name, p.file_no, u.full_name AS received_by_name,
                          COALESCE(v.dentist_id, y.dentist_id) AS paid_dentist_id, dd.full_name AS dentist_name
                        FROM payments y JOIN patients p ON p.id = y.patient_id LEFT JOIN users u ON u.id = y.received_by
                        LEFT JOIN visits v ON v.id = y.visit_id LEFT JOIN users dd ON dd.id = COALESCE(v.dentist_id, y.dentist_id)`;
// The dentist a payment made outside a visit counts for: the one chosen, "none", or (not chosen) the patient's last visit's dentist
function paymentDentist(b, pid) {
  if (b.dentist_id === 'none') return null;
  if (b.dentist_id) return checkDentist(b.dentist_id);
  const last = get(`SELECT dentist_id FROM visits WHERE patient_id = ? AND dentist_id IS NOT NULL ORDER BY visit_date DESC, id DESC LIMIT 1`, pid);
  return last ? last.dentist_id : null;
}

// ?patient_id=  or  ?from=YYYY-MM-DD&to=YYYY-MM-DD (default: today). Returns the rows plus totals per option.
route('GET', '/api/payments', 'payments.read', (ctx) => {
  let rows;
  if (ctx.query.patient_id) {
    rows = all(`${PAYMENT_SELECT} WHERE y.patient_id = ? ORDER BY y.paid_on DESC, y.id DESC`, intId(ctx.query.patient_id));
  } else {
    const from = ctx.query.from || localDate(); const to = ctx.query.to || from;
    if (!isDate(from) || !isDate(to)) throw new HttpError(400, 'Invalid date.');
    rows = all(`${PAYMENT_SELECT} WHERE y.paid_on BETWEEN ? AND ? ORDER BY y.paid_on DESC, y.id DESC LIMIT 5000`, from, to);
  }
  const byMethod = {}; const byDentist = new Map();
  for (const r of rows) {
    byMethod[r.method_name] = (byMethod[r.method_name] || 0) + r.amount_cents;
    const k = r.paid_dentist_id || 0;
    const d = byDentist.get(k) || { id: r.paid_dentist_id || null, name: r.dentist_name || 'No dentist', cents: 0, count: 0 };
    d.cents += r.amount_cents; d.count += 1; byDentist.set(k, d);
  }
  return {
    by_dentist: [...byDentist.values()].sort((a, b) => (!a.id) - (!b.id) || b.cents - a.cents),
    payments: rows,
    total_cents: rows.reduce((s, r) => s + r.amount_cents, 0),
    by_method: Object.entries(byMethod).map(([name, cents]) => ({ name, cents })).sort((a, b) => b.cents - a.cents),
  };
});

route('POST', '/api/payments', 'payments.write', async (ctx) => {
  const b = await ctx.body();
  const pid = intId(b.patient_id);
  getPatient(pid);
  const y = cleanPayment(b);
  if (!get(`SELECT active FROM payment_methods WHERE id = ?`, y.method_id).active) throw new HttpError(400, `"${y.method_name}" is no longer offered. Choose another option.`);
  if (b.appointment_id) {   // paid during a visit: only once the dentist has returned the patient to the front desk
    const st = (get(`SELECT status FROM appointments WHERE id = ?`, intId(b.appointment_id)) || {}).status;
    if (st && !['payment', 'done'].includes(st)) throw new HttpError(409, 'Payment can be taken once the dentist returns the patient to the front desk.');
  }
  const visitId = b.appointment_id ? ensureVisit(intId(b.appointment_id), ctx.user, pid).id : null;
  const now = nowIso();
  const dentistId = visitId ? get(`SELECT dentist_id FROM visits WHERE id = ?`, visitId).dentist_id : paymentDentist(b, pid);
  const id = Number(run(`INSERT INTO payments (patient_id, visit_id, dentist_id, paid_on, amount_cents, method_id, method_name, description, reference, received_by, created_at, updated_at)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, pid, visitId, dentistId, y.paid_on, y.amount_cents, y.method_id, y.method_name, y.description, y.reference,
  ctx.user.id, now, now).lastInsertRowid);
  const what = `${fmtCents(y.amount_cents)} by ${y.method_name} from ${patientName(pid)}`;
  audit(ctx.user, 'payment.create', 'patient', pid, `Received ${what}${y.description ? ` for ${y.description}` : ''}`);
  broadcast(ctx.user, { type: 'payment', action: 'created', id, patient_id: pid, summary: `recorded a payment of ${what}` });
  return get(`${PAYMENT_SELECT} WHERE y.id = ?`, id);
});

route('PUT', '/api/payments/:id', 'payments.edit', async (ctx) => {
  const id = intId(ctx.params.id);
  const old = get(`SELECT * FROM payments WHERE id = ?`, id);
  if (!old) throw new HttpError(404, 'Payment not found.');
  const b = await ctx.body();
  const y = cleanPayment(b);
  // a visit payment always counts for the visit's dentist; others can be moved to another dentist
  const dentistId = !old.visit_id && b.dentist_id !== undefined ? paymentDentist(b, old.patient_id) : old.dentist_id;
  run(`UPDATE payments SET paid_on = ?, amount_cents = ?, method_id = ?, method_name = ?, description = ?, reference = ?, dentist_id = ?, updated_at = ? WHERE id = ?`,
    y.paid_on, y.amount_cents, y.method_id, y.method_name, y.description, y.reference, dentistId, nowIso(), id);
  const changes = [old.amount_cents !== y.amount_cents && `amount ${fmtCents(old.amount_cents)} → ${fmtCents(y.amount_cents)}`,
    old.method_name !== y.method_name && `option ${old.method_name} → ${y.method_name}`, old.paid_on !== y.paid_on && `date ${old.paid_on} → ${y.paid_on}`].filter(Boolean);
  audit(ctx.user, 'payment.update', 'patient', old.patient_id, `Payment #${id} from ${patientName(old.patient_id)}: ${changes.join(', ') || 'details changed'}`);
  broadcast(ctx.user, { type: 'payment', action: 'updated', id, patient_id: old.patient_id, summary: `corrected a payment from ${patientName(old.patient_id)}` });
  return get(`${PAYMENT_SELECT} WHERE y.id = ?`, id);
});

route('DELETE', '/api/payments/:id', 'payments.edit', (ctx) => {
  const id = intId(ctx.params.id);
  const old = get(`SELECT * FROM payments WHERE id = ?`, id);
  if (!old) throw new HttpError(404, 'Payment not found.');
  run(`DELETE FROM payments WHERE id = ?`, id);
  audit(ctx.user, 'payment.delete', 'patient', old.patient_id, `Deleted payment of ${fmtCents(old.amount_cents)} (${old.method_name}, ${old.paid_on}) from ${patientName(old.patient_id)}`);
  broadcast(ctx.user, { type: 'payment', action: 'deleted', id, patient_id: old.patient_id, summary: `deleted a payment from ${patientName(old.patient_id)}` });
});

// ---------------------------------------------------------------------------
// API: treatment costs (charges) and balances. Payments can be made in parts; the balance is what is left.
// ---------------------------------------------------------------------------
const CHARGE_SELECT = `SELECT c.*, p.first_name, p.last_name, p.file_no, p.phone, p.insurance_number, u.full_name AS created_by_name, cu.full_name AS cleared_by_name
                       FROM charges c JOIN patients p ON p.id = c.patient_id LEFT JOIN users u ON u.id = c.created_by LEFT JOIN users cu ON cu.id = c.cleared_by`;
// What the patient owes = costs billed to the patient - payments. Insurance claims are counted separately.
function accountOf(pid) {
  const charged = get(`SELECT COALESCE(SUM(amount_cents), 0) AS s FROM charges WHERE patient_id = ? AND billed_to = 'patient'`, pid).s;
  const paid = get(`SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE patient_id = ?`, pid).s;
  const ins = get(`SELECT COALESCE(SUM(CASE WHEN claim_status = 'pending' THEN amount_cents END), 0) AS pending,
                          COALESCE(SUM(CASE WHEN claim_status = 'cleared' THEN amount_cents END), 0) AS cleared
                   FROM charges WHERE patient_id = ? AND billed_to = 'insurance'`, pid);
  return { charged_cents: charged, paid_cents: paid, balance_cents: charged - paid,
    insurance_pending_cents: ins.pending, insurance_cleared_cents: ins.cleared };
}
function cleanCharge(b) {
  const description = required(b.description, 'What the cost is for', 300);
  return { amount_cents: parseAmount(b.amount), description, claim_ref: str(b.claim_ref, 100) };
}

// Who enters the cost depends on how the patient pays: insurance -> the secretary, cash / other -> the dentist.
function assertCanSetCost(user, pid) {
  if (user.role === 'admin') return;
  const p = get(`SELECT payer_type FROM patients WHERE id = ?`, pid);
  if (!p) throw new HttpError(404, 'Patient not found.');
  if (!p.payer_type) throw new HttpError(400, 'First set how this patient pays (insurance or cash / other): that decides who enters the cost.');
  const insured = String(p.payer_type || '').startsWith('insurance');
  if (insured && !can(user, 'charges.insurance')) throw new HttpError(403, 'This patient pays by insurance, so the secretary enters the cost.');
  if (!insured && !can(user, 'charges.write')) throw new HttpError(403, 'This patient pays cash / other, so the dentist enters the cost.');
}

route('POST', '/api/charges', 'payments.read', async (ctx) => {
  const b = await ctx.body();
  const pid = intId(b.patient_id);
  getPatient(pid);
  assertCanSetCost(ctx.user, pid);
  const c = cleanCharge(b);
  const charged_on = b.charged_on && isDate(b.charged_on) ? b.charged_on : localDate();
  if (b.appointment_id) assertCostWindow(ctx.user, intId(b.appointment_id), isInsured(pid));
  const visitId = b.appointment_id ? ensureVisit(intId(b.appointment_id), ctx.user, pid).id : null;
  if (visitId) run(`UPDATE visits SET bill_status = NULL, bill_note = NULL WHERE id = ?`, visitId);
  // insurance patients: by default the amount is claimed from the insurance company
  const pat = get(`SELECT payer_type, insurance_provider FROM patients WHERE id = ?`, pid);
  const toInsurance = b.billed_to === 'insurance';
  if (toInsurance && !String(pat.payer_type || '').startsWith('insurance')) throw new HttpError(400, 'This patient is not marked as an insurance patient.');
  const insurer = toInsurance ? (insurerName(str(b.insurer, 100)) || pat.insurance_provider || 'Insurance') : null;
  const now = nowIso();
  const id = Number(run(`INSERT INTO charges (patient_id, visit_id, charged_on, amount_cents, description, billed_to, claim_status, insurer, claim_ref, created_by, created_at, updated_at)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, pid, visitId, charged_on, c.amount_cents, c.description, toInsurance ? 'insurance' : 'patient',
  toInsurance ? 'pending' : null, insurer, c.claim_ref, ctx.user.id, now, now).lastInsertRowid);
  audit(ctx.user, 'charge.create', 'patient', pid, `${toInsurance ? `Insurance claim (${insurer})` : 'Cost'} ${fmtCents(c.amount_cents)} for ${c.description} (${patientName(pid)})`);
  broadcast(ctx.user, { type: 'charge', action: 'created', id, patient_id: pid, summary: toInsurance ? `added an insurance claim for ${patientName(pid)}` : `set a treatment cost for ${patientName(pid)}` });
  return get(`${CHARGE_SELECT} WHERE c.id = ?`, id);
});

// "Already billed" / "No bill" for a visit: by whoever enters this patient's cost, in the same window
const BILL_LABEL = { already_billed: 'Already billed', no_bill: 'No bill' };
route('PUT', '/api/appointments/:id/bill', 'payments.read', async (ctx) => {
  const apptId = intId(ctx.params.id);
  const a = get(`SELECT * FROM appointments WHERE id = ?`, apptId);
  if (!a) throw new HttpError(404, 'This visit no longer exists.');
  const b = await ctx.body();
  const status = b.status || null;
  if (status && !BILL_LABEL[status]) throw new HttpError(400, 'Choose "Already billed" or "No bill".');
  assertCanSetCost(ctx.user, a.patient_id);
  assertCostWindow(ctx.user, apptId, isInsured(a.patient_id));
  const v = ensureVisit(apptId, ctx.user, a.patient_id);
  if (status && get(`SELECT 1 AS x FROM charges WHERE visit_id = ? LIMIT 1`, v.id)) throw new HttpError(409, 'This visit already has a cost entered. Remove it first if nothing should be charged.');
  const note = status ? str(b.note, 300) : null;
  if (status && !note) throw new HttpError(400, `Write the reason for "${BILL_LABEL[status]}" (e.g. billed on 12 Dec with the braces plan).`);
  run(`UPDATE visits SET bill_status = ?, bill_note = ?, updated_at = ? WHERE id = ?`, status, note, nowIso(), v.id);
  const summary = status ? `marked the visit of ${patientName(a.patient_id)} as "${BILL_LABEL[status]}"${note ? ` (${note})` : ''}` : `cleared "already billed / no bill" for ${patientName(a.patient_id)}`;
  audit(ctx.user, 'visit.bill', 'patient', a.patient_id, summary);
  broadcast(ctx.user, { type: 'charge', action: 'updated', patient_id: a.patient_id, summary });
  return { status, note };
});

route('PUT', '/api/charges/:id', 'payments.read', async (ctx) => {
  const id = intId(ctx.params.id);
  const old = get(`SELECT * FROM charges WHERE id = ?`, id);
  if (!old) throw new HttpError(404, 'Cost not found.');
  assertCanSetCost(ctx.user, old.patient_id);
  if (old.claim_status === 'cleared' && ctx.user.role !== 'admin') throw new HttpError(400, 'This claim has been paid by the insurer and can no longer be changed.');
  if (chargeAppt(old)) assertCostWindow(ctx.user, chargeAppt(old), isInsured(old.patient_id));
  const c = cleanCharge(await ctx.body());
  run(`UPDATE charges SET amount_cents = ?, description = ?, claim_ref = COALESCE(?, claim_ref), updated_at = ? WHERE id = ?`, c.amount_cents, c.description, c.claim_ref, nowIso(), id);
  audit(ctx.user, 'charge.update', 'patient', old.patient_id, `Cost #${id} (${patientName(old.patient_id)}): ${fmtCents(old.amount_cents)} → ${fmtCents(c.amount_cents)}, ${c.description}`);
  broadcast(ctx.user, { type: 'charge', action: 'updated', id, patient_id: old.patient_id, summary: `corrected a treatment cost for ${patientName(old.patient_id)}` });
  return get(`${CHARGE_SELECT} WHERE c.id = ?`, id);
});

route('DELETE', '/api/charges/:id', 'payments.read', (ctx) => {
  const id = intId(ctx.params.id);
  const old = get(`SELECT * FROM charges WHERE id = ?`, id);
  if (!old) throw new HttpError(404, 'Cost not found.');
  assertCanSetCost(ctx.user, old.patient_id);
  if (chargeAppt(old)) assertCostWindow(ctx.user, chargeAppt(old), isInsured(old.patient_id));
  run(`DELETE FROM charges WHERE id = ?`, id);
  audit(ctx.user, 'charge.delete', 'patient', old.patient_id, `Deleted cost ${fmtCents(old.amount_cents)} for ${old.description} (${patientName(old.patient_id)})`);
  broadcast(ctx.user, { type: 'charge', action: 'deleted', id, patient_id: old.patient_id, summary: `removed a treatment cost for ${patientName(old.patient_id)}` });
});

// Everyone who still owes money, largest balance first (for the Payments page)
route('GET', '/api/balances', 'payments.read', () => all(`
  SELECT p.id, p.file_no, p.first_name, p.last_name, p.phone, c.s AS charged_cents, COALESCE(y.s, 0) AS paid_cents,
         c.s - COALESCE(y.s, 0) AS balance_cents, y.last_paid
  FROM patients p
  JOIN (SELECT patient_id, SUM(amount_cents) AS s FROM charges WHERE billed_to = 'patient' GROUP BY patient_id) c ON c.patient_id = p.id
  LEFT JOIN (SELECT patient_id, SUM(amount_cents) AS s, MAX(paid_on) AS last_paid FROM payments GROUP BY patient_id) y ON y.patient_id = p.id
  WHERE c.s - COALESCE(y.s, 0) > 0
  ORDER BY balance_cents DESC LIMIT 500`));

// ---- Insurance claims page: everything billed to insurers, by status, with totals per insurer
route('GET', '/api/claims', 'claims.manage', (ctx) => {
  const status = ['pending', 'cleared', 'rejected'].includes(ctx.query.status) ? ctx.query.status : 'pending';
  const rows = all(`${CHARGE_SELECT} WHERE c.billed_to = 'insurance' AND c.claim_status = ? OR (? = 'rejected' AND c.claim_status = 'rejected')
                    ORDER BY ${status === 'pending' ? 'c.charged_on, c.id' : 'COALESCE(c.cleared_on, c.updated_at) DESC, c.id DESC'} LIMIT 2000`, status, status);
  const counts = Object.fromEntries(all(`SELECT claim_status AS s, COUNT(*) AS n, SUM(amount_cents) AS c FROM charges WHERE claim_status IS NOT NULL GROUP BY claim_status`)
    .map((x) => [x.s, { n: x.n, cents: x.c }]));
  return { status, claims: rows, total_cents: rows.reduce((t, r) => t + r.amount_cents, 0), counts,
    by_insurer: sumByInsurer(rows) };
});
// Known insurers (one spelling each), offered as suggestions when typing the insurance provider
route('GET', '/api/insurers', 'patients.read', () =>
  all(`SELECT name FROM (SELECT insurance_provider AS name FROM patients WHERE insurance_provider IS NOT NULL
       UNION ALL SELECT insurer FROM charges WHERE insurer IS NOT NULL) GROUP BY lower(trim(name)) ORDER BY COUNT(*) DESC, name LIMIT 200`).map((r) => r.name));
// Money insurers still owe (claims waiting to be cleared), for the Payments page: a read-only list.
// Clearing / rejecting is on the Insurance claims page (admin and front desk).
route('GET', '/api/insurance-due', 'payments.read', () => {
  const rows = all(`${CHARGE_SELECT} WHERE c.billed_to = 'insurance' AND c.claim_status = 'pending' ORDER BY c.charged_on, c.id LIMIT 2000`)
    .map((r) => ({ id: r.id, patient_id: r.patient_id, first_name: r.first_name, last_name: r.last_name, file_no: r.file_no, insurer: r.insurer,
      description: r.description, amount_cents: r.amount_cents, charged_on: r.charged_on, claim_ref: r.claim_ref }));
  return { claims: rows, total_cents: rows.reduce((t, r) => t + r.amount_cents, 0),
    by_insurer: sumByInsurer(rows) };
});
function claimFor(id) {
  const c = get(`SELECT * FROM charges WHERE id = ?`, id);
  if (!c || c.billed_to !== 'insurance' && c.claim_status !== 'rejected') throw new HttpError(404, 'Claim not found.');
  return c;
}
// The insurer paid: the claim is cleared
route('POST', '/api/claims/:id/clear', 'claims.manage', async (ctx) => {
  const id = intId(ctx.params.id); const c = claimFor(id); const b = await ctx.body();
  if (c.claim_status !== 'pending') throw new HttpError(400, 'Only a claim that is still waiting can be cleared.');
  const on = b.cleared_on && isDate(b.cleared_on) ? b.cleared_on : localDate();
  run(`UPDATE charges SET claim_status = 'cleared', cleared_on = ?, cleared_by = ?, claim_ref = COALESCE(?, claim_ref), claim_note = ?, updated_at = ? WHERE id = ?`,
    on, ctx.user.id, str(b.claim_ref, 100), str(b.note, 300), nowIso(), id);
  audit(ctx.user, 'claim.clear', 'patient', c.patient_id, `${c.insurer} paid ${fmtCents(c.amount_cents)} for ${c.description} (${patientName(c.patient_id)})`);
  broadcast(ctx.user, { type: 'charge', action: 'updated', id, patient_id: c.patient_id, summary: `cleared an insurance claim for ${patientName(c.patient_id)}` });
  return get(`${CHARGE_SELECT} WHERE c.id = ?`, id);
});
// The insurer refused: the amount moves onto the patient's own bill
route('POST', '/api/claims/:id/reject', 'claims.manage', async (ctx) => {
  const id = intId(ctx.params.id); const c = claimFor(id); const b = await ctx.body();
  if (c.claim_status !== 'pending') throw new HttpError(400, 'Only a claim that is still waiting can be rejected.');
  run(`UPDATE charges SET claim_status = 'rejected', billed_to = 'patient', cleared_on = ?, cleared_by = ?, claim_note = ?, updated_at = ? WHERE id = ?`,
    localDate(), ctx.user.id, str(b.note, 300), nowIso(), id);
  audit(ctx.user, 'claim.reject', 'patient', c.patient_id, `${c.insurer} rejected ${fmtCents(c.amount_cents)} for ${c.description}; moved to ${patientName(c.patient_id)}'s bill`);
  broadcast(ctx.user, { type: 'charge', action: 'updated', id, patient_id: c.patient_id, summary: `marked an insurance claim as rejected for ${patientName(c.patient_id)}` });
  return get(`${CHARGE_SELECT} WHERE c.id = ?`, id);
});

// ---------------------------------------------------------------------------
// API: reminders to contact a patient (e.g. "recall in 6 months"). The dentist (during a visit) or the front desk sets them;
// everyone sees them on the Reminders page, and the front desk (or a dentist) marks them done once the patient is contacted.
// ---------------------------------------------------------------------------
const REMINDER_SELECT = `SELECT r.*, p.first_name, p.last_name, p.file_no, p.phone, p.alt_phone, p.payer_type, p.title AS patient_title, p.vip AS patient_vip,
                          cu.full_name AS created_by_name, du.full_name AS done_by_name, a.start_at AS visit_at
                        FROM reminders r JOIN patients p ON p.id = r.patient_id LEFT JOIN users cu ON cu.id = r.created_by
                        LEFT JOIN users du ON du.id = r.done_by LEFT JOIN appointments a ON a.id = r.appointment_id`;
const remindersDue = () => get(`SELECT COUNT(*) AS n FROM reminders WHERE done_at IS NULL AND due_on <= ?`, localDate()).n;
route('GET', '/api/reminders', 'patients.read', (ctx) => {
  const day = localDate();
  if (ctx.query.patient_id) return { reminders: all(`${REMINDER_SELECT} WHERE r.patient_id = ? ORDER BY r.done_at IS NOT NULL, r.due_on DESC`, intId(ctx.query.patient_id)) };
  const status = ['due', 'upcoming', 'done'].includes(ctx.query.status) ? ctx.query.status : 'due';
  const where = { due: 'r.done_at IS NULL AND r.due_on <= ?1', upcoming: 'r.done_at IS NULL AND r.due_on > ?1', done: 'r.done_at IS NOT NULL AND ?1 = ?1' }[status];
  const order = status === 'done' ? 'r.done_at DESC' : 'r.due_on, r.id';
  const counts = get(`SELECT SUM(done_at IS NULL AND due_on <= ?1) AS due, SUM(done_at IS NULL AND due_on > ?1) AS upcoming, SUM(done_at IS NOT NULL) AS done FROM reminders`, day);
  return { status, today: day, reminders: all(`${REMINDER_SELECT} WHERE ${where} ORDER BY ${order} LIMIT 1000`, day),
    counts: { due: counts.due || 0, upcoming: counts.upcoming || 0, done: counts.done || 0 } };
});
route('GET', '/api/reminders/due-count', 'patients.read', () => ({ due: remindersDue() }));
route('POST', '/api/reminders', 'patients.read', async (ctx) => {
  if (!can(ctx.user, 'visits.write') && !can(ctx.user, 'appointments.write') && ctx.user.role !== 'admin') throw new HttpError(403, 'You cannot set reminders.');   // dentists and the front desk
  const b = await ctx.body();
  const pid = intId(b.patient_id); getPatient(pid);
  const apptId = b.appointment_id ? intId(b.appointment_id) : null;
  if (apptId) {
    const a = get(`SELECT * FROM appointments WHERE id = ?`, apptId);
    if (!a || a.patient_id !== pid) throw new HttpError(400, 'That visit belongs to another patient.');
    assertOwnAppt(ctx.user, a);
  }
  const due_on = String(b.due_on || '');
  if (!isDate(due_on)) throw new HttpError(400, 'Choose when to remind the patient.');
  if (due_on < localDate()) throw new HttpError(400, 'The reminder date is in the past.');
  const note = str(b.note, 300);
  const id = Number(run(`INSERT INTO reminders (patient_id, appointment_id, due_on, note, created_by, created_at) VALUES (?,?,?,?,?,?)`,
    pid, apptId, due_on, note, ctx.user.id, nowIso()).lastInsertRowid);
  const summary = `set a reminder for ${patientName(pid)} on ${due_on}${note ? ` (${note})` : ''}`;
  audit(ctx.user, 'reminder.create', 'patient', pid, summary);
  broadcast(ctx.user, { type: 'reminder', action: 'created', id, patient_id: pid, summary });
  return get(`${REMINDER_SELECT} WHERE r.id = ?`, id);
});
route('POST', '/api/reminders/:id/done', 'patients.read', async (ctx) => {
  if (!can(ctx.user, 'appointments.write') && !can(ctx.user, 'visits.write')) throw new HttpError(403, 'You cannot mark reminders as done.');
  const id = intId(ctx.params.id);
  const r = get(`SELECT * FROM reminders WHERE id = ?`, id);
  if (!r) throw new HttpError(404, 'Reminder not found.');
  const b = await ctx.body();
  if (b.undo) run(`UPDATE reminders SET done_at = NULL, done_by = NULL, done_note = NULL WHERE id = ?`, id);
  else run(`UPDATE reminders SET done_at = ?, done_by = ?, done_note = ? WHERE id = ?`, nowIso(), ctx.user.id, str(b.note, 300), id);
  const summary = b.undo ? `reopened a reminder for ${patientName(r.patient_id)}` : `marked the reminder for ${patientName(r.patient_id)} as done${str(b.note, 300) ? ` (${str(b.note, 300)})` : ''}`;
  audit(ctx.user, 'reminder.done', 'patient', r.patient_id, summary);
  broadcast(ctx.user, { type: 'reminder', action: 'updated', id, patient_id: r.patient_id, summary });
  return get(`${REMINDER_SELECT} WHERE r.id = ?`, id);
});
route('DELETE', '/api/reminders/:id', 'patients.read', (ctx) => {
  const id = intId(ctx.params.id);
  const r = get(`SELECT * FROM reminders WHERE id = ?`, id);
  if (!r) throw new HttpError(404, 'Reminder not found.');
  if (ctx.user.role !== 'admin' && r.created_by !== ctx.user.id) throw new HttpError(403, 'Only the person who set this reminder (or an administrator) can delete it.');
  run(`DELETE FROM reminders WHERE id = ?`, id);
  const summary = `deleted a reminder for ${patientName(r.patient_id)} (${r.due_on})`;
  audit(ctx.user, 'reminder.delete', 'patient', r.patient_id, summary);
  broadcast(ctx.user, { type: 'reminder', action: 'deleted', id, patient_id: r.patient_id, summary });
});

// ---------------------------------------------------------------------------
// API: appointments & today's queue
// ---------------------------------------------------------------------------
const APPT_STATUSES = ['requested', 'scheduled', 'waiting', 'in_chair', 'approval', 'payment', 'done', 'cancelled', 'no_show'];   // approval: with the front desk for the insurer's approval   // requested: waiting for a dentist's approval (red-listed patient)
// The visit flow and who moves it on: front desk marks arrival -> ONLY a dentist calls the patient in ->
// the dentist returns them to the front desk ("payment") -> the front desk takes payment and ends the visit.
const STEP_RULES = {
  in_chair: { perm: 'visits.write', msg: 'Only a dentist can call a patient in.' },
  payment: { perm: 'visits.write', msg: 'Only the dentist returns the patient to the front desk.', from: ['in_chair', 'payment'] },
  approval: { perm: 'visits.write', msg: 'Only the dentist sends the patient for insurance approval.', from: ['in_chair', 'approval'],
    fromMsg: 'Only a patient in the chair can be sent for insurance approval.' },
  no_show: { perm: 'appointments.write', msg: 'You cannot mark appointments as missed.', from: ['scheduled', 'waiting', 'no_show'],
    fromMsg: 'Only a booked or waiting appointment can be marked as missed.' },
  done: { perm: 'payments.write', msg: 'The front desk ends the visit after the payment.', from: ['payment', 'done', 'approval'],   // approval: only "another day" (checked below)
    fromMsg: 'The dentist must first return the patient to the front desk for payment.' },
};
const niceDateTime = (dt) => `${Number(dt.slice(8, 10))} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(dt.slice(5, 7)) - 1]} ${dt.slice(0, 4)}, ${dt.slice(11, 16)}`;
function checkStep(user, from, to) {
  const r = STEP_RULES[to];
  if (!r || from === to) return;
  if (!can(user, r.perm)) throw new HttpError(403, r.msg);
  if (r.from && !r.from.includes(from) && user.role !== 'admin') throw new HttpError(400, r.fromMsg || r.msg);
}
const APPT_SELECT = `SELECT a.*, p.first_name, p.last_name, p.file_no, p.phone, p.allergies, p.medical_history, p.payer_type, p.insurance_provider, p.insurance_limit_cents, p.redlisted_at, p.redlist_note, p.vip AS patient_vip, p.vip_note AS patient_vip_note, p.title AS patient_title, d.full_name AS dentist_name
                     FROM appointments a JOIN patients p ON p.id = a.patient_id LEFT JOIN users d ON d.id = a.dentist_id`;

route('GET', '/api/appointments', 'appointments.read', (ctx) => {
  autoMarkMissed();
  if (ctx.query.patient_id) {
    return all(`${APPT_SELECT} WHERE a.patient_id = ? ORDER BY a.start_at DESC`, intId(ctx.query.patient_id));
  }
  const date = ctx.query.date || localDate();
  if (!isDate(date)) throw new HttpError(400, 'Invalid date.');
  return all(`${APPT_SELECT} WHERE a.start_at BETWEEN ? AND ? ORDER BY a.start_at, a.id`, `${date}T00:00`, `${date}T23:59`);
});

// ---- Double booking. A dentist can't have two active appointments at overlapping times. When booking ahead
// this is refused; when checking someone in now, the front desk is warned (and told about the patient's own
// booking today, if any) and may go ahead anyway with override: true.
const ACTIVE_STATUSES = ['requested', 'scheduled', 'waiting', 'in_chair'];   // a booking waiting for approval already holds its slot
const toMin = (dt) => { const [h, m] = dt.slice(11, 16).split(':').map(Number); return h * 60 + m; };
const hhmm = (dt) => dt.slice(11, 16);
function checkDentist(id) {
  if (!id) return null;
  const d = get(`SELECT id, role, active FROM users WHERE id = ?`, intId(id));
  if (!d || d.role !== 'dentist' || !d.active) throw new HttpError(400, 'Choose a dentist from the list.');
  return d.id;
}
function dentistClashes(dentistId, start_at, duration, excludeId) {
  if (!dentistId) return [];
  const day = start_at.slice(0, 10); const s = toMin(start_at); const e = s + duration;
  return all(`${APPT_SELECT} WHERE a.dentist_id = ? AND a.start_at BETWEEN ? AND ? AND a.status IN ('requested','scheduled','waiting','in_chair') AND a.id <> ?
             ORDER BY a.start_at`, dentistId, `${day}T00:00`, `${day}T23:59`, excludeId || 0)
    .filter((a) => toMin(a.start_at) < e && s < toMin(a.start_at) + a.duration_min);
}
const clashText = (c) => `${c.dentist_name} already has ${c.first_name} ${c.last_name} at ${hhmm(c.start_at)}–${
  (() => { const t = toMin(c.start_at) + c.duration_min; return `${pad(Math.floor(t / 60) % 24)}:${pad(t % 60)}`; })()} (${c.status.replace('_', ' ')}).`;
// An insurance patient's arrival needs the insurance limit for this visit (428 + details, so the screen can ask for it)
const insuredP = (p) => String(p?.payer_type || '').startsWith('insurance');
function arrivalLimit(b, pid) {
  const p = get(`SELECT id, first_name, last_name, payer_type, insurance_provider, insurance_limit_cents FROM patients WHERE id = ?`, pid);
  if (!insuredP(p)) return null;
  if (!String(b.insurance_limit ?? '').trim()) {
    throw new HttpError(428, `Enter the insurance limit for this visit (${p.first_name} ${p.last_name}, ${p.insurance_provider || 'insurance'}).`, {
      needs_limit: { patient_id: p.id, name: `${p.first_name} ${p.last_name}`, provider: p.insurance_provider, last_cents: p.insurance_limit_cents },
    });
  }
  const word = LIMIT_WORDS[String(b.insurance_limit).trim().toLowerCase()];
  if (word) return { cents: null, hidden: word };
  const cents = parseAmount(b.insurance_limit);
  run(`UPDATE patients SET insurance_limit_cents = ? WHERE id = ?`, cents, pid);   // the latest limit, offered next time
  return { cents, hidden: 0 };
}
// Instead of an amount: 'hidden' (the insurer does not disclose the limit) or 'already_billed' (billed to the insurer before)
const LIMIT_WORDS = { hidden: 1, already_billed: 2 };
// Check-in: everything the front desk should know before a walk-in is added. Throws 409 unless override.
function checkInWarnings(pid, dentistId, start_at, duration, override) {
  if (override) return;
  const clashes = dentistClashes(dentistId, start_at, duration);
  const booked = pid ? get(`${APPT_SELECT} WHERE a.patient_id = ? AND a.status IN ('scheduled','no_show') AND a.start_at BETWEEN ? AND ? ORDER BY a.status = 'scheduled' DESC, a.start_at`,
    pid, `${start_at.slice(0, 10)}T00:00`, `${start_at.slice(0, 10)}T23:59`) : null;
  if (!clashes.length && !booked) return;
  const msg = [booked && `${booked.first_name} ${booked.last_name} ${booked.status === 'no_show' ? 'had' : 'already has'} an appointment today at ${hhmm(booked.start_at)}${booked.dentist_name ? ` with ${booked.dentist_name}` : ''}${booked.status === 'no_show' ? ' (marked missed: they arrived late)' : ''}.`,
    ...clashes.map(clashText)].filter(Boolean).join(' ');
  throw new HttpError(409, msg, { conflict: { booked: booked || null, clashes } });
}
function assertNoBookingClash(dentistId, start_at, duration, excludeId) {
  const c = dentistClashes(dentistId, start_at, duration, excludeId);
  if (c.length) throw new HttpError(409, `${clashText(c[0])} Choose another time or another dentist.`, { conflict: { clashes: c, booked: null, hard: true } });
}

route('POST', '/api/appointments', 'appointments.write', async (ctx) => {
  const b = await ctx.body();
  const pid = intId(b.patient_id);
  getPatient(pid);
  const start_at = b.start_at === 'now' ? localDateTime() : required(b.start_at, 'Date and time', 16);
  if (!isDateTime(start_at)) throw new HttpError(400, 'Invalid date/time.');
  let status = b.status === 'waiting' ? 'waiting' : 'scheduled';   // new: booked ahead, or checked in now
  // red-listed patient booked ahead by the front desk: the booking waits for a dentist's approval
  if (status === 'scheduled' && get(`SELECT redlisted_at FROM patients WHERE id = ?`, pid).redlisted_at && !can(ctx.user, 'redlist.manage')) status = 'requested';
  const duration = Math.min(Math.max(Number(b.duration_min) || 30, 5), 480);
  const dentistId = checkDentist(b.dentist_id);
  if (status === 'waiting') checkInWarnings(pid, dentistId, start_at, duration, b.override === true);
  else if (ACTIVE_STATUSES.includes(status)) assertNoBookingClash(dentistId, start_at, duration);
  const limit = status === 'waiting' ? arrivalLimit(b, pid) : null;
  const vip = b.vip === true || b.vip === 'on' || b.vip === 1 ? 1 : 0;
  const vipNote = vip ? str(b.vip_note, 200) : null;
  const now = nowIso();
  const id = Number(run(`INSERT INTO appointments (patient_id, start_at, duration_min, dentist_id, reason, status, visit_limit_cents, visit_limit_hidden, vip, vip_note, created_by, created_at, updated_at)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, pid, start_at, duration, dentistId,
  str(b.reason, 300), status, limit ? limit.cents : null, limit ? limit.hidden : 0, vip, vipNote, ctx.user.id, now, now).lastInsertRowid);
  const what = (get(`SELECT vip FROM patients WHERE id = ?`, pid).vip ? '⭐ VIP: ' : '') + (status === 'waiting' ? 'checked in' : status === 'requested' ? `asks a dentist to approve a booking (${start_at.replace('T', ' ')}) for red-listed` : `booked ${start_at.replace('T', ' ')} for`);
  audit(ctx.user, 'appointment.create', 'patient', pid, `${what} ${patientName(pid)}${b.override ? ' (double booking allowed)' : ''}`);
  broadcast(ctx.user, { type: 'appointment', action: 'created', id, patient_id: pid, dentist_id: dentistId, status, summary: `${what} ${patientName(pid)}` });
  return get(`${APPT_SELECT} WHERE a.id = ?`, id);
});

route('PUT', '/api/appointments/:id', 'appointments.write', async (ctx) => {
  const id = intId(ctx.params.id);
  const a = get(`SELECT * FROM appointments WHERE id = ?`, id);
  if (!a) throw new HttpError(404, 'Appointment not found.');
  const b = await ctx.body();
  const status = b.status !== undefined ? b.status : a.status;
  if (!APPT_STATUSES.includes(status)) throw new HttpError(400, 'Invalid status.');
  assertOwnAppt(ctx.user, a);
  checkStep(ctx.user, a.status, status);
  // a booking for a red-listed patient: only a dentist (or the admin) approves it; anyone may cancel it
  if (status === 'requested' && a.status !== 'requested') throw new HttpError(400, 'Bookings only wait for approval when a red-listed patient is booked.');
  if (a.status === 'requested' && status !== 'requested' && status !== 'cancelled') {
    if (!can(ctx.user, 'redlist.manage')) throw new HttpError(403, 'This patient is red-listed: a dentist must approve the booking first.');
    if (status !== 'scheduled' && ctx.user.role !== 'admin') throw new HttpError(400, 'Approve the booking first.');
  }
  // cash / other patients: the dentist must enter the treatment cost before sending the patient to the front desk
  if (status === 'payment' && a.status !== 'payment') {
    const pt = get(`SELECT payer_type FROM patients WHERE id = ?`, a.patient_id);
    const costed = get(`SELECT 1 AS x FROM charges c JOIN visits v ON v.id = c.visit_id WHERE v.appointment_id = ? LIMIT 1`, id)
      || get(`SELECT 1 AS x FROM visits WHERE appointment_id = ? AND bill_status IS NOT NULL`, id);
    if (!pt.payer_type) throw new HttpError(409, 'First set how this patient pays (insurance or cash / other).');
    if (!String(pt.payer_type || '').startsWith('insurance') && !costed) throw new HttpError(409, 'Enter the treatment cost first (or mark the visit "Already billed" or "No bill"). A cash patient can only go to the front desk once the dentist has entered what they need to pay.');
  }
  // insurance approval: the dentist sends an insurance patient with what needs approving; only the front desk sends them back, with the outcome
  const APPROVAL_LABEL = { approved: 'approved', denied: 'denied', later: 'to be done another day' };
  let appr = { status: a.approval_status, request: a.approval_request, reply: a.approval_reply, plan: a.approval_plan, billing: a.approval_billing, mode: a.approval_mode };
  if (status === 'approval' && a.status !== 'approval') {
    if (!isInsured(a.patient_id)) throw new HttpError(400, 'Only insurance patients are sent for insurance approval.');
    // the treatment plan and what to charge (from the doctor's notes) go to the front desk with the request
    const v = get(`SELECT treatment_plan, billing FROM visits WHERE appointment_id = ?`, id) || {};
    if (!v.treatment_plan && !v.billing) throw new HttpError(400, 'Write the treatment plan and what to charge in the notes first: they are sent to the secretary for the approval.');
    appr = { status: 'pending', request: str(b.approval_request, 500), reply: null, plan: v.treatment_plan || null, billing: v.billing || null,
      mode: b.approval_mode === 'later' ? 'later' : 'today' };
  }
  if (a.status === 'approval' && status === 'done' && appr.mode !== 'later') throw new HttpError(400, 'The front desk first sends the patient back to the dentist with the approval outcome.');
  if (a.status === 'approval' && status !== 'approval' && ctx.user.role !== 'admin') {
    if (status === 'waiting' || status === 'done') {
      if (!can(ctx.user, 'payments.write')) throw new HttpError(403, 'The front desk sends the patient back with the approval outcome.');
    } else if (status !== 'in_chair') throw new HttpError(400, 'The front desk first sends the patient back to the dentist with the approval outcome.');
  }
  // approval another day: the front desk ends the visit; the note says what was requested / when the patient comes back
  if (a.status === 'approval' && status === 'done') appr = { ...appr, status: 'later', reply: str(b.approval_reply, 300) };
  if (a.status === 'approval' && status === 'waiting') {
    if (!APPROVAL_LABEL[b.approval_status]) throw new HttpError(400, 'Choose the outcome: approved, denied or to be done another day.');
    appr = { ...appr, status: b.approval_status, reply: str(b.approval_reply, 300) };
    if (appr.status === 'denied' && !appr.reply) throw new HttpError(400, 'Write why the insurer denied the approval.');
  }
  if (a.status === 'approval' && status === 'in_chair' && appr.status === 'pending') appr.status = null;
  // the front desk sends a patient back from payment to the dentist to correct something entered by mistake
  const sentBack = a.status === 'payment' && status === 'waiting';
  if (sentBack && !can(ctx.user, 'payments.write') && ctx.user.role !== 'admin') throw new HttpError(403, 'The front desk sends the patient back to the dentist.');
  const returnNote = sentBack ? str(b.return_note, 300) : status === 'payment' || status === 'done' ? null : a.return_note;
  if (sentBack && !returnNote) throw new HttpError(400, 'Write what needs correcting (e.g. wrong tooth in the treatment, cost entered twice).');   // the dentist took the patient back before an answer
  // a dentist who calls in a patient meant for "any dentist" takes them on
  const takeOn = status === 'in_chair' && a.status !== 'in_chair' && !a.dentist_id && ctx.user.role === 'dentist' && b.dentist_id === undefined;
  const start_at = b.start_at !== undefined ? required(b.start_at, 'Date and time', 16) : a.start_at;
  if (!isDateTime(start_at)) throw new HttpError(400, 'Invalid date/time.');
  const duration = b.duration_min !== undefined ? Math.min(Math.max(Number(b.duration_min) || 30, 5), 480) : a.duration_min;
  const dentist = takeOn ? ctx.user.id : b.dentist_id !== undefined ? (Number(b.dentist_id) === a.dentist_id ? a.dentist_id : checkDentist(b.dentist_id)) : a.dentist_id;
  const reason = b.reason !== undefined ? str(b.reason, 300) : a.reason;
  // moving it (time, length, dentist) or bringing a cancelled one back must not double-book the dentist
  const moved = start_at !== a.start_at || duration !== a.duration_min || (dentist !== a.dentist_id && !takeOn)
    || (ACTIVE_STATUSES.includes(status) && !ACTIVE_STATUSES.includes(a.status));
  if (moved && ACTIVE_STATUSES.includes(status) && a.status !== 'approval' && !sentBack) assertNoBookingClash(dentist, start_at, duration, id);   // back from approval: same visit, not a new booking
  const arriving = status === 'waiting' && !['waiting', 'in_chair', 'approval', 'payment', 'done'].includes(a.status);
  const lim = arriving || (b.insurance_limit !== undefined && isInsured(a.patient_id)) ? arrivalLimit(b, a.patient_id) : null;
  const limit = lim ? lim.cents : a.visit_limit_cents, limitHidden = lim ? lim.hidden : a.visit_limit_hidden;
  const vip = b.vip !== undefined ? (b.vip === true || b.vip === 'on' || b.vip === 1 ? 1 : 0) : a.vip;
  const vipNote = !vip ? null : b.vip_note !== undefined ? str(b.vip_note, 200) : a.vip_note;
  run(`UPDATE appointments SET status = ?, start_at = ?, duration_min = ?, dentist_id = ?, reason = ?, visit_limit_cents = ?, visit_limit_hidden = ?, vip = ?, vip_note = ?, approval_status = ?, approval_request = ?, approval_reply = ?, approval_plan = ?, approval_billing = ?, approval_mode = ?, return_note = ?, updated_at = ? WHERE id = ?`,
    status, start_at, duration, dentist, reason, limit, limitHidden, vip, vipNote, appr.status, appr.request, appr.reply, appr.plan, appr.billing, appr.mode, returnNote, nowIso(), id);
  // missed -> red-listed; attending (called into the chair) takes them off the list again
  if (status === 'no_show' && a.status !== 'no_show') run(`UPDATE patients SET redlisted_at = ?, redlist_note = ? WHERE id = ?`, nowIso(), `Missed the appointment of ${niceDateTime(a.start_at)}`, a.patient_id);
  // attending (called into the chair) or a dentist approving their booking takes them off the red list
  if ((status === 'in_chair' && a.status !== 'in_chair') || (a.status === 'requested' && status === 'scheduled')) run(`UPDATE patients SET redlisted_at = NULL, redlist_note = NULL WHERE id = ?`, a.patient_id);
  const label = { requested: 'waiting for approval', scheduled: 'scheduled', waiting: 'marked as arrived', in_chair: 'called in', approval: `sent for insurance approval${appr.mode === 'later' ? ' another day' : ''} (${String(appr.plan || appr.billing || appr.request || '').replace(/\s+/g, ' ').slice(0, 80)})`, payment: 'ready for payment', done: 'visit ended', cancelled: 'cancelled', no_show: 'missed the appointment, now red-listed' };
  if (a.status === 'requested' && status === 'scheduled') label.scheduled = 'approved the booking (off the red list)';
  if (a.status === 'requested' && status === 'cancelled') label.cancelled = 'declined the booking';
  if (sentBack) label.waiting = `sent back to the dentist to correct (${returnNote})`;
  if (a.status === 'approval' && status === 'done') label.done = `visit ended, insurance approval to be done another day${appr.reply ? ` (${appr.reply})` : ''}`;
  if (a.status === 'approval' && status === 'waiting') label.waiting = `insurance approval ${APPROVAL_LABEL[appr.status]}${appr.reply ? ` (${appr.reply})` : ''}, back to the dentist`;
  const summary = status !== a.status ? `${label[status]}: ${patientName(a.patient_id)}` : `changed an appointment for ${patientName(a.patient_id)}`;
  audit(ctx.user, 'appointment.update', 'patient', a.patient_id, summary);
  broadcast(ctx.user, { type: 'appointment', action: 'updated', id, patient_id: a.patient_id, dentist_id: dentist, status, summary });
  return get(`${APPT_SELECT} WHERE a.id = ?`, id);
});

// A booked appointment whose time slot is over (start + length, e.g. 14:00-14:30 -> at 14:30) without the patient arriving is marked "Missed" automatically
// (and the patient red-listed, as when staff mark it). Runs every 20 seconds and whenever appointments are read.
// Only bookings from after this feature was installed count: old, never-closed bookings from before an
// upgrade are left alone so a whole history of stale bookings doesn't red-list patients at once.
const AUTO_SYSTEM = { id: null, full_name: 'DentoSense' };
function autoMarkMissed() {
  let since = getSetting('auto_missed_since');
  if (!since) { since = nowIso(); setSetting('auto_missed_since', since); }
  const now = localDateTime();
  const due = all(`SELECT * FROM appointments WHERE status = 'scheduled' AND start_at < ? AND (start_at >= ? OR created_at >= ?)`,
    now, localDateTime(new Date(since)), since);
  for (const a of due) {
    if (new Date(a.start_at).getTime() + (a.duration_min || 30) * 60000 > Date.now()) continue;   // still within its slot
    run(`UPDATE appointments SET status = 'no_show', updated_at = ? WHERE id = ? AND status = 'scheduled'`, nowIso(), a.id);
    run(`UPDATE patients SET redlisted_at = ?, redlist_note = ? WHERE id = ?`, nowIso(), `Missed the appointment of ${niceDateTime(a.start_at)}`, a.patient_id);
    const summary = `missed the appointment (${a.start_at.slice(11, 16)}, time up), now red-listed: ${patientName(a.patient_id)}`;
    audit(null, 'appointment.update', 'patient', a.patient_id, `Automatically ${summary}`);
    broadcast(AUTO_SYSTEM, { type: 'appointment', action: 'updated', id: a.id, patient_id: a.patient_id, dentist_id: a.dentist_id, status: 'no_show', summary });
  }
}

// Bookings waiting for a dentist's approval (red-listed patients), any date; a dentist sees their own and those for any dentist
route('GET', '/api/appointment-requests', 'appointments.read', (ctx) => {
  const rows = all(`${APPT_SELECT} WHERE a.status = 'requested' ORDER BY a.start_at, a.id`);
  return ctx.user.role === 'dentist' ? rows.filter((a) => !a.dentist_id || a.dentist_id === ctx.user.id) : rows;
});

// Take a patient off the red list by hand (a dentist or the admin)
route('POST', '/api/patients/:id/redlist/clear', 'redlist.manage', (ctx) => {
  const id = intId(ctx.params.id);
  getPatient(id);
  run(`UPDATE patients SET redlisted_at = NULL, redlist_note = NULL WHERE id = ?`, id);
  audit(ctx.user, 'patient.update', 'patient', id, `${patientName(id)}: removed from the red list`);
  broadcast(ctx.user, { type: 'patient', action: 'updated', id, patient_id: id, summary: `took ${patientName(id)} off the red list` });
  return getPatient(id);
});

route('DELETE', '/api/appointments/:id', 'appointments.write', (ctx) => {
  const id = intId(ctx.params.id);
  const a = get(`SELECT * FROM appointments WHERE id = ?`, id);
  if (!a) throw new HttpError(404, 'Appointment not found.');
  run(`DELETE FROM appointments WHERE id = ?`, id);
  audit(ctx.user, 'appointment.delete', 'patient', a.patient_id, `${a.start_at} for ${patientName(a.patient_id)}`);
  broadcast(ctx.user, { type: 'appointment', action: 'deleted', id, patient_id: a.patient_id, summary: `removed an appointment for ${patientName(a.patient_id)}` });
});

// ---------------------------------------------------------------------------
// API: dashboard, audit log, server info
// ---------------------------------------------------------------------------
route('GET', '/api/stats', 'auth', () => {
  const today = localDate();
  const monthStart = `${today.slice(0, 7)}-01`;
  return {
    patients: get(`SELECT COUNT(*) AS n FROM patients`).n,
    newThisMonth: get(`SELECT COUNT(*) AS n FROM patients WHERE created_at >= ?`, new Date(`${monthStart}T00:00`).toISOString()).n,
    todayAppointments: get(`SELECT COUNT(*) AS n FROM appointments WHERE start_at BETWEEN ? AND ? AND status NOT IN ('cancelled','no_show')`,
      `${today}T00:00`, `${today}T23:59`).n,
    waiting: get(`SELECT COUNT(*) AS n FROM appointments WHERE start_at BETWEEN ? AND ? AND status = 'waiting'`,
      `${today}T00:00`, `${today}T23:59`).n,
    images: get(`SELECT COUNT(*) AS n FROM images`).n,
    onlineNow: new Set([...liveClients].map((c) => c.userId)).size,
  };
});

route('GET', '/api/audit', 'audit.read', (ctx) => {
  const limit = Math.min(Math.max(Number(ctx.query.limit) || 200, 1), 1000);
  const q = String(ctx.query.q || '').trim().slice(0, 100);
  return all(`SELECT * FROM audit_log WHERE ?1 = '' OR user_name LIKE ?2 ESCAPE '\\' OR action LIKE ?2 ESCAPE '\\' OR details LIKE ?2 ESCAPE '\\'
              ORDER BY id DESC LIMIT ?3`, q, likeTerm(q), limit);
});

function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) out.push({ name, address: a.address });
    }
  }
  return out;
}
route('GET', '/api/server-info', 'auth', () => ({
  hostname: os.hostname(), port: CONFIG.port, addresses: lanAddresses(), version: VERSION,
  dataDir: DATA_DIR, backupDir: BACKUP_DIR,
}));

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------
const sqlQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
const stamp = () => { const d = new Date(); return `${localDate(d)}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; };

function dailyBackup() {
  try {
    const dir = path.join(BACKUP_DIR, 'daily');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `dentosense-${localDate()}.db`);
    if (!fs.existsSync(target)) {
      db.exec(`VACUUM INTO ${sqlQuote(target)}`);
      console.log(`  Daily backup saved: ${target}`);
    }
    const files = fs.readdirSync(dir).filter((f) => /^dentosense-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - CONFIG.dailyBackupsToKeep))) fs.rmSync(path.join(dir, f), { force: true });
  } catch (e) { console.error('Daily backup failed:', e.message); }
}

route('GET', '/api/backups', 'backup.manage', async () => {
  const list = [];
  for (const sub of ['full', 'daily']) {
    const dir = path.join(BACKUP_DIR, sub);
    let names = [];
    try { names = await fsp.readdir(dir); } catch { continue; }
    for (const n of names) {
      const s = await fsp.stat(path.join(dir, n)).catch(() => null);
      if (s) list.push({ kind: sub, name: n, created: s.mtime.toISOString(), size: s.isFile() ? s.size : null });
    }
  }
  return { backupDir: BACKUP_DIR, backups: list.sort((a, b) => b.created.localeCompare(a.created)) };
});

route('POST', '/api/backups', 'backup.manage', async (ctx) => {
  const dir = path.join(BACKUP_DIR, 'full', `full-${stamp()}`);
  await fsp.mkdir(dir, { recursive: true });
  db.exec(`VACUUM INTO ${sqlQuote(path.join(dir, 'dentosense.db'))}`);
  await fsp.cp(UPLOAD_DIR, path.join(dir, 'uploads'), { recursive: true });
  audit(ctx.user, 'backup.create', null, null, dir);
  return { path: dir };
});

route('GET', '/api/backups/download', 'backup.manage', async (ctx) => {
  const tmp = path.join(os.tmpdir(), `dentosense-${crypto.randomBytes(6).toString('hex')}.db`);
  db.exec(`VACUUM INTO ${sqlQuote(tmp)}`);
  const stat = await fsp.stat(tmp);
  audit(ctx.user, 'backup.download', null, null, 'Downloaded a copy of the database');
  ctx.res.writeHead(200, {
    'Content-Type': 'application/octet-stream', 'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="dentosense-${stamp()}.db"`,
  });
  const stream = fs.createReadStream(tmp);
  stream.pipe(ctx.res);
  stream.on('close', () => fs.rm(tmp, { force: true }, () => { }));
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    if (res.headersSent) { res.destroy(); return; }
    sendJson(res, status, { error: status === 500 ? 'Something went wrong on the server.' : err.message, ...(err.extra || {}) });
  });
});
server.requestTimeout = 10 * 60 * 1000;   // allow big uploads on slow Wi-Fi

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => { });
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`\n  DentoSense already seems to be running on port ${CONFIG.port}. Opening it in the browser.\n`);
    if (CONFIG.openBrowser) openBrowser(`http://localhost:${CONFIG.port}`);
    setTimeout(() => process.exit(0), 1500);
  } else { console.error(err); process.exit(1); }
});

server.listen(CONFIG.port, '0.0.0.0', () => {
  const line = '='.repeat(64);
  console.log(`\n${line}\n  DentoSense ${VERSION} is running. KEEP THIS WINDOW OPEN.\n${line}`);
  console.log(`\n  On this computer:      http://localhost:${CONFIG.port}`);
  const addrs = lanAddresses();
  if (addrs.length) {
    console.log(`  On other computers, tablets and phones on the clinic network, open:`);
    for (const a of addrs) console.log(`                         http://${a.address}:${CONFIG.port}    (${a.name})`);
    console.log(`                         http://${os.hostname()}:${CONFIG.port}   (may also work)`);
  } else {
    console.log('  (No network connection found. Other computers cannot connect until this one joins the clinic network.)');
  }
  console.log(`\n  Data folder:   ${DATA_DIR}\n  Backups:       ${BACKUP_DIR}\n${line}\n`);
  dailyBackup();
  setInterval(dailyBackup, 3600 * 1000).unref();   // checks hourly, writes one copy per day
  autoMarkMissed();
  setInterval(() => { try { autoMarkMissed(); } catch (e) { console.error('Missed-appointment check failed:', e.message); } }, 20000).unref();
  if (CONFIG.openBrowser) openBrowser(`http://localhost:${CONFIG.port}`);
});

function shutdown() {
  console.log('\nShutting down DentoSense...');
  for (const c of liveClients) { try { c.res.end(); } catch { } }
  server.close();
  try { db.close(); } catch { }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
