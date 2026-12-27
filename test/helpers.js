// Points the app at the mock TMS and a throwaway database. Import this before any src module.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockTms } from './mock-tms.js';

export const tms = await startMockTms();
process.env.TMS_BASE_URL = tms.url;
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'ndr-')), 'test.db');
process.env.LOG_LEVEL = 'silent';
process.env.TMS_RATE_LIMIT = '100000';
process.env.EVAL_HOOKS = '1';
process.env.LIVE_SYNC = '0';

// Loaded only now, because the modules read the environment when they are first imported.
export const agent = await import('../src/agent.js');
export const store = await import('../src/db.js');
export const jobs = await import('../src/jobs.js');
export const { server } = await import('../src/server.js');
export const KEY = 'test-key';

export async function begin(fields = {}, options = {}) {
  const ndr = tms.addNdr(fields);
  const { conv, messages } = await agent.startConversation({ tmsApiKey: KEY, ndr, origin: 'eval', ...options });
  const say = async (text) => (await agent.handleMessage(conv.id, text)).map((m) => m.text).join('\n');
  return { id: conv.id, awb: ndr.awb, ndr, opening: messages.map((m) => m.text).join('\n'), say, shipment: () => tms.shipment(ndr.awb), conv: () => store.getConversation(conv.id), events: () => tms.shipment(ndr.awb).timeline.map((e) => e.event) };
}
export const { computeMetrics } = await import('../src/metrics.js');
export const { nextBookable, isoDate, checkSlot } = await import('../src/dates.js');
