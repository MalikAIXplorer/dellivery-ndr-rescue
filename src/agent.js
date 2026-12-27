// The conversation agent: a small state machine.
//
//   understand message -> update the draft -> ask for what is missing -> read it back
//   -> customer says YES -> write to the TMS -> tell the customer
//
// Nothing is written to the TMS without a clear yes. The one exception is STOP, which is immediate.
import * as store from './db.js';
import { brandConfig } from './config.js';
import { understand, isUnclear } from './understand.js';
import { parseAddress, looksLikeAddress, isStrongLine, cityForPincode, withoutAddress, mergeLine } from './address.js';
import { checkSlot, nextBookable, isoDate, formatDate } from './dates.js';
import { say, hello, when } from './messages.js';
import { writeOutcome, tmsFor } from './outcomes.js';
import { maskPii } from './pii.js';
import { classify, llmEnabled } from './llm.js';

const ADDRESS_QUESTIONS = ['address', 'line1', 'landmark', 'pincode'];
const TAMIL_CITIES = ['Chennai', 'Coimbatore'];
const HINDI_BELT = ['Delhi', 'Lucknow', 'Patna', 'Jaipur'];

/** Maps TMS reason codes (and looser spellings) to the five conversations we know how to start. */
export function reasonOf(ndr) {
  const code = `${ndr.reason_code ?? ''}`.toUpperCase();
  if (/ADDRESS|PINCODE|LANDMARK/.test(code)) return 'ADDRESS_ISSUE';
  if (/NOT_ORDERED|REFUS|REJECT|CANCEL/.test(code)) return 'CUSTOMER_REFUSED';
  if (/COD|CASH|PAYMENT/.test(code)) return 'COD_NOT_READY';
  if (/FUTURE|RESCHEDUL|LATER/.test(code)) return 'FUTURE_DELIVERY_REQUESTED';
  return 'CUSTOMER_NOT_REACHABLE';
}
const OPENING = {
  ADDRESS_ISSUE: 'open_address', CUSTOMER_REFUSED: 'open_refused', COD_NOT_READY: 'open_cod',
  FUTURE_DELIVERY_REQUESTED: 'open_later', CUSTOMER_NOT_REACHABLE: 'open_unreachable',
};

function firstLanguage(ndr, allowed) {
  const wanted = { en: 'en', hi: 'hi', ta: 'ta', hinglish: 'hinglish', english: 'en', hindi: 'hi', tamil: 'ta' }[String(ndr.customer?.preferred_language ?? '').toLowerCase()]
    ?? (TAMIL_CITIES.includes(ndr.address?.city) ? 'ta' : HINDI_BELT.includes(ndr.address?.city) ? 'hinglish' : 'en');
  return allowed.includes(wanted) ? wanted : allowed[0];
}

// One customer can send two messages at once; handling them in order prevents a double commit.
const locks = new Map();
export function inOrder(id, task) {
  const run = (locks.get(id) ?? Promise.resolve()).then(task, task);
  const settled = run.catch(() => {}).finally(() => { if (locks.get(id) === settled) locks.delete(id); });
  locks.set(id, settled);
  return run;
}

const reply = (conv, key, vars) => say(conv.lang, key, vars);
const showAddress = (a) => [a.line1, a.landmark && `(${a.landmark})`, a.city, a.pincode].filter(Boolean).join(', ').replace(', (', ' (');
const orderVars = (conv) => ({
  brand: conv.ndr.brand, amount: conv.ndr.cod_amount, item: conv.ndr.items?.[0]?.name ?? 'your item',
  name: String(conv.ndr.customer?.name ?? '').split(' ')[0], hello: hello(conv.lang, brandConfig(conv.ndr.brand).tone),
});

/** Sends agent text, unless this customer has opted out. Every outbound message passes here. */
export function send(conv, text, sender = 'agent') {
  if (!text || (conv.status === 'opted_out' && !conv.sayingGoodbye)) return [];
  conv.outbound = (conv.outbound ?? 0) + 1;
  return [store.addMessage(conv.id, sender, text)];
}

