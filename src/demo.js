// Demo only (DEMO_CUSTOMERS=n): plays sample customers from the pilot pack against live
// conversations, through the same code path as a real customer, so the console has data to show.
// These conversations are labelled "simulated" everywhere.
import { readFileSync } from 'node:fs';
import * as store from './db.js';
import { config } from './config.js';
import { startConversation, handleMessage } from './agent.js';

const samples = () => readFileSync(new URL('../data/sample_conversations.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);

export async function playDemoCustomers(apiKey) {
  const tenant = store.hash(apiKey);
  if (store.getSetting('demo_done')) return;
  const used = new Set();
  let played = 0;
  for (const ndr of store.uncontactedNdrs(tenant, 1000)) {
    if (played >= config.demoCustomers) break;
    const sample = samples().find((s) => !used.has(s.conversation_id) && s.customer_turns.length && s.reason_code === ndr.reason_code && s.city === ndr.address?.city);
    if (!sample) continue;
    used.add(sample.conversation_id);
    played++;
    const { conv } = await startConversation({ tmsApiKey: apiKey, ndr, origin: 'simulated' });
    for (const turn of sample.customer_turns) await handleMessage(conv.id, turn);
  }
  store.setSetting('demo_done', new Date().toISOString());
}
