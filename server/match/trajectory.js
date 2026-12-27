// Optional server-side human-seat trajectory capture. Node only; never imported by the battle sim.
import { mkdirSync, openSync, writeSync, closeSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { versionOfData } from '../../shared/versions.js';

export const SCHEMA = 'stronghold-human-seat-trajectory/v1';
export const BATTLE_SETTLEMENT = 'trajectory.battle-settlement';
const INTENT_METHODS = {
  buy: ['g.buy', 'slot'], sell: ['g.sell', 'uid'], refresh: ['g.refresh'], freeze: ['g.freeze'],
  levelUp: ['g.levelUp'], move: ['g.move', 'uid', 'to', 'dir'], equip: ['g.equip', 'itemUid', 'targetUid', 'replaceUid'],
  unequip: ['g.unequip', 'itemUid'], useArt: ['g.art', 'itemUid', 'row', 'col', 'dir'],
  destroy: ['g.destroy', 'uid'], pickReward: ['g.reward', 'idx'], useCommand: ['g.command', 'effectId', 'target'],
  pickCommand: ['g.commandChoice', 'choiceId', 'idx'], setReady: ['g.ready', 'ready'],
};
const CLIENT_ORIGINS = { human: 'human', llm: 'model' };

export function observeDecision(match, ps, action, origin, execute, returnsVoid = false) {
  return match.trajectory
    ? match.trajectory.decision(ps.playerId, action, origin, execute, returnsVoid)
    : execute();
}
const finite = value => Number.isFinite(value) ? value : null;

function lineupOf(input) {
  return (input?.units ?? []).map(u => ({
    uid: u.uid ?? null, id: u.chessId ?? u.tokenId ?? null, kind: u.kind,
    row: u.row, col: u.col, dir: u.dir, items: u.items ?? [], ownerUid: u.ownerUid ?? null,
    skillIndex: u.diy?.skillIndex ?? u.skillIndex ?? null, moduleId: u.diy?.uniEquipId ?? u.moduleId ?? null,
    diy: u.diy ?? null, standIn: u.standIn ?? false, startsDown: u.carryState?.down ?? false,
  }));
}
const MAX_BYTES = 64 * 1024 * 1024;
const FOOTER_RESERVE = 4096;
// The native public transport currently includes an unrevealed hiddenBossId.
// Keep it and seed/RNG fields out of demonstration views and captured messages.
// The offline-only header separately records the normalized master seed once for reproduction.
const copy = value => JSON.parse(JSON.stringify(value,
  (key, entry) => /seed|rng|hiddenBossId/i.test(key) ? undefined : entry));
const dataHashes = new WeakMap();

/** Capture only publicView and this seat's privateView; never tokens, pool stock or RNG state. */
export function installTrajectory(match, { directory = process.env.SP_TRAJECTORY_DIR, appVersion = null } = {}) {
  if (!directory || match.test) return null;
  const writers = new Map();
  const captureId = randomUUID();
  let closed = false;
  let phaseKey = null;
  const warn = error => { try { match.log?.warn?.(`[trajectory] ${String(error.message || error)}`); } catch { /* observer only */ } };

  function rawWrite(writer, event) {
    const bytes = Buffer.from(JSON.stringify({ ...event, seq: writer.seq }) + '\n');
    let offset = 0;
    // loop-cap: every successful write advances offset by >= 1, bounded by bytes.length; zero progress throws.
    while (offset < bytes.length) {
      const n = writeSync(writer.fd, bytes, offset, bytes.length - offset);
      if (n <= 0) throw new Error('short trajectory write');
      offset += n;
    }
    writer.bytes += bytes.length;
    writer.seq += 1;
    return bytes;
  }

  function closeWriter(writer, status) {
    if (writer.fd == null) return;
    const fd = writer.fd;
    try {
      rawWrite(writer, { kind: 'footer', status, complete: status === 'settled' && writer.fromStart && writer.resultSeen,
        rows: writer.seq, rowsSha256: writer.hash.digest('hex') });
    } catch (error) { warn(error); }
    finally { writer.fd = null; try { closeSync(fd); } catch (error) { warn(error); } }
  }

  function emit(writer, event) {
    if (writer.fd == null) return;
    try {
      // Refuse the whole row. Never silently drop history while claiming completeness.
      const size = Buffer.byteLength(JSON.stringify({ ...event, seq: writer.seq }) + '\n');
      if (writer.bytes + size > MAX_BYTES - FOOTER_RESERVE) {
        closeWriter(writer, 'truncated');
        warn(new Error('trajectory reached 64 MiB; capture is marked truncated'));
        return;
      }
      writer.hash.update(rawWrite(writer, event));
    } catch (error) {
      warn(error);
      const fd = writer.fd; writer.fd = null;
      try { closeSync(fd); } catch { /* incomplete file intentionally has no success footer */ }
    }
  }

  function stateFor(playerId) {
    const ps = match.players.get(playerId);
    const field = match.deployFieldOf(ps);
    const cells = [...match.deployMapFor(ps, field)].map(([key, kind]) => {
      const [row, col] = key.split(',').map(Number);
      return { row, col, kind };
    });
    return copy({ public: match.publicView(), own: ps.privateView(),
      deployment: { field, cells }, bounties: ps.bounties, modeDisabledBonds: match.staticInactiveBonds,
      control: { controller: ps.controller, llmUsed: ps.llmUsed, connected: ps.connected, autoplay: !!ps.autoplay, left: !!ps.left } });
  }

  function snapshot(playerId, reason, extra = {}) {
    const writer = writers.get(playerId);
    if (!writer || writer.fd == null) return;
    try { emit(writer, { kind: 'state', reason, ...extra, state: stateFor(playerId) }); }
    catch (error) { closeWriter(writer, 'capture-error'); warn(error); }
  }

  const bossPoolState = () => match.bossPool
    ? { hp: finite(match.bossPool.hp), maxHp: finite(match.bossPool.maxHp), teamLp: finite(match.teamLp) } : null;

  function beginField(field, inputs, leakers = []) {
    const battleId = field.battleId ?? `${captureId}.${match.round}.${field.fieldId}`;
    for (const id of [...new Set([...field.players, ...leakers])]) {
      const writer = writers.get(id);
      if (closed || writer?.fd == null) continue;
      try {
        const unitInput = inputs.find(input => input.playerId === id);
        const lineup = lineupOf(unitInput);
        const battle = copy({
          battleId, fieldId: field.fieldId, kind: field.kind, round: match.round,
          stageId: field.spec?.stageId ?? match.stageId, participates: !!unitInput,
          side: unitInput?.side ?? null, colOffset: unitInput?.colOffset ?? null, coords: unitInput?.coords ?? null,
          lineup, bonds: unitInput?.bonds ?? null,
        });
        writer.battles.set(field.fieldId, { battle, lpAtStart: match.players.get(id).lp, bossBefore: bossPoolState(), result: null });
        snapshot(id, 'battle-start', { battle });
      } catch (error) { closeWriter(writer, 'capture-error'); warn(error); }
    }
  }

  function finishField(field, result) {
    for (const [id, writer] of writers) {
      const fieldRecord = writer.battles.get(field.fieldId);
      if (!fieldRecord || fieldRecord.battle.round !== match.round) continue;
      try {
        const own = result?.synthetic ? null : result?.perPlayer?.[id];
        fieldRecord.result = copy({
          source: result?.synthetic ? 'synthetic' : field.resultSource ?? (field.cc ? null : 'server'),
          reason: result?.reason ?? null,
          countedLeaks: Array.isArray(own?.leaked) ? own.leaked.filter(leak => leak && leak.counted !== false).length : null,
          layerGains: own?.layerGains ?? null,
          damageDealt: finite(own?.damageDealt),
          bossDamage: finite(own?.bossDamage),
        });
      } catch (error) { closeWriter(writer, 'capture-error'); warn(error); }
    }
  }

  function settleSeat(ps, { lpBefore, lpCharged, uniteSurvivors = null, layersBefore }) {
    const writer = writers.get(ps.playerId);
    if (closed || writer?.fd == null) return;
    try {
      const bonds = new Set([...Object.keys(layersBefore), ...Object.keys(ps.layers)]);
      const committedLayerGains = Object.fromEntries([...bonds]
        .map(id => [id, (ps.layers[id] ?? 0) - (layersBefore[id] ?? 0)])
        .filter(([, gain]) => gain > 0));
      for (const { battle, lpAtStart, bossBefore, result } of writer.battles.values()) {
        if (battle.round !== match.round) continue;
        const bossAfter = bossBefore ? bossPoolState() : null;
        emit(writer, { kind: 'outcome-message', message: {
          t: BATTLE_SETTLEMENT, battleId: battle.battleId, round: battle.round, fieldId: battle.fieldId, kind: battle.kind,
          ...result, lpBefore: finite(bossBefore ? lpAtStart : lpBefore), lpAfter: Math.max(0, ps.lp), lpCharged: finite(lpCharged),
          uniteSurvivors: battle.kind === 'unite' ? finite(uniteSurvivors) : null,
          committedLayerGains: battle.kind === 'unite' ? null : committedLayerGains,
          bossPoolBefore: bossBefore, bossPoolAfter: bossAfter,
          bossPoolDamageCredited: bossAfter ? finite(match.bossPool.byPlayer.get(ps.playerId) ?? 0) : null,
        } });
      }
      writer.battles.clear();
    } catch (error) { closeWriter(writer, 'capture-error'); warn(error); }
  }

  try {
    if (!dataHashes.has(match.data)) {
      dataHashes.set(match.data, createHash('sha256').update(JSON.stringify(match.data)).digest('hex'));
    }
    const rounds = Math.max(match.gd?.bossRound || 0, match.gd?.hiddenRound || 0, ...Object.keys(match.gd?.mode?.enemyScale ?? {}).map(Number).filter(Number.isSafeInteger));
    const scaling = match.gd?.enemyScale && match.gd?.bossPoolShare ? {
      enemyByRound: Object.fromEntries(Array.from({ length: rounds }, (_, i) => [i + 1, match.gd.enemyScale(i + 1)])),
      bossPoolByAliveCount: Object.fromEntries(match.order.map((_, i) => [i + 1, match.gd.bossPoolShare(i + 1)])),
    } : null;
    mkdirSync(path.resolve(directory), { recursive: true, mode: 0o700 });
    for (const ps of match.order) {
      if (ps.isBot || ps.spectator) continue;
      const filename = `${captureId}-seat${ps.seat}.jsonl`;
      const writer = { fd: openSync(path.join(path.resolve(directory), filename), 'wx', 0o600),
        seq: 0, bytes: 0, hash: createHash('sha256'), fromStart: match.phase === 'LOBBY', resultSeen: false, battles: new Map() };
      writers.set(ps.playerId, writer);
      emit(writer, { kind: 'header', schema: SCHEMA, captureId, seat: ps.seat, playerId: ps.playerId, appVersion, seed: match.seed,
        source: 'human-seat-client-intents', controller: ps.controller, llmUsed: ps.llmUsed, diy: ps.diy ?? {}, loadout: ps.loadout ?? null, scaling, content: { cs: match.cs ?? null, vs: match.vs ?? null,
          dataSha256: dataHashes.get(match.data), dataHashEncoding: 'JSON.stringify(match.data)' },
        codeRevision: process.env.SP_TRAJECTORY_REVISION || null,
        startedAt: new Date().toISOString(), gameVersion: versionOfData(match.data),
        roomMode: match.mode, modeId: match.modeId, difficulty: match.difficulty,
        startedFromLobby: writer.fromStart, maxBytes: MAX_BYTES,
        provenance: 'Native simulator, not official-game footage; controller is client-declared, not verified human or model identity' });
      snapshot(ps.playerId, 'capture-start');
    }
  } catch (error) {
    for (const writer of writers.values()) closeWriter(writer, 'capture-error');
    warn(error);
    return null;
  }

  function candidatesFor(playerId, action, before) {
    if (action.t === 'g.buy' || action.t === 'g.sell') {
      const ps = match.players.get(playerId);
      if (ps._gate()) return [];
      const buys = ps.shop.slots.flatMap((_, slot) => ps._buyQuote(slot).ok ? [{ t: 'g.buy', slot }] : []);
      const sales = [...before.own.hand, ...before.own.temp, ...before.own.board]
        .filter(p => p?.kind === 'chess').map(({ uid }) => ({ t: 'g.sell', uid }));
      return [...buys, ...sales];
    }
    if (action.t === 'g.band' && match.phase === 'BAND_DRAFT' && match.draftTurn() === playerId
      && !match.draft.picks[playerId]) {
      return match.gd.bandIds().filter(id => match.gd.bandAllowed(id) && !match.bandTaken(id, playerId))
        .map(bandId => ({ t: 'g.band', bandId }));
    }
    if (action.t === 'g.choice' && action.choiceId == null && match.phase === 'SP_DRAFT'
      && match.spTurn() === playerId && match.sp.picks[playerId] == null) {
      return match.sp.cards.filter(card => match.spCardAvailable(card)).map(card => ({ t: 'g.choice', idx: card.idx }));
    }
    return null;
  }

  function decision(playerId, action, origin, execute, returnsVoid = false) {
    const writer = writers.get(playerId);
    if (closed || writer?.fd == null || !action || writer.active) return execute();
    origin = writer.automaticOrigin ?? origin;
    let before, intent, legalCandidates;
    try {
      before = stateFor(playerId);
      intent = copy(action);
      legalCandidates = candidatesFor(playerId, intent, before);
    } catch (error) { closeWriter(writer, 'capture-error'); warn(error); }
    writer.active = true;
    let result, returned = false;
    try {
      result = execute();
      returned = true;
      return result;
    } finally {
      writer.active = false;
      if (before && intent && writer.fd != null) {
        try {
          const source = origin === 'human' ? 'human-seat-client-intent' : origin;
          const accepted = returned && (returnsVoid || result?.ok === true);
          emit(writer, { kind: 'action', action: intent, before, after: stateFor(playerId), accepted,
            result: result == null ? null : copy(result), source, origin, ...(legalCandidates ? { legalCandidates } : {}) });
        } catch (error) { closeWriter(writer, 'capture-error'); warn(error); }
      }
      if (writer.leaving) closeWriter(writer, 'interrupted');
    }
  }

  function instrument(method, intentFor) {
    const original = match[method];
    if (typeof original !== 'function') return;
    match[method] = function(playerId, ...args) {
      const kind = match.players.get(playerId)?.controller?.kind;
      const origin = CLIENT_ORIGINS[kind] ?? 'unknown';
      return decision(playerId, intentFor(...args), origin, () => original.call(this, playerId, ...args));
    };
  }
  instrument('handle', intent => typeof intent?.t === 'string' && intent.t.startsWith('g.') ? intent : null);
  instrument('setLoadout', (entries, ops) => ({ t: 'room.loadout', entries, ...(ops === undefined ? {} : { ops }) }));
  instrument('requestSetupReroll', setupRevision => ({ t: 'room.rerollSetup', setupRevision }));
  instrument('cancelSetupReroll', voteId => ({ t: 'room.cancelReroll', voteId }));

  for (const id of writers.keys()) {
    const ps = match.players.get(id);
    for (const [method, [t, ...keys]] of Object.entries(INTENT_METHODS)) {
      const original = ps[method];
      if (typeof original !== 'function') continue;
      ps[method] = function(...args) {
        const execute = () => original.apply(this, args);
        const origin = writers.get(id).automaticOrigin ?? (this.botControlled ? 'autoplay' : null);
        if (!origin) return execute();
        const action = { t, ...Object.fromEntries(keys.map((key, i) => [key, args[i]])) };
        return decision(id, action, origin, execute);
      };
    }
  }

  for (const method of ['setController', 'onDisconnect', 'onReconnect', 'onLeave']) {
    const original = match[method];
    if (typeof original !== 'function') continue;
    match[method] = function(playerId, ...args) {
      try { return original.call(this, playerId, ...args); }
      finally {
        if (!closed) {
          snapshot(playerId, method);
          // A permanent departure ends this seat's capture, even while teammates continue.
          if (method === 'onLeave') {
            const writer = writers.get(playerId);
            if (writer?.fd != null) {
              if (writer.active) writer.leaving = true;
              else closeWriter(writer, 'interrupted');
            }
          }
        }
      }
    };
  }

  const send = match.sendFn;
  match.sendFn = function(playerId, message) {
    const writer = writers.get(playerId);
    if (!closed && writer?.fd != null) {
      try {
        if (message?.t === 'm.private') snapshot(playerId, 'private-update');
        if (message?.t === 'm.result' || message?.t === 'b.end') {
          emit(writer, { kind: 'outcome-message', message: copy(message) });
          if (message.t === 'm.result') writer.resultSeen = true;
        }
      } catch (error) { closeWriter(writer, 'capture-error'); warn(error); }
    }
    return send.call(this, playerId, message);
  };

  const broadcast = match.broadcastFn;
  match.broadcastFn = function(message) {
    if (!closed && message?.t === 'm.public') {
      const key = `${message.round}:${message.phase}`;
      if (key !== phaseKey) {
        phaseKey = key;
        for (const id of writers.keys()) snapshot(id, 'phase-change');
      }
    }
    if (!closed && (message?.t === 'm.result' || message?.t === 'b.end')) {
      for (const writer of writers.values()) {
        try {
          emit(writer, { kind: 'outcome-message', message: copy(message) });
          if (message.t === 'm.result') writer.resultSeen = true;
        } catch (error) { closeWriter(writer, 'capture-error'); warn(error); }
      }
    }
    return broadcast.call(this, message);
  };

  function automatic(playerId, origin, execute) {
    const writer = writers.get(playerId);
    if (!writer) return execute();
    const previous = writer.automaticOrigin;
    writer.automaticOrigin = origin;
    try { return execute(); }
    finally { writer.automaticOrigin = previous; }
  }

  const dispose = match.dispose;
  match.dispose = function(...args) {
    if (!closed) {
      closed = true;
      for (const [id, writer] of writers) {
        snapshot(id, 'dispose');
        closeWriter(writer, match.ended && writer.resultSeen ? 'settled' : 'interrupted');
      }
    }
    return dispose.apply(this, args);
  };
  return { captureId, files: writers.size, beginField, finishField, settleSeat, decision, automatic };
}
