// The LLM fallback against a fake provider: what is sent, and what happens when it misbehaves.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

let answer = {};
let status = 200;
const sent = [];
const llm = createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  sent.push(JSON.parse(raw).messages[1].content);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
});
await new Promise((r) => llm.listen(0, r));
process.env.LLM_BASE_URL = `http://127.0.0.1:${llm.address().port}`;
process.env.LLM_API_KEY = 'test';
const { tms, begin } = await import('./helpers.js');
after(() => { llm.closeAllConnections(); llm.close(); tms.close(); });

test('an unclear message is masked, classified and still confirmed before any write', async () => {
  answer = { intent: 'rto', day_offset: null, slot: null };
  const c = await begin();
  const reply = await c.say('Ravi Kumar here, get this thing away from me, 98765 43210');
  assert.match(reply, /cannot be undone/);
  assert.doesNotMatch(sent.at(-1), /Ravi|Kumar|98765|43210/);
  assert.deepEqual(c.events(), []);
});

test('addresses are never sent to the LLM', async () => {
  const before = sent.length;
  const c = await begin({ reason_code: 'ADDRESS_ISSUE' });
  await c.say('Flat 12, Sunrise Apartments, MG Road, near City Mall, 400021');
  assert.equal(sent.length, before);
});

test('an LLM outage or nonsense answer falls back to the rules', async () => {
  const c = await begin();
  status = 500;
  assert.match(await c.say('blah blah zzz'), /only help with this delivery/);
  status = 200;
  answer = { intent: 'give_refund' };
  assert.match(await c.say('zzz qqq'), /only help with this delivery/);
});
