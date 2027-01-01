// Harness rooms (docs/HARNESS.md): a real server, a fake ArkHarness and a paired page over two real sockets.
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../server/index.js';
import { resolveAction } from '../shared/harness.js';

function client(url) {
  const ws = new WebSocket(url);
  const inbox = [];
  const waiters = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    const i = waiters.findIndex((w) => w.match(msg));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else inbox.push(msg);
  });
  let rid = 0;
  const api = {
    ws, inbox,
    next(t) {
      const match = (m) => m.t === t;
      const i = inbox.findIndex(match);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${t}; got ${JSON.stringify(inbox).slice(0, 400)}`)), 3000);
        waiters.push({ match, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      });
    },
    send(msg) { ws.send(JSON.stringify(msg)); },
    /** Send with a rid and return its ok / error reply. */
    call(msg) {
      const id = ++rid;
      const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no reply to ${msg.t}`)), 3000);
        waiters.push({ match: (m) => (m.t === 'ok' || m.t === 'error') && m.rid === id, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      });
      ws.send(JSON.stringify({ ...msg, rid: id }));
      return done;
    },
    /** Every message up to a pong: what the server had sent by now. */
    async drain() { api.send({ t: 'ping', c: 1 }); await api.next('pong'); return inbox.splice(0); },
    close: () => new Promise((resolve) => { ws.once('close', resolve); ws.close(); }),
  };
  return new Promise((resolve, reject) => { ws.once('open', () => resolve(api)); ws.once('error', reject); });
}

