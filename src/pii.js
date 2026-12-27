// PII masking. Applied to everything that is logged and everything sent to an LLM.
// Pincodes are kept: they are needed to fix an address and do not identify a person.

const RULES = [
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[EMAIL]'],
  [/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g, '[CARD]'],
  [/(?<!\d)(?:\+?91[ -]?|0)?[6-9]\d{4}[ -]?\d{5}(?!\d)/g, '[PHONE]'],
  [/(?<!\d)\d{4}[ -]\d{4}[ -]\d{4}(?!\d)/g, '[AADHAAR]'],
  [/(?<!\d)\d{12}(?!\d)/g, '[AADHAAR]'],
  [/\b[A-Z]{5}\d{4}[A-Z]\b/gi, '[PAN]'],
  [/\b[\w.-]{2,}@[a-z]{2,}\b/gi, '[UPI]'],
  [/\b(otp|upi pin|atm pin|cvv|password)\b(\s*(?:is|hai|:|=)?\s*)\d{3,8}\b/gi, '$1$2[SECRET]'],
];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Masks patterns, plus any known values of this customer (name, address line, phone). */
export function maskPii(text, known = {}) {
  let out = String(text ?? '');
  for (const [label, value] of Object.entries(known)) {
    if (!value || String(value).length < 3) continue;
    out = out.replace(new RegExp(escape(String(value)), 'gi'), `[${label.toUpperCase()}]`);
    if (label !== 'name') continue;
    for (const part of String(value).split(/\s+/).filter((p) => p.length >= 3)) {
      out = out.replace(new RegExp(`(?<![\\p{L}])${escape(part)}(?![\\p{L}])`, 'giu'), '[NAME]');
    }
  }
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out;
}

const SENSITIVE_KEYS = /^(name|customer_name|phone|mobile|email|address|line1|line2|landmark|tms_api_key|api_key|authorization)$/i;

/** Deep-masks an object for logging. */
export function maskObject(value, key = '') {
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (SENSITIVE_KEYS.test(key) && typeof value === 'string') return '[MASKED]';
  if (typeof value === 'string') return maskPii(value);
  if (Array.isArray(value)) return value.map((v) => maskObject(v));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskObject(v, k)]));
}

export function log(event, fields = {}) {
  if (process.env.LOG_LEVEL === 'silent') return;
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...maskObject(fields) }));
}
