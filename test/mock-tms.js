// An in-memory TMS with the sandbox's bad habits, so failures can be tested on demand.
import { createServer } from 'node:http';

export async function startMockTms() {
  const shipments = new Map();
  const ndrs = [];
  const replays = new Map();
  const log = [];
  // Queue of faults for upcoming requests: '500' | 'lost' (applied, then 500) | 'drop' (applied, then socket closed) | '429'
  const faults = [];

  const addNdr = (fields = {}) => {
    const awb = `AWB${ndrs.length + 1}`;
    const ndr = {
      ndr_id: `N${ndrs.length + 1}`, awb, brand: 'Plum', reason_code: 'CUSTOMER_NOT_REACHABLE', courier_remark: '', payment_mode: 'COD', cod_amount: 499,
      attempted_at: new Date().toISOString(), customer: { name: 'Ravi Kumar', phone: `98765${String(ndrs.length).padStart(5, '0')}`, preferred_language: 'en' },
      address: { line1: '108, Civil Lines', city: 'Mumbai', pincode: '400013' }, items: [{ name: 'Kurta', qty: 1 }], ...fields,
    };
    ndrs.push(ndr);
    shipments.set(awb, { awb, status: 'NDR', payment_mode: 'COD', address: ndr.address, next_attempt: null, opted_out: false, timeline: [] });
    return ndr;
  };

  const apply = (s, action, body) => {
    const event = (e, detail = '') => s.timeline.push({ at: new Date().toISOString(), event: e, detail });
    if (action === 'reattempt') { s.status = 'REATTEMPT_SCHEDULED'; s.next_attempt = { date: body.date, slot: body.slot }; event('REATTEMPT_SCHEDULED', `${body.date} ${body.slot}`); }
    if (action === 'address') {
      if (body.pincode.endsWith('99')) return { status: 422, data: { error: { code: 'NOT_SERVICEABLE' } } };
      s.address = body; event('ADDRESS_UPDATED');
    }
    if (action === 'payment-mode') { s.payment_mode = 'PREPAID_PENDING'; s.payment_link = `https://pay.example/${s.awb}`; event('PAYMENT_LINK_SENT'); }
    if (action === 'rto') { s.status = 'RTO_CONFIRMED'; event('RTO_CONFIRMED', body.reason); }
    if (action === 'opt-out') { s.opted_out = true; event('CUSTOMER_OPTED_OUT'); }
    return { status: 200, data: structuredClone(s) };
  };

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    const write = req.method === 'POST' && url.pathname.match(/^\/v1\/shipments\/(\w+)\/([\w-]+)$/);
    const key = req.headers['idempotency-key'];
    log.push({ method: req.method, path: url.pathname, key });
    const send = (status, data, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };

    const fault = faults[0] && (faults[0].writesOnly ? write : true) ? faults.shift().type : null;
    if (fault === '500') return send(500, { error: { code: 'INTERNAL' } });
    if (fault === '429') return send(429, { error: { code: 'RATE_LIMITED' } }, { 'Retry-After': '1' });

    let out;
    if (write) {
      if (key && replays.has(key)) out = replays.get(key);
      else { out = apply(shipments.get(write[1]), write[2], JSON.parse(raw || '{}')); if (key) replays.set(key, out); }
    } else if (url.pathname === '/v1/ndr') {
      const awb = url.searchParams.get('awb');
      const per = Number(url.searchParams.get('per_page') ?? 50), page = Number(url.searchParams.get('page') ?? 1);
      const rows = awb ? ndrs.filter((n) => n.awb === awb) : ndrs.slice((page - 1) * per, page * per);
      out = { status: 200, data: { data: rows, page, total: ndrs.length, next_page: !awb && page * per < ndrs.length ? page + 1 : null } };
    } else if (url.pathname.startsWith('/v1/pincodes/')) {
      const pincode = url.pathname.split('/').pop();
      out = { status: 200, data: { pincode, valid: true, serviceable: !pincode.endsWith('99') } };
    } else {
      const s = shipments.get(url.pathname.split('/').pop());
      out = s ? { status: 200, data: s } : { status: 404, data: { error: { code: 'NOT_FOUND' } } };
    }
    if (fault === 'lost') return send(500, { error: { code: 'INTERNAL' } });
    if (fault === 'drop') return req.socket.destroy();
    send(out.status, out.data);
  });
  await new Promise((r) => server.listen(0, r));
  return {
    url: `http://127.0.0.1:${server.address().port}`, addNdr, log, shipment: (awb) => shipments.get(awb), close: () => { server.closeAllConnections(); server.close(); },
    fail: (...types) => faults.push(...types.map((type) => ({ type }))),
    failWrites: (...types) => faults.push(...types.map((type) => ({ type, writesOnly: true }))),
    clearFaults: () => { faults.length = 0; },
  };
}
