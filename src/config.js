// All settings come from environment variables; every one has a working default.
import { readFileSync } from 'node:fs';

const env = process.env;
const num = (name, fallback) => (env[name] === undefined || env[name] === '' ? fallback : Number(env[name]));
const flag = (name, fallback = false) => (env[name] === undefined ? fallback : /^(1|true|yes|on)$/i.test(env[name]));

const llmKey = /^(none|no|-)?$/i.test(env.LLM_API_KEY ?? '') ? '' : env.LLM_API_KEY.trim();
// Groq keys start with gsk_. Anything else is treated as Gemini unless LLM_BASE_URL says otherwise.
const provider = llmKey.startsWith('gsk_')
  ? { baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-20b' }
  : { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash' };

export const config = {
  port: num('PORT', 3000),
  publicUrl: (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/$/, ''),
  dbPath: env.DB_PATH || './ndr.db',

  tmsBaseUrl: env.TMS_BASE_URL || 'https://d2fx6o52qv8n2b.cloudfront.net',
  tmsApiKey: env.TMS_API_KEY || '',        // empty: a sandbox tenant is created on first start
  tmsRateLimit: num('TMS_RATE_LIMIT', 28), // the TMS allows 30/min per key

  evalHooks: flag('EVAL_HOOKS'),
  liveSync: flag('LIVE_SYNC', true),       // poll the TMS for new NDRs
  pollSeconds: num('POLL_SECONDS', 300),
  outreachLimit: num('OUTREACH_LIMIT', 60),// conversations opened automatically per poll
  outreachTotal: num('OUTREACH_TOTAL', num('DEMO_CUSTOMERS', 0) ? 30 : Infinity), // cap for demos, where nobody real is there to answer
  reminderMinutes: num('REMINDER_MINUTES', 30),
  handoffMinutes: num('HANDOFF_MINUTES', 60), // after the reminder
  demoCustomers: num('DEMO_CUSTOMERS', 0), // simulated customers that reply, to fill the console

  opsPassword: env.OPS_PASSWORD || '',     // empty: console is open (demo only)

  llm: {
    baseUrl: (env.LLM_BASE_URL || provider.baseUrl).replace(/\/$/, ''),
    apiKey: llmKey,
    model: env.LLM_MODEL || provider.model,
    timeoutMs: num('LLM_TIMEOUT_MS', 6000),
  },
  cost: {                                  // assumptions, in rupees; see docs/evaluation.md
    outboundTemplate: num('COST_TEMPLATE_INR', 0.145),
    llmCall: num('COST_LLM_CALL_INR', 0.05),
    humanTakeover: num('COST_HUMAN_INR', 15),
  },
};

const brands = JSON.parse(readFileSync(new URL('../config/brands.json', import.meta.url), 'utf8'));
/** Per-brand settings merged over the defaults: tone, allowed actions, languages. */
export const brandConfig = (brand) => ({ ...brands.default, ...(brands[brand] ?? {}) });
