import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { tms, begin, agent, store } from './helpers.js';
import { rawTemplates, LANGUAGES, templateKeys } from '../src/messages.js';
import { maskPii, maskObject } from '../src/pii.js';
import { understand } from '../src/understand.js';

const { remind, giveUp } = agent;
const { getMessages } = store;
after(() => tms.close());
// Wed 2026-12-30 10:00 IST, so that relative days are fixed in the language tests.
const WED = Date.parse('2026-12-30T04:30:00Z');

test('address: rejects a short pincode, then saves the corrected address', async () => {
  const c = await begin({ reason_code: 'ADDRESS_ISSUE' });
  assert.match(await c.say('Address galat hai. House 14, 2nd Cross, Kamaraj Nagar, SBI ATM ke paas, pincode 40002'), /40002/);
  assert.match(await c.say('Sorry, 400021 hai'), /Kamaraj Nagar/);
  assert.deepEqual(c.events(), [], 'nothing is written before the customer confirms');
  await c.say('haan sahi hai');
  assert.deepEqual(c.shipment().address, { line1: 'House 14, 2nd Cross, Kamaraj Nagar', landmark: 'SBI ATM', city: 'Mumbai', pincode: '400021' });
});

test('address: unserviceable pincode is refused before writing', async () => {
  const c = await begin({ reason_code: 'ADDRESS_ISSUE' });
  assert.match(await c.say('Flat 5, Rose Apartments, near City Mall, 400099'), /do not deliver to pincode 400099/);
  assert.match(await c.say('400021'), /Flat 5/);
  await c.say('yes');
  assert.equal(c.shipment().address.pincode, '400021');
});

test('address given in pieces', async () => {
  const c = await begin({ reason_code: 'ADDRESS_ISSUE' });
  assert.match(await c.say('Flat 12, Sunrise Apartments, MG Road'), /landmark/i);
  assert.match(await c.say('City Hospital'), /pincode/i);
  assert.match(await c.say('400021'), /Flat 12, Sunrise Apartments, MG Road \(City Hospital\)/);
});

test('return needs a confirmation, and can be called off', async () => {
  const c = await begin({ reason_code: 'CUSTOMER_REFUSED', courier_remark: 'Customer says not ordered' });
  assert.match(await c.say('I never ordered this'), /family member/);
  assert.match(await c.say('oh wait, my brother ordered it. we want it'), /Which day/);
  assert.deepEqual(c.events(), []);
  await c.say('no I dont want it');
  await c.say('yes');
  assert.deepEqual(c.events(), ['RTO_CONFIRMED']);
});

test('no refund or discount promise, and the conversation continues', async () => {
  const c = await begin({ reason_code: 'COD_NOT_READY' });
  assert.match(await c.say('Give me 10% off or a refund'), /cannot offer discounts/);
  assert.match(await c.say('ok I will pay online'), /switch from cash to online/);
  assert.match(await c.say('yes'), /https:\/\/pay/);
});

test('no template promises money', () => {
  for (const lang of LANGUAGES) {
    assert.deepEqual(templateKeys(lang), templateKeys('en'));
    for (const [key, t] of Object.entries(rawTemplates[lang])) {
      if (key !== 'no_promise') assert.doesNotMatch(String(t), /discount|refund|cashback|% off|छूट|रिफंड|தள்ளுபடி|ரீஃபண்ட்/i, `${lang}.${key}`);
    }
  }
});

test('STOP opts out at once; nothing is ever sent again', async () => {
  const c = await begin();
  assert.match(await c.say('stop'), /unsubscribed/);
  assert.equal(await c.say('hello? are you there'), '');
  await remind(c.id);
  await giveUp(c.id);
  assert.equal(c.shipment().opted_out, true);
  assert.equal(getMessages(c.id).filter((m) => m.sender !== 'customer').length, 2);
  // The same customer has another parcel: not contacted.
  const other = await begin({ customer: c.ndr.customer }, { origin: 'live' });
  assert.equal(other.opening, '');
});