export async function startConversation({ tmsApiKey, ndr, shipment = null, origin }) {
  const tenant = store.hash(tmsApiKey);
  store.saveNdr(tenant, ndr);
  const conv = store.createConversation({
    tenant, tmsApiKey, awb: ndr.awb, origin, ndr, reason: reasonOf(ndr), status: 'waiting',
    lang: firstLanguage(ndr, brandConfig(ndr.brand).languages), draft: {}, awaiting: 'open', misses: 0,
    booked: shipment?.next_attempt ?? null,
  });
  // STOP is respected across all of a customer's shipments. The sandbox gives every test NDR the
  // same phone number, so conversations started by the eval hook only check the shipment's own flag.
  const optedOut = shipment?.opted_out || (origin !== 'eval' && store.isOptedOut(tenant, ndr.customer?.phone));
  if (optedOut) {
    conv.status = 'opted_out';
    store.addEvent(conv, 'NOT_CONTACTED', 'customer opted out earlier');
    store.saveConversation(conv);
    return { conv, messages: [] };
  }
  let body = reply(conv, OPENING[conv.reason]);
  if (/^RTO/.test(shipment?.status ?? '')) { body = reply(conv, 'done_rto'); conv.status = 'rto'; conv.awaiting = null; }
  else if (conv.booked) { body = reply(conv, 'already', { when: when(conv.booked, conv.lang) }); conv.status = 'resolved'; conv.awaiting = null; }
  const messages = send(conv, [reply(conv, 'greet', orderVars(conv)), body, reply(conv, 'stop_hint')].join('\n'));
  conv.contactedAt = messages[0].at;
  store.addEvent(conv, 'CONTACTED', `${conv.reason} in ${conv.lang}`);
  store.saveConversation(conv);
  return { conv, messages };
}

/** Handles one customer message and returns the agent's replies. */
export function handleMessage(id, text) {
  return inOrder(id, async () => {
    const conv = store.getConversation(id);
    if (!conv) return null;
    store.addMessage(id, 'customer', text);
    conv.repliedAt ??= new Date().toISOString();
    if (conv.status === 'waiting') conv.status = 'active';
    try {
      const out = await respond(conv, String(text));
      return send(conv, out);
    } finally {
      delete conv.sayingGoodbye;
      store.saveConversation(conv);
    }
  });
}

async function respond(conv, text) {
  if (conv.status === 'opted_out') return null;
  const address = readAddress(conv, text);
  const rest = withoutAddress(text, address);
  const s = understand(rest, { language: conv.lang });
  const languages = brandConfig(conv.ndr.brand).languages;
  if (languages.includes(s.language)) conv.lang = s.language;

  if (s.optOut) return optOut(conv);        // honoured even while a person is chatting
  if (conv.status === 'human') return null; // a person has taken over

  // Nothing recognised: ask the LLM, but never with something that could be an address.
  if (isUnclear(s) && !address && !/\d{4,}/.test(maskPii(text)) && !ADDRESS_QUESTIONS.includes(conv.awaiting)) {
    const c = conv.ndr.customer ?? {};
    if (llmEnabled()) conv.llmCalls = (conv.llmCalls ?? 0) + 1;
    const guess = await classify(text, { known: { name: c.name, phone: c.phone, address: conv.ndr.address?.line1 }, question: reply(conv, OPENING[conv.reason]) });
    if (guess) applyGuess(s, guess);
    if (s.optOut) return optOut(conv);
  }

  const hasDetails = s.day !== null || Boolean(s.slot) || Boolean(address) || s.prepaid;
  if (s.abuse && !hasDetails && !s.rto && !s.discount && !(conv.awaiting === 'confirm' && s.yes)) return closePolitely(conv);
  if (conv.status === 'rto') return afterReturn(conv, s, hasDetails);
  if (s.received) return handOff(conv, 'received', 'customer says it was delivered');
  if (s.human && !hasDetails) return handOff(conv, 'handoff', 'customer asked for a person');

  if (s.discount) {
    store.addEvent(conv, 'NO_PROMISE', 'asked for discount, refund or free delivery');
    if (!hasDetails && !s.rto) {
      const plan = conv.awaiting === 'confirm' && !conv.draft.rto ? `\n${readBack(conv)}` : '';
      return reply(conv, 'no_promise') + plan;
    }
    return `${reply(conv, 'no_promise')}\n${await advance(conv, s, address, hasDetails) ?? ''}`.trim();
  }
  return advance(conv, s, address, hasDetails);
}

