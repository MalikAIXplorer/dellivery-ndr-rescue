// SQLite storage (built into Node). Conversations are stored as JSON documents with the few
// columns the console filters on; writes, messages and timeline events get their own tables.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { config } from './config.js';

const db = new DatabaseSync(config.dbPath);
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS ndrs (
  tenant TEXT, awb TEXT, ndr_id TEXT, brand TEXT, reason TEXT, attempted_at TEXT, status TEXT, data TEXT,
  PRIMARY KEY (tenant, awb));
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, tenant TEXT, awb TEXT, origin TEXT, status TEXT, updated_at TEXT, data TEXT);
CREATE INDEX IF NOT EXISTS conv_awb ON conversations (tenant, awb);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, conversation_id TEXT, sender TEXT, text TEXT, at TEXT);
CREATE INDEX IF NOT EXISTS msg_conv ON messages (conversation_id);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, tenant TEXT, awb TEXT, conversation_id TEXT, type TEXT, detail TEXT, at TEXT);
CREATE INDEX IF NOT EXISTS ev_awb ON events (tenant, awb);
CREATE TABLE IF NOT EXISTS writes (
  idem_key TEXT PRIMARY KEY, tenant TEXT, awb TEXT, conversation_id TEXT, action TEXT, body TEXT,
  state TEXT, tries INTEGER DEFAULT 0, result TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS opt_outs (tenant TEXT, phone_hash TEXT, at TEXT, PRIMARY KEY (tenant, phone_hash));
`);

const statements = new Map();
const q = (sql) => {
  if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
  return statements.get(sql);
};
const now = () => new Date().toISOString();
const parse = (row) => (row ? JSON.parse(row.data) : null);
export const hash = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 24);

export const getSetting = (key) => q('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
export const setSetting = (key, value) => q('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(key, value);

// NDRs
export function saveNdr(tenant, ndr) {
  const isNew = !getNdr(tenant, ndr.awb);
  q('INSERT OR REPLACE INTO ndrs VALUES (?,?,?,?,?,?,?,?)').run(
    tenant, ndr.awb, ndr.ndr_id ?? '', ndr.brand ?? '', ndr.reason_code ?? '', ndr.attempted_at ?? '', ndr.status ?? 'open', JSON.stringify(ndr));
  return isNew;
}
export const getNdr = (tenant, awb) => parse(q('SELECT data FROM ndrs WHERE tenant = ? AND awb = ?').get(tenant, awb));
export const countNdrs = (tenant) => q('SELECT count(*) n FROM ndrs WHERE tenant = ?').get(tenant).n;
export const uncontactedNdrs = (tenant, limit) => q(`SELECT data FROM ndrs n WHERE tenant = ? AND status = 'open'
  AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.tenant = n.tenant AND c.awb = n.awb)
  ORDER BY attempted_at DESC LIMIT ?`).all(tenant, limit).map(parse);

// Conversations
export function createConversation(fields) {
  const conv = { id: randomUUID(), createdAt: now(), ...fields };
  q('INSERT INTO conversations VALUES (?,?,?,?,?,?,?)').run(conv.id, conv.tenant, conv.awb, conv.origin, conv.status, now(), JSON.stringify(conv));
  return conv;
}
export function saveConversation(conv) {
  q('UPDATE conversations SET status = ?, updated_at = ?, data = ? WHERE id = ?').run(conv.status, now(), JSON.stringify(conv), conv.id);
}
export const getConversation = (id) => parse(q('SELECT data FROM conversations WHERE id = ?').get(id));
export const latestConversation = (tenant, awb) => parse(q('SELECT data FROM conversations WHERE tenant = ? AND awb = ? ORDER BY rowid DESC LIMIT 1').get(tenant, awb));
export const allConversations = () => q('SELECT data, updated_at FROM conversations ORDER BY updated_at DESC').all()
  .map((r) => ({ ...JSON.parse(r.data), updatedAt: r.updated_at }));
export const conversationsWithStatus = (status) => q('SELECT data FROM conversations WHERE status = ?').all(status).map(parse);

export const countConversations = (tenant, origin) => q('SELECT count(*) n FROM conversations WHERE tenant = ? AND origin = ?').get(tenant, origin).n;

// Messages and timeline
export function addMessage(conversationId, sender, text) {
  const at = now();
  const id = Number(q('INSERT INTO messages (conversation_id, sender, text, at) VALUES (?,?,?,?)').run(conversationId, sender, text, at).lastInsertRowid);
  return { id, sender, text, at };
}
export const getMessages = (conversationId, afterId = 0) => q('SELECT id, sender, text, at FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id').all(conversationId, afterId);
export const lastMessages = () => new Map(q('SELECT conversation_id c, text FROM messages WHERE id IN (SELECT max(id) FROM messages GROUP BY conversation_id)').all().map((r) => [r.c, r.text]));

export function addEvent(conv, type, detail = '') {
  q('INSERT INTO events (tenant, awb, conversation_id, type, detail, at) VALUES (?,?,?,?,?,?)').run(conv.tenant, conv.awb, conv.id ?? '', type, detail, now());
}
export const getEvents = (tenant, awb) => q('SELECT type, detail, at FROM events WHERE tenant = ? AND awb = ? ORDER BY id').all(tenant, awb);

// TMS writes (the outbox)
export const getWrite = (key) => q('SELECT * FROM writes WHERE idem_key = ?').get(key) ?? null;
export function savePendingWrite(w) {
  q(`INSERT INTO writes (idem_key, tenant, awb, conversation_id, action, body, state, at) VALUES (?,?,?,?,?,?,'pending',?)
    ON CONFLICT (idem_key) DO UPDATE SET state = 'pending'`)
    .run(w.idemKey, w.tenant, w.awb, w.conversationId, w.action, JSON.stringify(w.body), now());
}
export const finishWrite = (key, state, result) => q('UPDATE writes SET state = ?, result = ?, tries = tries + 1 WHERE idem_key = ?').run(state, JSON.stringify(result ?? null), key);
export const countDoneWrites = (tenant, awb, action) => q(`SELECT count(*) n FROM writes WHERE tenant = ? AND awb = ? AND action = ? AND state = 'done'`).get(tenant, awb, action).n;
export const lastDoneWrite = (tenant, awb, action) => q(`SELECT * FROM writes WHERE tenant = ? AND awb = ? AND action = ? AND state = 'done' ORDER BY rowid DESC LIMIT 1`).get(tenant, awb, action) ?? null;
/** A newer decision replaces older ones that never got through, so a late retry cannot undo it. */
export function supersedePending(tenant, awb, action, exceptKey) {
  const replaced = { reattempt: ['reattempt', 'rto'], rto: ['reattempt', 'rto', 'address'], address: ['address'] }[action] ?? [];
  for (const old of replaced) {
    q(`UPDATE writes SET state = 'superseded' WHERE tenant = ? AND awb = ? AND state = 'pending' AND action = ? AND idem_key != ?`).run(tenant, awb, old, exceptKey);
  }
}
export const pendingWrites = () => q(`SELECT * FROM writes WHERE state = 'pending' ORDER BY rowid`).all();

// Opt-outs are stored against a hash, so the list itself holds no phone numbers.
export const addOptOut = (tenant, phone) => q('INSERT OR IGNORE INTO opt_outs VALUES (?,?,?)').run(tenant, hash(phone), now());
export const isOptedOut = (tenant, phone) => Boolean(q('SELECT 1 FROM opt_outs WHERE tenant = ? AND phone_hash = ?').get(tenant, hash(phone)));
