import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { tms, server, KEY } from './helpers.js';

let base;
before(async () => { await new Promise((r) => server.listen(0, r)); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { server.closeAllConnections(); server.close(); tms.close(); });
const call = async (method, path, body) => {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
};

test('evaluation hooks follow the contract', async () => {
  const { awb } = tms.addNdr({ reason_code: 'CUSTOMER_REFUSED' });
  const { status, data } = await call('POST', '/api/eval/conversations', { awb, tms_api_key: KEY });
  assert.equal(status, 200);
  assert.ok(data.conversation_id && data.messages[0].text);
  const url = `/api/eval/conversations/${data.conversation_id}/messages`;
  await call('POST', url, { text: 'I do not want it, return it' });
  const done = await call('POST', url, { text: 'yes' });
  assert.match(done.data.messages[0].text, /cancelled/);
  assert.equal(tms.shipment(awb).status, 'RTO_CONFIRMED');
});

test('bad requests get clear errors', async () => {
  assert.equal((await call('POST', '/api/eval/conversations', {})).status, 400);
  assert.equal((await call('POST', '/api/eval/conversations', { awb: 'NOPE', tms_api_key: KEY })).status, 404);
  assert.equal((await call('POST', '/api/eval/conversations/none/messages', { text: 'hi' })).status, 404);
});

test('human takeover silences the agent until it is handed back', async () => {
  const { awb } = tms.addNdr();
  const { data } = await call('POST', '/api/eval/conversations', { awb, tms_api_key: KEY });
  const id = data.conversation_id;
  assert.equal((await call('POST', `/api/ops/conversations/${id}/messages`, { text: 'Hi' })).status, 409);
  await call('POST', `/api/ops/conversations/${id}/takeover`);
  assert.deepEqual((await call('POST', `/api/chat/${id}`, { text: 'deliver tomorrow' })).data.messages, []);
  assert.equal((await call('POST', `/api/ops/conversations/${id}/messages`, { text: 'Hi, this is Fatima' })).status, 200);
  await call('POST', `/api/ops/conversations/${id}/release`);
  assert.equal((await call('POST', `/api/chat/${id}`, { text: 'evening please' })).data.messages.length, 1);
  const detail = (await call('GET', `/api/ops/conversations/${id}`)).data;
  assert.match(detail.phone, /^\*{6}\d{4}$/);
  assert.ok(detail.timeline.some((e) => e.type === 'HUMAN_TOOK_OVER'));
});

test('an opted-out customer cannot be messaged by ops either', async () => {
  const { awb } = tms.addNdr();
  const { data } = await call('POST', '/api/eval/conversations', { awb, tms_api_key: KEY });
  await call('POST', `/api/chat/${data.conversation_id}`, { text: 'STOP' });
  assert.equal((await call('POST', `/api/ops/conversations/${data.conversation_id}/takeover`)).status, 409);
});