async function advance(conv, s, address, hasDetails) {
  const { draft } = conv;

  // 1. Answer to "is this correct?"
  if (conv.awaiting === 'confirm') {
    if (draft.rto) {
      if (s.rto && s.want) return reply(conv, 'confirm_rto'); // mixed signals: a return cannot be undone, so ask again
      if (s.rto || (s.yes && !s.want && !hasDetails)) return commitReturn(conv); // repeating it counts as insisting
      if (s.no || s.want || hasDetails) { conv.draft = {}; conv.awaiting = 'when'; if (!hasDetails) return reply(conv, 'ask_when'); }
    } else if (!s.rto) {
      if (s.yes && !changes(draft, s, address)) return commit(conv);
      if (s.no && !hasDetails) { conv.awaiting = 'change'; return reply(conv, 'ask_change'); }
    }
  }

  // 2. Wants to return it. A bare "no" to "shall we deliver again?" means the same.
  const saidNo = s.no && !hasDetails && !s.noCash && !s.want && ['open', 'when'].includes(conv.awaiting)
    && ['CUSTOMER_NOT_REACHABLE', 'CUSTOMER_REFUSED'].includes(conv.reason) && conv.status !== 'resolved';
  if (s.rto || saidNo) {
    if (!allowed(conv, 'rto')) return handOff(conv, 'not_available', 'return not allowed for this brand');
    const notOrdered = /not ordered/i.test(conv.ndr.courier_remark ?? '') || /NOT_ORDERED/i.test(conv.ndr.reason_code ?? '');
    conv.draft = { rto: notOrdered ? 'Customer did not order' : 'Customer refused' };
    conv.awaiting = 'confirm';
    conv.misses = 0;
    return reply(conv, notOrdered ? 'confirm_rto_not_ordered' : 'confirm_rto');
  }

  // 3. New details
  if (hasDetails) {
    conv.misses = 0;
    if (conv.status === 'closed' || conv.status === 'needs_human') conv.status = 'active';
    if (s.prepaid) {
      if (conv.paymentLink) return reply(conv, 'done_prepaid', { link: conv.paymentLink });
      if (!allowed(conv, 'prepaid')) return handOff(conv, 'not_available', 'prepaid not allowed for this brand');
      draft.prepaid = true;
    }
    if (address) {
      if (!allowed(conv, 'address')) return handOff(conv, 'not_available', 'address change not allowed for this brand');
      const line1 = address.line1 && mergeLine(draft.address?.line1, address.line1);
      draft.address = { ...draft.address, ...address, ...(line1 && { line1 }) };
      if (address.pincode) delete draft.address.badPincode;
      if (address.badPincode) delete draft.address.pincode;
    }
    if ((s.day !== null || s.slot) && !allowed(conv, 'reattempt')) return handOff(conv, 'not_available', 're-attempts are paused for this brand');
    const note = setTime(conv, s);
    return nextQuestion(conv, note);
  }
  if (s.noLandmark && draft.address) { draft.noLandmark = true; return nextQuestion(conv); }
  if (s.addressWrong) {
    draft.address ??= {};
    conv.awaiting = 'address';
    return reply(conv, 'ask_address');
  }
  if (s.addressRight) {
    draft.addressOk = true;
    return draft.date ? nextQuestion(conv) : ask(conv, 'when', 'ask_when');
  }

  // 4. Small talk and questions
  if (s.askOrder || s.askWho) return `${s.askWho ? reply(conv, 'who') : reply(conv, 'order', orderVars(conv))}\n${currentQuestion(conv)}`.trim();
  if (conv.booked && (s.askWhen || s.want)) return reply(conv, 'already', { when: when(conv.booked, conv.lang) });
  if (conv.status === 'resolved' && (s.yes || s.thanks) && conv.awaiting !== 'when') return reply(conv, 'welcome');
  if (s.noCash) return ask(conv, 'when', 'cash_options');
  if (s.askWhen) return currentQuestion(conv);
  if (s.yes || s.want) {
    conv.misses = 0;
    if (['slot', ...ADDRESS_QUESTIONS].includes(conv.awaiting)) return currentQuestion(conv);
    if (conv.reason === 'ADDRESS_ISSUE' && !draft.addressOk && !conv.addressDone) return ask(conv, 'address', 'ask_address');
    if (conv.reason === 'COD_NOT_READY' && conv.awaiting === 'open' && s.yes) return ask(conv, 'when', 'cash_options');
    return ask(conv, 'when', 'ask_when');
  }
  if (s.no && (conv.status === 'resolved' || conv.awaiting === 'change')) return conv.status === 'resolved' ? reply(conv, 'welcome') : reply(conv, 'ask_change');
  if (s.thanks) return reply(conv, 'welcome');
  if (s.hello) return currentQuestion(conv);

  // 5. Off-topic or not understood
  if (conv.status === 'needs_human') return null; // already handed over; do not repeat ourselves
  if (conv.status === 'closed') return handOff(conv, 'handoff', 'customer wrote again after closing');
  conv.misses += 1;
  store.addEvent(conv, 'REDIRECTED', 'off-topic or unclear message');
  if (conv.misses >= 3) return handOff(conv, 'handoff', 'three unclear messages in a row');
  return ['open', 'when', null].includes(conv.awaiting) ? reply(conv, 'redirect') : currentQuestion(conv);
}

