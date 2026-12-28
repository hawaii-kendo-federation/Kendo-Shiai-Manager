// #68: court tablets paired by a director's code. The real Worker, with a mock Auth0 issuer.
import assert from 'node:assert/strict';
import { createInProcessApi } from './lib/worker-runtime.mjs';
import { mockAuth0 } from './lib/mock-auth0.mjs';
const HOUR = 3600000;
const mock = await mockAuth0();
const api = await createInProcessApi({ auth0: { AUTH0_DOMAIN: mock.issuer, AUTH0_AUDIENCE: mock.audience, AUTH0_CLIENT_ID: mock.clientId, ADMIN_EMAILS: 'admin@example.com' } });
const tokens = {};
for (const name of ['admin', 'director', 'guest']) tokens[name] = await mock.token(`${name}@example.com`);
const as = name => ({ authorization: `Bearer ${tokens[name]}`, 'x-ksm-role': 'staff' });
const tablet = key => ({ 'x-ksm-device-key': key, 'x-ksm-role': 'staff' });
const payload = (extra = {}) => ({ setup: { tName: 'Tablet Cup', ...extra }, state: {} });
const at = (id, action = '') => `/api/tournaments/${id}${action ? '/' + action : ''}`;
async function create(extra) {
  const response = await api.call('POST', '/api/tournaments', { headers: as('admin'), body: { payload: payload(extra), revision: 0 } });
  const { tournamentId } = await response.json();
  assert.equal((await api.call('POST', at(tournamentId, 'access'), { headers: as('admin'), body: { email: 'director@example.com', role: 'director' } })).status, 200);
  return tournamentId;
}
const newCode = async (id, court = 'A', who = 'director') => (await api.call('POST', at(id, 'court-devices'), { headers: as(who), body: { court } })).json();
const claim = body => api.call('POST', '/api/court-devices/claim', { body });
async function pair(id, court = 'A', name = 'iPad') {
  const response = await claim({ code: (await newCode(id, court)).code, name });
  assert.equal(response.status, 200);
  return response.json();
}
const devices = async id => (await (await api.call('GET', at(id, 'court-devices'), { headers: as('director') })).json()).devices;
const revision = async id => (await (await api.call('GET', at(id), { headers: as('admin') })).json()).revision;
const save = async (id, headers, body = {}) => api.call('PUT', at(id), { headers, body: { payload: payload(), revision: await revision(id), ...body } });
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`PASS ${name}`); }
try {
  const id = await create(), other = await create();
  await test('only someone who runs the tournament gets a code or sees the tablets', async () => {
    for (const method of ['GET', 'POST', 'DELETE']) {
      assert.equal((await api.call(method, at(id, 'court-devices'), { headers: as('guest'), ...(method === 'GET' ? {} : { body: { court: 'A' } }) })).status, 403);
      assert.equal((await api.call(method, at(id, 'court-devices'), method === 'GET' ? {} : { body: { court: 'A' } })).status, 403);
    }
    assert.equal((await api.call('POST', at(id, 'court-devices'), { headers: as('director'), body: { court: 'Z' } })).status, 400);
  });
  await test('a code works once, and a new code for the court replaces the earlier one', async () => {
    const first = await newCode(id), second = await newCode(id);
    assert.match(second.code, /^\d{6}$/);
    if (first.code !== second.code) assert.equal((await claim({ code: first.code })).status, 404);
    const ok = await claim({ code: `${second.code.slice(0, 3)} ${second.code.slice(3)}`, name: 'iPad 1' });
    assert.equal(ok.status, 200);
    const device = await ok.json();
    assert.equal(device.tournamentId, id); assert.equal(device.court, 'A'); assert.match(device.key, /^ksmdt_/);
    assert.equal((await claim({ code: second.code })).status, 404);
    assert.equal((await claim({ secret: second.secret })).status, 404, 'the QR code of a used code');
  });
  await test('the QR code secret pairs too; malformed codes are refused', async () => {
    assert.equal((await claim({ secret: (await newCode(id, 'B')).secret })).status, 200);
    for (const code of ['', '12345', 'abcdef']) assert.equal((await claim({ code })).status, 400);
  });
  await test('a tablet reads the private tournament, saves it as its court, and only its own tournament', async () => {
    const { key } = await pair(id, 'B', 'Tablet B');
    assert.equal((await api.call('GET', at(id))).status, 403);
    assert.equal((await api.call('GET', at(id), { headers: tablet(key) })).status, 200);
    const saved = await save(id, { ...tablet(key), 'x-ksm-court': 'A' });
    assert.equal(saved.status, 200);
    const record = await saved.json();
    assert.equal(record.updatedBy.role, 'court'); assert.equal(record.updatedBy.court, 'B');
    assert(!JSON.stringify(record).includes('ksmdt_'));
    assert.equal((await api.call('GET', at(other), { headers: tablet(key) })).status, 401);
    assert.equal((await save(other, tablet(key))).status, 401);
  });
  await test('a tablet cannot delete, restore, regenerate, share, rename, list or pair', async () => {
    const { key } = await pair(id);
    const headers = tablet(key);
    for (const [method, action, body] of [['DELETE', ''], ['PUT', 'visibility', { isPublic: true }], ['GET', 'visibility'], ['POST', 'access', { email: 'guest@example.com', role: 'owner' }],
      ['GET', 'checkpoints'], ['POST', 'restore-point', { revision: 1 }], ['POST', 'slug', { slug: 'taken-over' }], ['GET', 'court-devices'], ['POST', 'court-devices', { court: 'A' }], ['DELETE', 'court-devices', { id: 'x' }]]) {
      const response = await api.call(method, at(id, action), { headers, ...(body ? { body } : {}) });
      assert([401, 403].includes(response.status), `${method} ${action}: ${response.status}`);
    }
    assert.equal((await save(id, headers, { restorePoint: 'regenerate', restorePointId: 'r1' })).status, 403);
    assert.equal((await api.call('GET', '/api/people', { headers })).status, 401);
    assert.equal((await api.call('POST', '/api/tournaments', { headers, body: { payload: payload(), revision: 0 } })).status, 403);
  });
  await test('Remove stops the tablet at once and closes its live connection; others stay', async () => {
    const gone = await pair(id, 'A', 'Lost'), kept = await pair(id, 'B', 'Kept');
    const a = await api.openSocket(id, { role: 'staff', device_key: gone.key }), b = await api.openSocket(id, { role: 'staff', device_key: kept.key });
    assert.equal(a.status, 101); assert.equal(b.status, 101);
    assert((await devices(id)).find(d => d.id === gone.id).connected);
    const answer = await (await api.call('DELETE', at(id, 'court-devices'), { headers: as('director'), body: { id: gone.id } })).json();
    assert.equal(answer.removed, true); assert(!answer.devices.some(d => d.id === gone.id));
    const refused = await save(id, tablet(gone.key));
    assert.equal(refused.status, 401); assert.equal((await refused.json()).code, 'court-device-removed');
    assert.equal((await api.openSocket(id, { role: 'staff', device_key: gone.key })).status, 401);
    assert.equal((await api.call('GET', at(id, 'court-device'), { headers: tablet(gone.key) })).status, 401);
    assert.equal((await save(id, tablet(kept.key))).status, 200);
    assert((await devices(id)).find(d => d.id === kept.id).connected, 'the private broadcast keeps the paired tablet connected');
  });
  await test('a tablet can disconnect itself', async () => {
    const { key, id: device } = await pair(id);
    assert.equal((await api.call('DELETE', at(id, 'court-device'), { headers: tablet(key) })).status, 200);
    assert(!(await devices(id)).some(d => d.id === device));
  });
  await test('the list never shows keys', async () => assert(!/ksmdt_|keyHash/.test(JSON.stringify(await devices(id)))));
  await test('a tablet works through the event day, for 12 h after a save, and then stops', async () => {
    const start = Date.now(), day = new Date(start + 72 * HOUR).toISOString().slice(0, 10);
    const event = await create({ tDate: day }), plain = await create();
    const e = await pair(event), p = await pair(plain);
    const clock = (tournament, hours) => { api.durableObject(tournament).now = () => start + hours * HOUR; };
    const works = async (tournament, key) => (await api.call('GET', at(tournament, 'court-device'), { headers: tablet(key) })).status === 200;
    clock(event, 80); assert(await works(event, e.key), 'on the event day');
    clock(event, 72 + 24 + 37); assert(!(await works(event, e.key)), 'after the event');
    clock(plain, 23); assert(await works(plain, p.key));
    assert.equal((await save(plain, tablet(p.key))).status, 200);
    clock(plain, 34); assert(await works(plain, p.key), '11 h after a save');
    clock(plain, 36); assert(!(await works(plain, p.key)));
  });
  await test('deleting the tournament ends its codes and tablets', async () => {
    const { key } = await pair(other), code = await newCode(other);
    assert.equal((await api.call('DELETE', at(other), { headers: as('admin') })).status, 200);
    assert.equal((await claim({ code: code.code })).status, 404);
    assert.equal((await api.call('GET', at(other), { headers: tablet(key) })).status, 410);
  });
  await test('typed guesses are limited; the QR code still works while typing is stopped', async () => {
    const good = await newCode(id);
    const wrong = good.code === '000000' ? '000001' : '000000';
    let status = 404, tries = 0;
    while (status === 404 && tries++ < 60) status = (await claim({ code: wrong })).status;
    assert.equal(status, 429); assert(tries <= 51);
    assert.equal((await claim({ code: good.code })).status, 429);
    assert.equal((await claim({ secret: 'not-a-secret' })).status, 404);
    assert.equal((await claim({ secret: good.secret })).status, 200);
  });
  await test('without account sign-in there is no pairing', async () => {
    const plain = await createInProcessApi();
    assert.equal((await plain.call('POST', '/api/court-devices/claim', { body: { code: '123456' } })).status, 404);
  });
  console.log(`Court tablets: ${passed} passed`);
} finally { await mock.close?.(); }
process.exit(0);
