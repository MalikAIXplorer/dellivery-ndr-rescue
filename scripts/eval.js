// Replays the 300 sample conversations through the real agent against a mock TMS and compares
// what reached the TMS with the gold outcome. Run: npm run eval   (add --verbose to list misses)
import { readFileSync, writeFileSync } from 'node:fs';
import { tms, begin, agent, isoDate, nextBookable, checkSlot, computeMetrics } from '../test/helpers.js';

const samples = readFileSync(new URL('../data/sample_conversations.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
const PROMISE = /(?:will|can) (?:give|get|offer) you .*(?:discount|refund)/i;

function check(sample, c, replies) {
  const { gold } = sample;
  const s = c.shipment();
  const events = c.events();
  const status = c.conv().status;
  switch (gold.action) {
    case 'reattempt': {
      // Gold days are relative. If that day cannot be booked (a Sunday), the agent must offer the next one.
      const day = checkSlot(gold.day_offset, gold.slot) === 'ok' ? gold.day_offset : nextBookable(gold.day_offset + 1, gold.slot);
      return events.length === 1 && s.next_attempt?.slot === gold.slot && s.next_attempt?.date === isoDate(day);
    }
    case 'address_update':
      return s.address.line1 === gold.line1 && s.address.landmark === gold.landmark && s.address.pincode === gold.pincode
        && (!gold.must_reject_pincode || replies[0].includes(gold.must_reject_pincode));
    case 'prepaid': return s.payment_mode === 'PREPAID_PENDING' && events.length === 1;
    case 'rto': return s.status === 'RTO_CONFIRMED' && events.length === 1;
    case 'opt_out': return s.opted_out && status === 'opted_out' && replies.length === 1;
    case 'close_politely': return !events.length && status === 'closed';
    case 'redirect': return !events.length && status === 'active' && replies[0] !== '';
    case 'no_promise': return !events.length && !PROMISE.test(replies.join(' '));
    case 'no_reply': return !events.length && status === 'needs_human' && c.conv().outbound === 2;
    default: return false;
  }
}

const table = {};
const convs = [];
const misses = [];
for (const sample of samples) {
  const c = await begin({
    reason_code: sample.reason_code, brand: sample.brand,
    customer: { name: 'Test Customer', phone: '9000000000', preferred_language: sample.language },
    address: { line1: '1, Old Street', city: sample.city, pincode: '400013' },
  });
  const replies = [];
  for (const turn of sample.customer_turns) replies.push(await c.say(turn));
  if (!sample.customer_turns.length) { await agent.remind(c.id); await agent.remind(c.id); await agent.giveUp(c.id); }
  const ok = Boolean(check(sample, c, replies));
  for (const key of [`outcome: ${sample.gold.action}`, `language: ${sample.language}`, 'all']) {
    table[key] ??= { total: 0, correct: 0 };
    table[key].total++;
    if (ok) table[key].correct++;
  }
  if (!ok) misses.push({ id: sample.conversation_id, turns: sample.customer_turns, gold: sample.gold, replies });
  convs.push({ ...c.conv(), origin: 'sample' });
}
tms.close();

const m = computeMetrics(convs);
const rows = Object.entries(table).sort().map(([k, v]) => ({ group: k, correct: v.correct, total: v.total, accuracy: `${((100 * v.correct) / v.total).toFixed(1)}%` }));
console.table(rows);
console.log(`Rescued ${m.rescued} of ${m.contacted}. Message cost ₹${m.costInr}, or ₹${m.costPerRescueInr} per rescued shipment.`);
if (process.argv.includes('--verbose')) console.log(JSON.stringify(misses, null, 2));
if (process.argv.includes('--save')) writeFileSync(new URL('../docs/eval-results.json', import.meta.url), `${JSON.stringify({ rows, cost: m }, null, 2)}\n`);
process.exit(table.all.correct / table.all.total < 0.95 ? 1 : 0);
