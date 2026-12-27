// Metrics shown in the console. "Rescued" means the TMS accepted a write that keeps the sale
// alive: a new slot, a corrected address or a switch to online payment.
import { config } from './config.js';

export const isRescued = (c) => ['reattempt', 'address', 'prepaid'].includes(c.outcome) && Boolean(c.resolvedAt) && c.status !== 'rto';
const median = (list) => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const pct = (part, whole) => (whole ? Math.round((1000 * part) / whole) / 10 : 0);

export function computeMetrics(all, origin = 'all') {
  const list = all.filter((c) => c.origin !== 'eval' && (origin === 'all' || c.origin === origin));
  const contacted = list.filter((c) => c.contactedAt);
  const replied = contacted.filter((c) => c.repliedAt);
  const rescued = contacted.filter(isRescued);
  const resolved = contacted.filter((c) => c.resolvedAt || ['opted_out', 'closed'].includes(c.status));
  const minutes = contacted.filter((c) => c.resolvedAt).map((c) => (Date.parse(c.resolvedAt) - Date.parse(c.contactedAt)) / 60_000);
  const cost = contacted.reduce((sum, c) => sum + (c.outbound ?? 0) * config.cost.outboundTemplate + (c.llmCalls ?? 0) * config.cost.llmCall + (c.humanTouched ? config.cost.humanTakeover : 0), 0);
  const count = (key) => contacted.reduce((acc, c) => { const k = c[key] ?? 'open'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});
  return {
    contacted: contacted.length, replied: replied.length, resolved: resolved.length, rescued: rescued.length,
    returned: contacted.filter((c) => c.status === 'rto').length,
    needsHuman: list.filter((c) => c.status === 'needs_human').length,
    rescuedPct: pct(rescued.length, contacted.length), rescuedOfRepliedPct: pct(rescued.length, replied.length),
    medianMinutesToResolve: median(minutes) === null ? null : Math.round(median(minutes) * 10) / 10,
    costInr: Math.round(cost * 100) / 100, costPerRescueInr: rescued.length ? Math.round((100 * cost) / rescued.length) / 100 : null,
    byOutcome: count('outcome'), byReason: count('reason'), byLanguage: count('lang'),
  };
}
