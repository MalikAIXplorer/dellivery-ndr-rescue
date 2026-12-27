// HTTP layer: customer chat, ops console API, TMS webhook and the evaluation hooks.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import * as store from './db.js';
import { config } from './config.js';
import { startConversation, handleMessage, send, inOrder } from './agent.js';
import { tmsFor } from './outcomes.js';
import { startJobs, liveApiKey, onWebhook } from './jobs.js';
import { computeMetrics } from './metrics.js';
import { llmEnabled, llmStatus } from './llm.js';
import { maskPii, log } from './pii.js';

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const need = (value, status, message) => { if (!value) throw new HttpError(status, message); return value; };
const texts = (messages) => ({ messages: (messages ?? []).map((m) => ({ text: m.text })) });

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new HttpError(413, 'Body too large');
  }
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, 'Body is not valid JSON'); }
}

const FINISHED = ['rto', 'opted_out', 'closed'];
const maskPhone = (p) => (p ? `******${String(p).slice(-4)}` : '');
const summary = (c, lastText) => ({
  id: c.id, awb: c.awb, brand: c.ndr.brand, reason: c.reason, lang: c.lang, status: c.status, outcome: c.outcome ?? null,
  origin: c.origin, customer: c.ndr.customer?.name ?? '', city: c.ndr.address?.city ?? '', booked: c.booked ?? null,
  needsHumanReason: c.status === 'needs_human' ? c.needsHumanReason : null, updatedAt: c.updatedAt, lastText,
});

// The console refreshes often and the TMS allows 30 calls a minute, so shipment details are
// cached briefly, and a slow TMS never holds up the screen.
const shipmentCache = new Map();
async function shipmentForConsole(c) {
  const key = `${c.tenant}:${c.awb}`;
  const cached = shipmentCache.get(key);
  if (cached && Date.now() - cached.at < 20_000) return cached.data;
  const fresh = tmsFor(c.tmsApiKey).getShipment(c.awb).then((data) => { shipmentCache.set(key, { at: Date.now(), data }); return data; }).catch(() => cached?.data ?? null);
  return Promise.race([fresh, new Promise((r) => setTimeout(r, 2500, cached?.data ?? null))]);
}
const conversation = (id) => need(store.getConversation(id), 404, 'Conversation not found');

async function start({ awb, apiKey, origin }) {
  const tms = tmsFor(apiKey);
  let ndr, shipment;
  try {
    [ndr, shipment] = await Promise.all([tms.getNdr(awb), tms.getShipment(awb)]);
  } catch (err) {
    if (err.status === 401 || err.status === 403) throw new HttpError(401, 'The TMS rejected this key');
    if (err.status === 404) throw new HttpError(404, 'No such shipment');
    throw new HttpError(502, 'The TMS did not respond. Try again.');
  }
  need(ndr, 404, 'No NDR for this shipment');
  return startConversation({ tmsApiKey: apiKey, ndr, shipment, origin });
}