async function serve(t) {
  const server = await startServer({ port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => server.close());
  const url = `ws://127.0.0.1:${server.port}/ws`;
  const join = async (name, extra = {}) => {
    const c = await client(url);
    c.send({ t: 'hello', rid: 1000, name, version: 1, ...extra });
    c.welcome = await c.next('welcome');
    return c;
  };
  return { server, join };
}

async function pair(join) {
  const harness = await join('ArkHarness', { noReplace: true });
  harness.send({ t: 'harness.create', rid: 2, version: 1 });
  const room = await harness.next('harness.created');
  const page = await join('博士');
  assert.equal((await page.call({ t: 'harness.join', code: room.code, pairCode: room.pairCode })).t, 'ok');
  await harness.next('harness.paired');
  return { harness, page, room };
}

const piece = (uid, extra = {}) => ({ id: 'chess_char_1_01_a', kind: 'chess', uid, items: [], ...extra });
const frame = (revision, over = {}, self = {}) => ({
  t: 'harness.frame', revision, screen: 'prep', round: 3,
  state: {
    config: { modeId: 'mode_single_20' }, match: { stageId: 'act3autochess_m04', sp: null },
    self: {
      hand: [piece(1, { items: ['a', 'b'] }), piece(2), null], temp: [{ id: 'x', kind: 'item', uid: 9 }],
      board: [piece(3, { row: 9, col: 3, dir: 'RIGHT' })], deployTiles: { '9,3': 'melee', '9,4': 'melee' }, funds: null, ...self,
    },
  },
  legalActions: [{ id: 3, name: 'buy1', command: { name: 'buy', slot: 1 } }, { id: 7, name: 'sell1', command: { name: 'sell', uid: 1 } }],
  selectedUid: null, manualLayout: true, makeRoom: false, ...over,
});

test('pairing: private one-time code, one operator, isolated from lobby rooms', async (t) => {
  const { server, join } = await serve(t);
  const harness = await join('ArkHarness', { noReplace: true });
  harness.send({ t: 'harness.create', rid: 2, version: 1 });
  const room = await harness.next('harness.created');
  assert.match(room.code, /^[A-Z]{4}$/);
  assert.match(room.pairCode, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(server.lobby.rooms.size, 0);

  const page = await join('博士');
  assert.equal((await page.call({ t: 'room.join', code: room.code })).code, 'ROOM_NOT_FOUND');
  const wrong = room.pairCode.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
  const bad = await page.call({ t: 'harness.join', code: room.code, pairCode: wrong });
  const none = await page.call({ t: 'harness.join', code: room.code === 'AAAA' ? 'BBBB' : 'AAAA', pairCode: room.pairCode });
  assert.deepEqual([bad.code, bad.detail], [none.code, none.detail], 'a wrong room and a wrong code answer alike');

  assert.equal((await page.call({ t: 'harness.join', code: room.code, pairCode: room.pairCode })).t, 'ok');
  assert.equal((await page.next('harness.joined')).code, room.code);
  await harness.next('harness.paired');
  assert.equal((await page.call({ t: 'room.create', mode: 'solo', difficulty: 'FUNNY' })).t, 'error');

  const other = await join('路人');
  assert.equal((await other.call({ t: 'harness.join', code: room.code, pairCode: room.pairCode })).t, 'error', 'consumed');
  for (const msg of [{ t: 'harness.act', revision: 1, action: { type: 'ready' } }, { t: 'harness.status', status: 'idle' }, frame(1)]) {
    assert.equal((await other.call(msg)).code, 'NOT_IN_ROOM');
  }
});

test('pairing: attempts are limited and an unpaired room expires', async (t) => {
  const { server, join } = await serve(t);
  Object.assign(server.lobby.harness.opts, { attemptsPerSession: 2, attemptsPerRoom: 3 });
  const harness = await join('ArkHarness');
  harness.send({ t: 'harness.create', rid: 2, version: 1 });
  const room = await harness.next('harness.created');
  const wrong = { t: 'harness.join', code: room.code, pairCode: 'A'.repeat(22) };
  const a = await join('甲');
  await a.call(wrong);
  await a.call(wrong);
  assert.equal((await a.call({ ...wrong, pairCode: room.pairCode })).code, 'RATE');
  const b = await join('乙');
  await b.call(wrong); // the room's third failure voids its code
  assert.equal((await harness.next('room.closed')).reason, 'pair_failed');
  assert.equal((await b.call({ ...wrong, pairCode: room.pairCode })).t, 'error');

  server.lobby.harness.opts.pairTtlMs = 30;
  harness.send({ t: 'harness.create', rid: 3, version: 1 });
  const second = await harness.next('harness.created');
  assert.equal((await harness.next('room.closed')).reason, 'pair_expired');
  assert.equal((await (await join('丙')).call({ t: 'harness.join', code: second.code, pairCode: second.pairCode })).t, 'error');
});

test('roles: the operator cannot speak as the device, nor the device as the operator', async (t) => {
  const { join } = await serve(t);
  const { harness, page } = await pair(join);
  for (const msg of [frame(1), { t: 'harness.status', status: 'idle' }, { t: 'harness.result', revision: 1, accepted: true }]) {
    assert.equal((await page.call(msg)).code, 'NOT_IN_ROOM');
  }
  assert.equal((await harness.call({ t: 'harness.act', revision: 1, action: { type: 'ready' } })).code, 'NOT_IN_ROOM');
});

test('one action in flight, reselect after refusal, stale and repeated messages, across rounds', async (t) => {
  const { join } = await serve(t);
  const { harness, page } = await pair(join);
  harness.send({ t: 'harness.status', status: 'waiting' });
  assert.equal((await page.next('harness.status')).status, 'waiting');
  harness.send(frame(1));
  assert.equal((await page.next('harness.frame')).revision, 1);
  const act = async (revision, action) => {
    const reply = await page.call({ t: 'harness.act', revision, action });
    // a refusal is also a result, so the page unlocks; a second action while one is pending is not
    if (reply.t === 'error' && !/pending/.test(reply.detail)) assert.equal((await page.next('harness.result')).accepted, false);
    return reply;
  };

  assert.equal((await act(1, { type: 'select', actionId: 99 })).t, 'error');
  assert.equal((await act(1, { type: 'select', actionId: 3, script: 'x' })).t, 'error');
  assert.equal((await act(1, { type: 'select', actionId: 3 })).t, 'ok');
  assert.deepEqual((await harness.next('harness.act')).action, { type: 'select', actionId: 3 });
  assert.equal((await act(1, { type: 'select', actionId: 7 })).t, 'error', 'pending');
  harness.send({ t: 'harness.result', revision: 1, accepted: false, error: '买不起' });
  assert.deepEqual(await page.next('harness.result'), { t: 'harness.result', revision: 1, accepted: false, error: '买不起' });
  assert.equal((await act(1, { type: 'select', actionId: 7 })).t, 'ok', 'reselect after a refusal');
  await harness.next('harness.act');
  harness.send({ t: 'harness.result', revision: 1, accepted: true });
  assert.equal((await page.next('harness.result')).accepted, true);
  assert.equal((await act(1, { type: 'select', actionId: 3 })).t, 'error', 'locked until the next frame');

  harness.send(frame(2, { round: 4 }));
  assert.equal((await page.next('harness.frame')).round, 4);
  assert.equal((await act(1, { type: 'ready' })).t, 'error', 'expired revision');
  assert.equal((await act(2, { type: 'ready' })).t, 'ok');
  await harness.next('harness.act');
  // an old revision's reply neither unlocks nor ends anything
  harness.send({ t: 'harness.result', revision: 1, accepted: false });
  assert.deepEqual((await harness.drain()).filter((m) => m.t !== 'ok'), []);
  assert.deepEqual((await page.drain()).filter((m) => m.t === 'harness.result'), []);
  assert.equal((await act(2, { type: 'ready' })).t, 'error');

  assert.equal((await harness.call(frame(2))).t, 'error', 'revision must increase');
  harness.send({ t: 'harness.status', status: 'ended' });
  assert.equal((await page.next('harness.status')).status, 'ended');
  assert.equal((await page.next('harness.closed')).reason, 'ended');
  assert.equal((await harness.next('room.closed')).reason, 'ended');
});

test('manual layout, make-room and equipment replacement are gated', () => {
  const ok = (over, action, self) => !resolveAction(frame(1, over, self), action).error;
  const move = (uid, to, dir) => ({ type: 'move', uid, to, ...(dir ? { dir } : {}) });
  const board = { area: 'board', row: 9, col: 4 };
  assert.ok(ok({}, move(1, board, 'UP')));
  assert.ok(ok({}, move(3, { area: 'hand', idx: 2 })));
  assert.ok(!ok({}, move(1, { area: 'hand', idx: 2 })), 'hand to hand');
  assert.ok(!ok({}, move(1, board)), 'direction');
  assert.ok(!ok({}, move(1, { area: 'board', row: 12, col: 0 }, 'UP')), 'not deployable');
  assert.ok(!ok({}, move(1, { ...board, x: 100 }, 'UP')), 'no device coordinates');
  assert.ok(!ok({}, move(99, board, 'UP')));
  assert.ok(ok({}, { type: 'equip', itemUid: 9, targetUid: 1, replaceSlot: 1 }));
  assert.ok(!ok({}, { type: 'equip', itemUid: 9, targetUid: 1, replaceSlot: 2 }));
  assert.ok(ok({}, { type: 'destroy', uid: 9 }));
  assert.ok(!ok({}, { type: 'destroy', uid: 1 }));
  assert.ok(!ok({}, { type: 'rpc', method: 'x' }));
  assert.ok(!ok({ manualLayout: false }, { type: 'ready' }));
  assert.ok(ok({ manualLayout: false }, { type: 'select', actionId: 3 }));
  const full = { makeRoom: true };
  assert.ok(ok(full, { type: 'select', actionId: 7 }));
  assert.ok(ok(full, move(1, board, 'UP')));
  assert.ok(!ok(full, { type: 'select', actionId: 3 }));
  assert.ok(!ok(full, { type: 'ready' }));
  assert.ok(!ok(full, { type: 'destroy', uid: 9 }));
});

for (const who of ['harness', 'page']) {
  test(`the ${who} disconnecting ends the session; nothing is resent on resume`, async (t) => {
    const { server, join } = await serve(t);
    const peers = await pair(join);
    peers.harness.send(frame(1));
    await peers.page.next('harness.frame');
    await peers.page.call({ t: 'harness.act', revision: 1, action: { type: 'ready' } });
    const gone = peers[who], left = peers[who === 'harness' ? 'page' : 'harness'];
    await gone.close();
    assert.equal((await left.next(who === 'harness' ? 'harness.closed' : 'room.closed')).reason, 'disconnected');
    assert.equal(server.lobby.harness.rooms.size, 0);
    assert.equal(server.lobby.harness.byPlayer.size, 0);
    const back = await join('again', { token: gone.welcome.token });
    assert.deepEqual((await back.drain()).filter((m) => m.t.startsWith('harness.')), []);
  });
}

test('a session resumed on another socket ends the control session', async (t) => {
  const { server, join } = await serve(t);
  const { harness, page } = await pair(join);
  const tab = await join('博士', { token: page.welcome.token });
  assert.equal((await harness.next('room.closed')).reason, 'disconnected');
  assert.equal(server.lobby.harness.rooms.size, 0);
  assert.equal((await tab.call({ t: 'harness.act', revision: 1, action: { type: 'ready' } })).code, 'NOT_IN_ROOM');
});

test('normal rooms are unaffected', async (t) => {
  const { join } = await serve(t);
  await pair(join);
  const host = await join('房主');
  assert.equal((await host.call({ t: 'room.create', mode: 'coop', difficulty: 'FUNNY' })).t, 'ok');
  const state = await host.next('room.state');
  assert.equal((await host.call({ t: 'harness.create', version: 1 })).t, 'error');
  const guest = await join('队友');
  assert.equal((await guest.call({ t: 'room.join', code: state.code })).t, 'ok');
  assert.deepEqual((await guest.drain()).filter((m) => m.t.startsWith('harness.')), []);
});