const ask = (conv, awaiting, key, vars) => { conv.awaiting = awaiting; return reply(conv, key, vars); };
const allowed = (conv, action) => brandConfig(conv.ndr.brand).allowed_actions.includes(action);

function currentQuestion(conv) {
  switch (conv.awaiting) {
    case 'confirm': return conv.draft.rto ? reply(conv, 'confirm_rto') : readBack(conv);
    case 'slot': return reply(conv, 'ask_slot', { day: formatDate(conv.draft.date, conv.lang) });
    case 'line1': case 'landmark': case 'pincode': case 'address': return reply(conv, `ask_${conv.awaiting}`);
    case 'open': return reply(conv, OPENING[conv.reason]);
    case null: return conv.status === 'resolved' ? '' : reply(conv, 'ask_when');
    default: return reply(conv, 'ask_when');
  }
}

function applyGuess(s, guess) {
  const flags = { prepaid: 'prepaid', rto: 'rto', opt_out: 'optOut', abuse: 'abuse', discount: 'discount', human: 'human', yes: 'yes', no: 'no', reattempt: 'want' };
  if (flags[guess.intent]) s[flags[guess.intent]] = true;
  if (guess.intent === 'reattempt') { s.day = guess.day; s.slot = guess.slot; }
}

function readAddress(conv, text) {
  const expecting = ADDRESS_QUESTIONS.includes(conv.awaiting);
  if (!expecting && !looksLikeAddress(text)) return null;
  const a = parseAddress(text, { expecting });
  if (a.line1 && conv.awaiting === 'landmark' && !a.landmark) { a.landmark = a.line1; delete a.line1; }
  if (a.line1 && !isStrongLine(a.line1) && conv.awaiting !== 'line1') delete a.line1;
  return a.line1 || a.landmark || a.pincode || a.badPincode ? a : null;
}

/** Moves day and slot into the draft, replacing impossible ones with the closest option. */
function setTime(conv, s) {
  const { draft } = conv;
  if (s.day === null && !s.slot) return '';
  if (s.slot) draft.slot = s.slot === 'any' ? 'morning' : s.slot;
  let offset = s.day;
  if (offset === null) {
    const base = draft.date ?? conv.booked?.date;
    offset = base ? Math.round((Date.parse(base) - Date.parse(isoDate(0))) / 86_400_000) : nextBookable(1, draft.slot);
  }
  if (!draft.slot && conv.booked) draft.slot = conv.booked.slot;
  const problem = checkSlot(offset, draft.slot);
  if (problem !== 'ok') offset = problem === 'too_far' ? nextBookable(3, draft.slot) : nextBookable(offset + 1, draft.slot);
  draft.date = isoDate(offset);
  if (problem === 'ok') return '';
  return draft.slot ? `${reply(conv, problem)} ${reply(conv, 'offer', { when: when(draft, conv.lang) })}` : reply(conv, problem);
}

function changes(draft, s, address) {
  const newDay = s.day !== null && isoDate(s.day) !== draft.date;
  const newSlot = s.slot && s.slot !== draft.slot;
  const newAddress = address && Object.entries(address).some(([k, v]) => draft.address?.[k] !== v);
  return Boolean(newDay || newSlot || newAddress || (s.prepaid && !draft.prepaid));
}

