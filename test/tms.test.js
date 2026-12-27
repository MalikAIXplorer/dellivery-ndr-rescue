import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { tms, begin, jobs, nextBookable, isoDate } from './helpers.js';
import { TmsClient, RateLimiter } from '../src/tms.js';

after(() => tms.close());
const client = (key = 'k1', extra = {}) => new TmsClient({ baseUrl: tms.url, apiKey: key, baseDelayMs: 5, limit: 10_000, ...extra });
const day = isoDate(nextBookable(1, 'evening'));
const dayWord = { 1: 'tomorrow', 2: 'day after tomorrow', 3: 'in 3 days' }[nextBookable(1, 'evening')];

test('retries 500, dropped connections and 429 with Retry-After', async () => {
  const { awb } = tms.addNdr();
  tms.fail('500', 'drop', '429');
  const started = Date.now();
  assert.equal((await client().getShipment(awb)).awb, awb);
  assert.ok(Date.now() - started >= 1000, 'waited for Retry-After');
});

test('does not retry a 4xx', async () => {
  const before = tms.log.length;
  await assert.rejects(client().getShipment('NOPE'), { status: 404 });
  assert.equal(tms.log.length, before + 1);
});

test('walks every page', async () => {
  for (let i = 0; i < 60; i++) tms.addNdr();
  const seen = new Set();
  for await (const n of client().listNdr({ perPage: 25 })) seen.add(n.awb);
  assert.ok(seen.size >= 60);
});

test('rate limiter never exceeds the limit in a window', async () => {
  const limiter = new RateLimiter(5, 200);
  const times = await Promise.all(Array.from({ length: 12 }, () => limiter.acquire().then(() => Date.now())));
  for (let i = 5; i < times.length; i++) assert.ok(times[i] - times[i - 5] >= 195);
});

test('background sync leaves room for live calls', async () => {
  const limiter = new RateLimiter(5, 400, 3);
  await Promise.all([limiter.acquire('background'), limiter.acquire('background')]);
  const started = Date.now();
  const third = limiter.acquire('background').then(() => Date.now() - started);
  await limiter.acquire('live');
  assert.ok(Date.now() - started < 100, 'live call went straight through');
  assert.ok(await third >= 300, 'background call waited');
});

for (const fault of ['lost', 'drop']) {
  test(`a write whose response is lost (${fault}) books exactly once`, async () => {
    const c = await begin();
    await c.say(`deliver ${dayWord} evening`);
    tms.failWrites(fault, fault);
    assert.match(await c.say('yes'), /Done/);
    assert.deepEqual(c.events(), ['REATTEMPT_SCHEDULED']);
    assert.deepEqual(c.shipment().next_attempt, { date: day, slot: 'evening' });
    const keys = tms.log.filter((l) => l.path.includes(`${c.awb}/reattempt`)).map((l) => l.key);
    assert.equal(keys.length, 3);
    assert.equal(new Set(keys).size, 1);
  });
}

test('a long outage: customer is told the truth, the outbox finishes the job once', async () => {
  const c = await begin();
  await c.say(`deliver ${dayWord} evening`);
  tms.fail(...Array(12).fill('500'));
  assert.match(await c.say('yes'), /noted this/);
  assert.deepEqual(c.events(), []);
  tms.clearFaults();
  await jobs.drainOutbox();
  await jobs.drainOutbox();
  assert.deepEqual(c.events(), ['REATTEMPT_SCHEDULED']);
  assert.equal(c.conv().status, 'resolved');
});

test('confirming the same slot again does not write again, a real change does', async () => {
  const c = await begin();
  await c.say(`deliver ${dayWord} evening`);
  await c.say('yes');
  await c.say(`${dayWord} evening please`);
  await c.say('yes');
  assert.equal(c.events().length, 1);
  await c.say('actually make it afternoon');
  await c.say('yes');
  assert.equal(c.shipment().next_attempt.slot, 'afternoon');
  assert.equal(c.events().length, 2);
});

test('two confirmations at the same moment book once', async () => {
  const c = await begin();
  await c.say(`deliver ${dayWord} evening`);
  await Promise.all([c.say('yes'), c.say('yes')]);
  assert.equal(c.events().length, 1);
});
