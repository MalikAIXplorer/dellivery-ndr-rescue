// Background work: finding new NDRs, opening conversations, reminders, and retrying the outbox.
import * as store from './db.js';
import { config } from './config.js';
import { startConversation, remind, giveUp, settle, send, inOrder } from './agent.js';
import { retryWrite, tmsFor } from './outcomes.js';
import { TmsClient } from './tms.js';
import { say } from './messages.js';
import { log } from './pii.js';
import { playDemoCustomers } from './demo.js';

/** The console works on one tenant. Without TMS_API_KEY we create a sandbox tenant and keep its key. */
export async function liveApiKey() {
  const saved = config.tmsApiKey || store.getSetting('tms_api_key');
  if (saved) return saved;
  const created = await new TmsClient({ baseUrl: config.tmsBaseUrl, apiKey: 'signup' }).request('POST', '/v1/sandbox/tenants', { body: { name: 'ndr-rescue-console' } });
  store.setSetting('tms_api_key', created.api_key);
  return created.api_key;
}

/** Polls the whole feed. The webhook is faster but drops events, so polling is the source of truth. */
export async function syncNdrs(apiKey) {
  const tenant = store.hash(apiKey);
  let added = 0;
  for await (const ndr of tmsFor(apiKey, 'background').listNdr({ status: 'open' })) if (store.saveNdr(tenant, ndr)) added++;
  store.setSetting('last_sync', new Date().toISOString());
  log('ndr_sync', { added, total: store.countNdrs(tenant) });
}

export async function openConversations(apiKey) {
  const tenant = store.hash(apiKey);
  const left = config.outreachTotal - store.countConversations(tenant, 'live');
  for (const ndr of store.uncontactedNdrs(tenant, Math.max(0, Math.min(config.outreachLimit, left)))) {
    await startConversation({ tmsApiKey: apiKey, ndr, origin: 'live' });
  }
}

/** A webhook event only tells us which shipment to look at; the details are read from the TMS. */
export async function onWebhook(payload) {
  const awb = payload?.awb ?? payload?.data?.awb ?? payload?.ndr?.awb;
  if (!awb) return;
  const apiKey = await liveApiKey();
  const tenant = store.hash(apiKey);
  if (store.latestConversation(tenant, awb)) return; // events can arrive twice
  const ndr = await tmsFor(apiKey).getNdr(String(awb));
  if (ndr && !store.latestConversation(tenant, awb)) await startConversation({ tmsApiKey: apiKey, ndr, origin: 'live' });
}

export async function followUps(nowMs = Date.now()) {
  const older = (iso, minutes) => iso && nowMs - Date.parse(iso) > minutes * 60_000;
  for (const status of ['waiting', 'active']) {
    for (const conv of store.conversationsWithStatus(status)) {
      const last = store.getMessages(conv.id).at(-1);
      if (!conv.remindedAt && last?.sender === 'agent' && older(last.at, config.reminderMinutes)) await remind(conv.id);
      else if (conv.remindedAt && older(conv.remindedAt, config.handoffMinutes) && last?.sender !== 'customer') await giveUp(conv.id);
    }
  }
}

export async function drainOutbox() {
  for (const write of store.pendingWrites()) {
    await inOrder(write.conversation_id, async () => {
      if (store.getWrite(write.idem_key).state !== 'pending') return;
      const conv = store.getConversation(write.conversation_id);
      const { state, result } = await retryWrite(write, conv);
      if (state === 'pending') return;
      if (state === 'done') {
        const text = settle(conv, write.action, JSON.parse(write.body), result);
        if (conv.status !== 'opted_out') send(conv, text);
      } else if (conv.status !== 'opted_out') {
        Object.assign(conv, { status: 'needs_human', needsHumanReason: `TMS refused ${write.action}` });
        send(conv, say(conv.lang, 'handoff'));
      }
      store.saveConversation(conv);
    });
  }
}

/** Runs `task` repeatedly, never overlapping itself. */
function every(seconds, name, task) {
  const loop = async () => {
    let wait = seconds;
    try { await task(); } catch (err) { log('job_failed', { job: name, message: err.message }); wait = Math.min(seconds, 20); }
    setTimeout(loop, wait * 1000).unref();
  };
  loop();
}

export function startJobs() {
  every(20, 'follow_ups', () => followUps());
  every(30, 'outbox', drainOutbox);
  // Free hosts put an idle app to sleep. A request to our own public URL keeps it awake.
  if (config.publicUrl) every(600, 'keep_awake', () => fetch(`${config.publicUrl}/healthz`));
  if (!config.liveSync) return;
  let first = true;
  every(config.pollSeconds, 'sync', async () => {
    const apiKey = await liveApiKey();
    if (first) {
      // Open the first page right away so the console is useful before the full sync ends.
      const page = await tmsFor(apiKey).listNdrPage({ page: 1 });
      for (const ndr of page.data ?? []) store.saveNdr(store.hash(apiKey), ndr);
      if (config.demoCustomers) await playDemoCustomers(apiKey).catch((err) => log('demo_failed', { message: err.message }));
      await openConversations(apiKey);
      if (config.publicUrl) await tmsFor(apiKey).createWebhook(`${config.publicUrl}/api/webhooks/tms`).catch((err) => log('webhook_not_registered', { message: err.message }));
      first = false;
    }
    await syncNdrs(apiKey);
    await openConversations(apiKey);
  });
}