const routes = [
  // Evaluation hooks (EVAL_HOOKS=1)
  ['POST', /^\/api\/eval\/conversations$/, async ({ body }) => {
    need(config.evalHooks, 404, 'Not found');
    need(body.awb && body.tms_api_key, 400, 'awb and tms_api_key are required');
    const { conv, messages } = await start({ awb: String(body.awb), apiKey: String(body.tms_api_key), origin: 'eval' });
    return { conversation_id: conv.id, ...texts(messages) };
  }],
  ['POST', /^\/api\/eval\/conversations\/([\w-]+)\/messages$/, async ({ body, params: [id] }) => {
    need(config.evalHooks, 404, 'Not found');
    need(typeof body.text === 'string' && body.text.trim(), 400, 'text is required');
    return texts(need(await handleMessage(id, body.text), 404, 'Conversation not found'));
  }],

  // Customer chat. The unguessable conversation id is the access token, as in a tracking link.
  ['GET', /^\/api\/chat\/([\w-]+)$/, async ({ params: [id], query }) => {
    const c = conversation(id);
    return { brand: c.ndr.brand, awb: c.awb, lang: c.lang, closed: FINISHED.includes(c.status), messages: store.getMessages(id, Number(query.get('after')) || 0) };
  }],
  ['POST', /^\/api\/chat\/([\w-]+)$/, async ({ params: [id], body }) => {
    need(typeof body.text === 'string' && body.text.trim(), 400, 'text is required');
    return texts(need(await handleMessage(id, body.text.slice(0, 1000)), 404, 'Conversation not found'));
  }],

  // Ops console
  ['GET', /^\/api\/ops\/conversations$/, async () => {
    const last = store.lastMessages();
    return { conversations: store.allConversations().map((c) => summary(c, last.get(c.id) ?? '')), lastSync: store.getSetting('last_sync'), llm: llmEnabled() };
  }, 'ops'],
  ['GET', /^\/api\/ops\/metrics$/, async ({ query }) => computeMetrics(store.allConversations(), query.get('origin') ?? 'all'), 'ops'],
  ['GET', /^\/api\/ops\/conversations\/([\w-]+)$/, async ({ params: [id] }) => {
    const c = conversation(id);
    const shipment = await shipmentForConsole(c);
    const timeline = [
      ...store.getEvents(c.tenant, c.awb).map((e) => ({ ...e, source: 'agent' })),
      ...(shipment?.timeline ?? []).map((e) => ({ type: e.event, detail: e.detail, at: e.at, source: 'tms' })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    return {
      ...summary(c, ''), phone: maskPhone(c.ndr.customer?.phone), address: shipment?.address ?? c.ndr.address, amount: c.ndr.cod_amount,
      item: c.ndr.items?.[0]?.name, remark: c.ndr.courier_remark, tmsStatus: shipment?.status ?? 'unavailable',
      paymentMode: shipment?.payment_mode ?? c.ndr.payment_mode, messages: store.getMessages(id), timeline,
    };
  }, 'ops'],
  ['POST', /^\/api\/ops\/conversations\/([\w-]+)\/takeover$/, ({ params: [id] }) => changeOwner(id, 'human', 'HUMAN_TOOK_OVER'), 'ops'],
  ['POST', /^\/api\/ops\/conversations\/([\w-]+)\/release$/, ({ params: [id] }) => changeOwner(id, 'active', 'RETURNED_TO_AGENT'), 'ops'],
  ['POST', /^\/api\/ops\/conversations\/([\w-]+)\/resolve$/, ({ params: [id] }) => changeOwner(id, 'closed', 'CLOSED_BY_OPS'), 'ops'],
  ['POST', /^\/api\/ops\/conversations\/([\w-]+)\/messages$/, async ({ params: [id], body }) => {
    need(typeof body.text === 'string' && body.text.trim(), 400, 'text is required');
    return inOrder(id, async () => {
      const c = conversation(id);
      need(c.status !== 'opted_out', 409, 'This customer opted out and cannot be messaged');
      need(c.status === 'human', 409, 'Take over the conversation first');
      send(c, body.text.slice(0, 1000), 'human');
      store.saveConversation(c);
      return { ok: true };
    });
  }, 'ops'],
  ['POST', /^\/api\/ops\/sandbox-ndr$/, async ({ body }) => {
    // Creates a fresh failed delivery in the sandbox and opens its chat, for demos.
    const apiKey = await liveApiKey();
    const ndr = await tmsFor(apiKey).createSandboxNdr({ reason_code: body.reason_code, language: body.language, customer_name: String(body.customer_name || 'Asha Rao').slice(0, 40) });
    const { conv } = await startConversation({ tmsApiKey: apiKey, ndr, origin: 'demo' });
    return { id: conv.id };
  }, 'ops'],

  ['POST', /^\/api\/webhooks\/tms$/, async ({ body }) => {
    onWebhook(body).catch((err) => log('webhook_failed', { message: err.message })); // answer fast, work after
    return { ok: true };
  }],
  ['GET', /^\/healthz$/, async () => ({ ok: true, eval_hooks: config.evalHooks, llm: llmEnabled() ? { model: config.llm.model, ...llmStatus } : 'off' })],
];

function changeOwner(id, status, event) {
  return inOrder(id, async () => {
    const c = conversation(id);
    need(c.status !== 'opted_out', 409, 'This customer opted out');
    if (status === 'active') Object.assign(c, { awaiting: 'when', draft: {}, misses: 0, status: c.resolvedAt ? 'resolved' : 'active' });
    else c.status = status;
    if (status === 'human') c.humanTouched = true;
    if (status === 'closed') c.outcome ??= 'closed_by_ops';
    store.addEvent(c, event);
    store.saveConversation(c);
    return { ok: true };
  });
}

function opsAllowed(req) {
  if (!config.opsPassword) return true;
  const given = Buffer.from(Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString().split(':').slice(1).join(':'));
  const expected = Buffer.from(config.opsPassword);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const PAGES = { '/': 'console.html', '/console': 'console.html' };
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'SAMEORIGIN' };

export const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (status, data, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY, ...headers });
    res.end(JSON.stringify(data));
  };
  const login = () => json(401, { error: 'Password required' }, { 'WWW-Authenticate': 'Basic realm="Ops console"' });
  try {
    const page = PAGES[url.pathname] ?? (/^\/chat\/[\w-]+$/.test(url.pathname) ? 'chat.html' : null);
    if (req.method === 'GET' && page) {
      if (page === 'console.html' && !opsAllowed(req)) return login();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY });
      return res.end(await readFile(new URL(`../public/${page}`, import.meta.url)));
    }
    for (const [method, pattern, handler, scope] of routes) {
      const match = url.pathname.match(pattern);
      if (!match || method !== req.method) continue;
      if (scope === 'ops' && !opsAllowed(req)) return login();
      const body = method === 'POST' ? await readJson(req) : null;
      return json(200, await handler({ params: match.slice(1), query: url.searchParams, body: body ?? {} }));
    }
    json(404, { error: 'Not found' });
  } catch (err) {
    if (!err.status || err.status >= 500) log('request_failed', { path: url.pathname, message: maskPii(err.message) });
    json(err instanceof HttpError ? err.status : 500, { error: err instanceof HttpError ? err.message : 'Something went wrong' });
  }
});

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  server.listen(config.port, () => {
    log('started', { port: config.port, eval_hooks: config.evalHooks, llm: llmEnabled() });
    startJobs();
  });
}