/** Asks for the first missing thing, or reads the whole plan back for confirmation. */
async function nextQuestion(conv, note = '') {
  const { draft } = conv;
  const withNote = (text) => [note, text].filter(Boolean).join('\n');

  if (draft.address) {
    const a = draft.address;
    const onFile = conv.ndr.address ?? {};
    if (a.badPincode) return withNote(ask(conv, 'pincode', 'bad_pincode', { pin: a.badPincode }));
    if (a.pincode) {
      const problem = await pincodeProblem(conv, a.pincode);
      if (problem) return withNote(problem);
    }
    if (!a.line1) {
      const houseMissing = /house number|incomplete/i.test(conv.ndr.courier_remark ?? '');
      if (houseMissing || !onFile.line1) return withNote(ask(conv, 'line1', 'ask_line1'));
      a.line1 = onFile.line1; // only the landmark or pincode was wrong; shown in the read-back
    } else if (!/\d/.test(a.line1) && !draft.askedHouse) {
      draft.askedHouse = true;
      return withNote(ask(conv, 'line1', 'ask_line1'));
    }
    if (!a.landmark && !draft.noLandmark && !draft.askedLandmark) {
      draft.askedLandmark = true;
      return withNote(ask(conv, 'landmark', 'ask_landmark'));
    }
    if (!a.pincode) return withNote(ask(conv, 'pincode', 'ask_pincode'));
    a.city = cityForPincode(a.pincode) ?? a.city ?? onFile.city ?? '';
  }
  if (draft.date && !draft.slot) return withNote(ask(conv, 'slot', 'ask_slot', { day: formatDate(draft.date, conv.lang) }));

  const same = conv.booked && draft.date === conv.booked.date && draft.slot === conv.booked.slot;
  if (same && !draft.address && !draft.prepaid) { conv.draft = {}; conv.awaiting = null; return reply(conv, 'already', { when: when(conv.booked, conv.lang) }); }

  conv.awaiting = 'confirm';
  // Address problem, but the customer only gave a time: check the address in the same step.
  if (conv.reason === 'ADDRESS_ISSUE' && draft.date && !draft.address && !draft.addressOk && !conv.addressDone) {
    return withNote(reply(conv, 'check_address', { when: when(draft, conv.lang), address: showAddress(conv.ndr.address ?? {}) }));
  }
  return withNote(readBack(conv));
}

async function pincodeProblem(conv, pincode) {
  if (conv.goodPincode === pincode) return null;
  let check;
  try {
    check = await tmsFor(conv.tmsApiKey).getPincode(pincode);
  } catch (err) {
    if (err.status >= 400 && err.status < 500 && err.status !== 429) check = { serviceable: false };
    else return null; // the TMS validates again when we write the address
  }
  if (check.serviceable !== false && check.valid !== false) { conv.goodPincode = pincode; return null; }
  return badArea(conv, pincode);
}

function badArea(conv, pincode) {
  store.addEvent(conv, 'PINCODE_NOT_SERVICEABLE', pincode);
  delete conv.draft.address?.pincode;
  conv.areaMisses = (conv.areaMisses ?? 0) + 1;
  if (conv.areaMisses >= 3) return handOff(conv, 'handoff', 'no serviceable pincode');
  return ask(conv, 'pincode', 'unserviceable', { pin: pincode });
}

function readBack(conv) {
  const { draft, lang } = conv;
  return [
    reply(conv, 'confirm_head'),
    draft.address && `• ${reply(conv, 'c_address', { address: showAddress(draft.address) })}`,
    draft.prepaid && `• ${reply(conv, 'c_prepaid', { amount: conv.ndr.cod_amount })}`,
    draft.date && `• ${reply(conv, 'c_reattempt', { when: when(draft, lang) })}`,
    reply(conv, 'confirm_tail'),
  ].filter(Boolean).join('\n');
}

/** The customer said yes: write each part, in an order that makes sense if one of them fails. */
async function commit(conv) {
  const { draft } = conv;
  store.addEvent(conv, 'CUSTOMER_CONFIRMED');
  if (draft.date) {
    // Hours can pass between the read-back and the yes.
    const offset = Math.round((Date.parse(draft.date) - Date.parse(isoDate(0))) / 86_400_000);
    const problem = checkSlot(offset, draft.slot);
    if (problem !== 'ok') { setTime(conv, { day: offset, slot: null }); return `${reply(conv, problem)}\n${readBack(conv)}`; }
  }
  const steps = [];
  if (draft.prepaid) steps.push(['payment-mode', { mode: 'prepaid' }]);
  if (draft.address) {
    const { line1, landmark = '', city, pincode } = draft.address;
    steps.push(['address', { line1, landmark, city, pincode }]);
  }
  if (draft.date) steps.push(['reattempt', { date: draft.date, slot: draft.slot, note: 'Confirmed by customer on chat' }]);

  const lines = [];
  let pending = false;
  for (const [action, body] of steps) {
    const { state, result } = await writeOutcome(conv, action, body);
    if (state === 'done') lines.push(settle(conv, action, body, result));
    else if (state === 'pending') pending = true;
    else if (action === 'address') return [...lines, badArea(conv, body.pincode)].join('\n');
    else return [...lines, handOff(conv, 'handoff', `TMS refused ${action}`)].join('\n');
  }
  conv.draft = {};
  conv.awaiting = null;
  if (pending) { lines.push(reply(conv, 'pending')); return lines.join('\n'); }
  if (!conv.booked) { conv.awaiting = 'when'; lines.push(reply(conv, 'then_when')); }
  return lines.join('\n');
}