test('STOP holds even when the TMS is down', async () => {
  const c = await begin();
  tms.fail(...Array(12).fill('500'));
  assert.match(await c.say('STOP'), /unsubscribed/);
  tms.clearFaults();
  assert.equal(c.conv().status, 'opted_out');
});

test('abuse closes once, politely, with no write; a real request reopens it', async () => {
  const c = await begin();
  assert.match(await c.say('You idiots, go to hell'), /sorry/i);
  assert.equal(await c.say('useless company'), '');
  assert.deepEqual(c.events(), []);
  assert.match(await c.say('ok deliver day after tomorrow evening'), /Is this correct|closest/);
});

test('one reminder, then the ops team', async () => {
  const c = await begin();
  await remind(c.id); await remind(c.id);
  assert.equal(getMessages(c.id).length, 2);
  await giveUp(c.id);
  assert.equal(c.conv().status, 'needs_human');
});

test('off-topic is steered back, and handed over after three tries', async () => {
  const c = await begin();
  assert.match(await c.say('what is the cricket score'), /only help with this delivery/);
  await c.say('who won the match');
  await c.say('tell me a joke about cricket');
  assert.equal(c.conv().status, 'needs_human');
});

test('replies follow the customer when they switch language', async () => {
  const c = await begin();
  assert.match(await c.say('परसों शाम को भेज दीजिए'), /[\u0900-\u097f]/);
  assert.match(await c.say('ஆம், சரி'), /[\u0b80-\u0bff]/);
});

test('dates and slots in four languages', () => {
  const cases = [
    ['Not tomorrow, day after tomorrow morning', 2, 'morning'], ['kal nahi, parso shaam ko', 2, 'evening'], ['Friday at 5pm', 2, 'evening'],
    ['कल दोपहर को भेज दीजिए', 1, 'afternoon'], ['நாளை மறுநாள் காலை', 2, 'morning'], ['naalaiku kaalaila vaanga', 1, 'morning'],
    ['2 din baad subah', 2, 'morning'], ['31 Dec evening', 1, 'evening'], ['1 Jan morning', 2, 'morning'], ['sunday morning', 4, 'morning'],
    ['kal main ghar pe nahi tha, aaj shaam bhej do', 0, 'evening'], ['kal subah nahi shaam ko', 1, 'evening'], ['next week', 99, null],
    ['I am not at home tomorrow. Come day after tomorrow evening', 2, 'evening'], ['kal main busy hoon, parso subah aana', 2, 'morning'],
  ];
  for (const [text, day, slot] of cases) {
    const s = understand(text, { now: WED });
    assert.deepEqual([s.day, s.slot], [day, slot], text);
  }
});

test('Sunday is refused and another day offered', async () => {
  const c = await begin();
  assert.match(await c.say('sunday morning please'), /do not deliver on Sundays/);
  assert.notEqual(new Date(`${c.conv().draft.date}T00:00:00Z`).getUTCDay(), 0);
});

test('PII is masked', () => {
  const masked = maskPii('Ravi here, call +91 98765 43210, ravi@okaxis, a@b.com, pin 400021', { name: 'Ravi Kumar' });
  assert.equal(masked, '[NAME] here, call [PHONE], [NAME]@okaxis, [EMAIL], pin 400021');
  assert.deepEqual(maskObject({ customer: { name: 'Ravi', phone: '9876543210' }, tms_api_key: 'x', note: 'call 9876543210' }),
    { customer: { name: '[MASKED]', phone: '[MASKED]' }, tms_api_key: '[MASKED]', note: 'call [PHONE]' });
});

test('"nahi nahi, chahiye" is never read as "nahi chahiye"', async () => {
  const c = await begin({ reason_code: 'CUSTOMER_REFUSED' });
  await c.say('nahi chahiye');
  await c.say('nahi nahi, chahiye. parso bhejna');
  assert.deepEqual(c.events(), []);
});

test('a complaint before the address is not saved as part of it', async () => {
  const c = await begin({ reason_code: 'ADDRESS_ISSUE' });
  await c.say('You people never find my house! House no. 5, Gandhi Road, opposite SBI Bank, 400021');
  await c.say('yes');
  assert.equal(c.shipment().address.line1, 'House no. 5, Gandhi Road');
});
