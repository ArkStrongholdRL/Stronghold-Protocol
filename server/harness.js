// Harness 房间 v1 (docs/HARNESS.md): one ArkHarness connection (the source of the frames) and one paired web page (the
// operator). Kept apart from lobby.rooms and session.roomCode on purpose: no seats, matches, stats, replays, lobby
// broadcasts or resume. Everything is bound to the socket that created or paired the room: losing it (or resuming the
// session on another one) ends the control session, and nothing is queued or resent.

import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { sendSession } from './net.js';
import { ERR, ROOM_CODE_LEN } from '../shared/constants.js';
import { HARNESS_VERSION, resolveAction } from '../shared/harness.js';

export const HARNESS_DEFAULTS = Object.freeze({
  pairTtlMs: 5 * 60_000,      // an unpaired room closes after this
  maxRooms: 100,
  maxRoomsPerAddr: 4,
  attemptWindowMs: 60_000,
  attemptsPerSession: 5,      // failed pairings per window
  attemptsPerAddr: 20,
  attemptsPerRoom: 10,        // failed pairings before the room's code is void
});

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const OK = Object.freeze({ ok: true });
const fail = (error, detail) => ({ error, detail });

const samePairCode = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class HarnessRooms {
  constructor({ options = {}, now = Date.now } = {}) {
    this.opts = { ...HARNESS_DEFAULTS, ...options };
    this.now = now;
    this.rooms = new Map();
    this.byPlayer = new Map();
    this.attempts = new Map();
  }

  has(session) { return this.byPlayer.has(session.playerId); }

  /** Paired pages: people operating a device match now (/healthz `onlineHumans`). */
  operators() { return [...this.rooms.values()].filter((r) => r.operator).length; }

  handle(session, msg) {
    switch (msg.t) {
      case 'harness.create': return this.create(session, msg);
      case 'harness.join': return this.join(session, msg);
      case 'harness.leave': return this.leave(session);
      case 'harness.status': return this.status(session, msg);
      case 'harness.frame': return this.frame(session, msg);
      case 'harness.act': return this.act(session, msg);
      case 'harness.result': return this.result(session, msg);
      default: return fail(ERR.BAD_MSG, 'unknown harness message');
    }
  }

  create(session, { version }) {
    if (version !== HARNESS_VERSION) return fail(ERR.BAD_MSG, `harness version mismatch: server ${HARNESS_VERSION}`);
    if (session.roomCode || this.has(session)) return fail(ERR.BAD_MSG, 'already in a room');
    const { maxRooms, maxRoomsPerAddr, pairTtlMs } = this.opts;
    const key = session.limitKey;
    if (this.rooms.size >= maxRooms
      || (key && maxRoomsPerAddr > 0 && [...this.rooms.values()].filter((r) => r.key === key).length >= maxRoomsPerAddr)) {
      return fail(ERR.RATE, 'too many harness rooms');
    }
    let code;
    do code = Array.from({ length: ROOM_CODE_LEN }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    while (this.rooms.has(code));
    const room = {
      code, key, pairCode: randomBytes(16).toString('base64url'), failures: 0,
      harness: { session, ws: session.ws }, operator: null,
      status: 'idle', frame: null, revision: 0, pending: null, accepted: false, timer: null,
    };
    room.timer = setTimeout(() => this.close(room, 'pair_expired'), pairTtlMs);
    room.timer.unref?.();
    this.rooms.set(code, room);
    this.byPlayer.set(session.playerId, room);
    sendSession(session, { t: 'harness.created', version: HARNESS_VERSION, code, pairCode: room.pairCode });
    return OK;
  }

  join(session, { code, pairCode }) {
    if (session.roomCode || this.has(session)) return fail(ERR.BAD_MSG, 'already in a room');
    const who = this.attemptBucket(`s:${session.playerId}`);
    const addr = session.limitKey ? this.attemptBucket(`a:${session.limitKey}`) : null;
    if (who.count >= this.opts.attemptsPerSession || (addr && addr.count >= this.opts.attemptsPerAddr)) {
      return fail(ERR.RATE, 'too many pairing attempts');
    }
    const room = this.rooms.get(code);
    // one answer for a wrong room, a used code and a wrong code
    if (!room || !room.pairCode || !samePairCode(room.pairCode, pairCode)) {
      who.count++;
      if (addr) addr.count++;
      if (room?.pairCode && ++room.failures >= this.opts.attemptsPerRoom) this.close(room, 'pair_failed');
      return fail(ERR.ROOM_NOT_FOUND, 'wrong room code or pair code');
    }
    room.pairCode = null; // consumed before anything else can run
    clearTimeout(room.timer);
    room.timer = null;
    room.operator = { session, ws: session.ws };
    this.byPlayer.set(session.playerId, room);
    sendSession(session, { t: 'harness.joined', version: HARNESS_VERSION, code: room.code, status: room.status });
    sendSession(room.harness.session, { t: 'harness.paired' });
    return OK;
  }

  attemptBucket(id) {
    const now = this.now();
    for (const [k, b] of this.attempts) if (now - b.at >= this.opts.attemptWindowMs) this.attempts.delete(k);
    let b = this.attempts.get(id);
    if (!b) this.attempts.set(id, (b = { at: now, count: 0 }));
    return b;
  }

  leave(session) {
    const room = this.byPlayer.get(session.playerId);
    if (room) this.close(room, 'left', session);
    return OK;
  }

  /** The room in which this session holds `role` on its current socket, else null. */
  roleRoom(session, role) {
    const room = this.byPlayer.get(session.playerId);
    const member = room?.[role];
    return member && member.session === session && member.ws === session.ws ? room : null;
  }

  status(session, { status }) {
    const room = this.roleRoom(session, 'harness');
    if (!room) return fail(ERR.NOT_IN_ROOM);
    room.status = status;
    if (room.operator) sendSession(room.operator.session, { t: 'harness.status', status });
    if (status === 'ended') this.close(room, 'ended');
    return OK;
  }

  frame(session, msg) {
    const room = this.roleRoom(session, 'harness');
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (!room.operator) return fail(ERR.BAD_MSG, 'not paired yet');
    if (msg.revision <= room.revision) return fail(ERR.BAD_MSG, 'revision must increase');
    const { revision, screen, round, state, legalActions, selectedUid, manualLayout, makeRoom } = msg;
    room.revision = revision;
    room.frame = { revision, screen, round, state, legalActions, selectedUid: selectedUid ?? null, manualLayout, makeRoom };
    room.pending = null;
    room.accepted = false;
    sendSession(room.operator.session, { t: 'harness.frame', ...room.frame });
    return OK;
  }

  act(session, { revision, action }) {
    const room = this.roleRoom(session, 'operator');
    if (!room) return fail(ERR.NOT_IN_ROOM);
    // a refused action also answers as a result, so the page unlocks (its act carries no rid)
    const refuse = (detail) => {
      sendSession(session, { t: 'harness.result', revision, accepted: false });
      return fail(ERR.BAD_MSG, detail);
    };
    if (!room.frame || revision !== room.frame.revision) return refuse('stale revision');
    if (room.pending !== null || room.accepted) return fail(ERR.BAD_MSG, 'an action is already pending');
    const resolved = resolveAction(room.frame, action);
    if (resolved.error) return refuse(resolved.error);
    room.pending = revision;
    sendSession(room.harness.session, { t: 'harness.act', revision, action: resolved.action });
    return OK;
  }

  result(session, { revision, accepted, error }) {
    const room = this.roleRoom(session, 'harness');
    if (!room) return fail(ERR.NOT_IN_ROOM);
    // a reply about another revision neither unlocks nor fails anything (an `error` frame would end the bridge)
    if (room.pending === null || revision !== room.pending) return OK;
    room.pending = null;
    room.accepted = accepted;
    sendSession(room.operator.session, { t: 'harness.result', revision, accepted, ...(error === undefined ? {} : { error }) });
    return OK;
  }

  /** End the control session. `skip`: the member that went away or left by itself. */
  close(room, reason, skip = null) {
    if (this.rooms.get(room.code) !== room) return;
    this.rooms.delete(room.code);
    clearTimeout(room.timer);
    room.pairCode = room.frame = room.pending = null;
    for (const [role, member] of [['harness', room.harness], ['operator', room.operator]]) {
      if (!member) continue;
      this.byPlayer.delete(member.session.playerId);
      if (member.session !== skip && member.session.ws === member.ws) {
        sendSession(member.session, { t: role === 'harness' ? 'room.closed' : 'harness.closed', reason });
      }
    }
  }

  onDisconnect(session) {
    const room = this.byPlayer.get(session.playerId);
    if (room) this.close(room, 'disconnected', session);
  }

  /** A hello that moved the session to another socket never fires onDisconnect (net.js detachReplaced). */
  onHello(session) {
    const room = this.byPlayer.get(session.playerId);
    if (!room) return;
    const member = [room.harness, room.operator].find((m) => m?.session === session);
    if (member && member.ws !== session.ws) this.close(room, 'disconnected', session);
  }

  shutdown() {
    for (const room of [...this.rooms.values()]) this.close(room, 'shutdown');
  }
}