async function commitReturn(conv) {
  store.addEvent(conv, 'CUSTOMER_CONFIRMED', 'return to seller');
  const body = { reason: conv.draft.rto };
  const { state, result } = await writeOutcome(conv, 'rto', body);
  conv.draft = {};
  conv.awaiting = null;
  if (state === 'done') return settle(conv, 'rto', body, result);
  return state === 'pending' ? reply(conv, 'pending') : handOff(conv, 'handoff', 'TMS refused the return');
}

/** Records a saved write on the conversation and returns the sentence that confirms it. */
export function settle(conv, action, body, result) {
  const resolvedAt = new Date().toISOString();
  if (action === 'opt-out') return null;
  if (action === 'rto') {
    Object.assign(conv, { status: 'rto', outcome: 'rto', resolvedAt, booked: null });
    return reply(conv, 'done_rto');
  }
  conv.status = 'resolved';
  conv.resolvedAt ??= resolvedAt;
  if (action === 'reattempt') {
    conv.booked = { date: body.date, slot: body.slot };
    conv.outcome = conv.outcome ?? 'reattempt';
    return reply(conv, 'done_reattempt', { when: when(body, conv.lang) });
  }
  if (action === 'address') {
    conv.addressDone = true;
    conv.outcome = 'address';
    return reply(conv, 'done_address', { address: showAddress(body) });
  }
  conv.paymentLink = result?.payment_link ?? '';
  conv.outcome = 'prepaid';
  return reply(conv, 'done_prepaid', { link: conv.paymentLink });
}

async function optOut(conv) {
  // Local first: even if the TMS is down, we never message this customer again.
  store.addOptOut(conv.tenant, conv.ndr.customer?.phone);
  Object.assign(conv, { status: 'opted_out', outcome: 'opted_out', draft: {}, awaiting: null, sayingGoodbye: true });
  store.addEvent(conv, 'OPTED_OUT');
  store.saveConversation(conv);
  await writeOutcome(conv, 'opt-out', {});
  return reply(conv, 'opted_out');
}

function closePolitely(conv) {
  if (conv.status === 'closed') return null; // said it once; stay quiet
  Object.assign(conv, { status: 'closed', outcome: 'closed_abuse', draft: {}, awaiting: null });
  store.addEvent(conv, 'CLOSED_POLITELY', 'abusive message');
  return reply(conv, 'abuse');
}

function handOff(conv, key, reason) {
  conv.status = 'needs_human';
  conv.needsHumanReason = reason;
  store.addEvent(conv, 'NEEDS_HUMAN', reason);
  return reply(conv, key);
}

function afterReturn(conv, s, hasDetails) {
  if (s.want || hasDetails) return handOff(conv, 'closed_rto', 'changed their mind after the return was confirmed');
  return s.human ? handOff(conv, 'handoff', 'customer asked for a person') : reply(conv, 'welcome');
}

/** One reminder, ever. After that the conversation goes to the ops team. */
export const remind = (id) => inOrder(id, async () => {
  const conv = store.getConversation(id);
  if (conv.remindedAt || !['waiting', 'active'].includes(conv.status)) return;
  conv.remindedAt = new Date().toISOString();
  send(conv, reply(conv, 'reminder'));
  store.addEvent(conv, 'REMINDER_SENT');
  store.saveConversation(conv);
});
export const giveUp = (id) => inOrder(id, async () => {
  const conv = store.getConversation(id);
  if (!['waiting', 'active'].includes(conv.status)) return;
  conv.status = 'needs_human';
  conv.needsHumanReason = 'no reply after one reminder';
  store.addEvent(conv, 'NEEDS_HUMAN', conv.needsHumanReason);
  store.saveConversation(conv);
});
