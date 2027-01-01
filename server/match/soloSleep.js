// Process-local paging for disconnected solo seats. Keep the live match identity, RNG closures,
// scheduler, trajectory writer and shared content. Never replay actions to reconstruct a seat.
import { closeSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { isDeepStrictEqual } from 'node:util';
import { PHASE } from '../../shared/constants.js';

const WAITING = new Set([PHASE.INFO_CHECK, PHASE.BAND_DRAFT, PHASE.CUSTOM_CHECK, PHASE.SP_DRAFT, PHASE.PREP]);
const pending = new WeakMap();
// Normal disposal wakes and closes the page; also cover a host abandoning a match after an error.
const orphaned = new FinalizationRegistry(close);
const sleeping = new WeakMap();
const MAX_BYTES = 1024 * 1024;

// Only mutable, per-match data. Serialize together so aliases (e.g. lastResults and lastResult),
// Maps, Sets, undefined and non-finite numbers round-trip. Keep class instances in place.
const MATCH = ['draft', 'sp', 'wave', 'bossWaves', 'bossPairs', 'lastResults', 'bondChoice'];
const SEAT = [
  'shop', 'hand', 'temp', '_tempDue', 'board', 'layers', 'bonds', 'pendingLayerGains', 'bondCountBonus',
  'effects', 'bounties', 'personalChoice', 'counters', 'round', 'stats', 'lastResult', 'deviceOverrides',
  'tileOverrides', 'offers', 'commandMarks', 'commandDrafts', 'commandDiscounts',
];
function groups(m) {
  const p = m.order[0];
  return [[m, MATCH], [p, SEAT], [m.pool, ['entries']], [m.itemPool, ['debt']], [p.diyStock, ['entries']]];
}

function idle(m) {
  const p = m.order[0];
  return !m.disposed && !m.ended && !p.connected && !p.left && !m.spectators.size &&
    WAITING.has(m.phase) && !m.deadline && !m.fields.length && !m.runner && !m.pacer &&
    !m._timers.size && !m._pubTimer && !m._offerTimers.size && !m._rehearsalTasks.size &&
    m.sched.idle;
}

function close(fd) {
  try { closeSync(fd); } catch { /* already retired */ }
}

function readPage(page) {
  const bytes = Buffer.allocUnsafe(page.size);
  let offset = 0;
  while (offset < bytes.length) {
    const n = readSync(page.fd, bytes, offset, bytes.length - offset, offset);
    if (!n) throw new Error('short solo sleep read');
    offset += n;
  }
  if (createHash('sha256').update(bytes).digest('hex') !== page.hash) throw new Error('invalid solo sleep page');
  return deserialize(bytes);
}

function store(values) {
  const bytes = serialize(values);
  if (bytes.length > MAX_BYTES) throw new Error('solo sleep page too large');
  const file = join(process.env.SP_SOLO_SLEEP_DIR || tmpdir(), 'sp-solo-' + randomUUID());
  const fd = openSync(file, 'wx+', 0o600);
  try {
    // Anonymous file: no pathname to reopen, no stale snapshots after a crash or worker exit.
    unlinkSync(file);
    writeFileSync(fd, bytes);
    const page = { fd, size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex') };
    // Verify before releasing anything. In particular, reject extensions with non-cloneable prototypes.
    if (!isDeepStrictEqual(readPage(page), values)) throw new Error('unsupported solo sleep state');
    return page;
  } catch (err) {
    close(fd);
    throw err;
  }
}

// A resync, room expiry or any other engine observer can be the first reader. Restore *all*
// fields before serving even one read/write. Share descriptors so they never capture old values.
const descriptors = new Map();
function lazy(key) {
  if (!descriptors.has(key)) descriptors.set(key, {
    configurable: true, enumerable: true,
    get() { wakeSolo(this); return this[key]; },
    set(value) { wakeSolo(this); this[key] = value; },
  });
  return descriptors.get(key);
}

function wakeSolo(owner) {
  const entry = sleeping.get(owner);
  if (!entry) return;
  const { page, parts } = entry;
  const values = readPage(page);
  let i = 0;
  for (const [obj, keys] of parts) {
    for (const key of keys) Object.defineProperty(obj, key, {
      configurable: true, enumerable: true, writable: true, value: values[i++],
    });
    sleeping.delete(obj);
  }
  orphaned.unregister(page);
  close(page.fd);
}

function sleep(m) {
  const parts = groups(m);
  const values = [];
  for (const [obj, keys] of parts) {
    for (const key of keys) {
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (!desc?.configurable || !desc.writable || !desc.enumerable) return;
      values.push(desc.value);
    }
  }
  const entry = { page: store(values), parts };
  orphaned.register(entry, entry.page.fd, entry.page);
  for (const [obj, keys] of parts) {
    sleeping.set(obj, entry);
    for (const key of keys) Object.defineProperty(obj, key, lazy(key));
  }
  // These views are regenerated on resync, not part of the saved simulation.
  m.gd._bandBonds.clear();
  m.gd._standIns.clear();
  m._lastPubJson = '';
  m.order[0]._lastPriv = null;
  m.order[0]._deployMap = null;
  m.log.info?.('[solo-sleep] paged ' + entry.page.size + ' bytes');
}

export function cancelSoloSleep(m) {
  const timer = pending.get(m);
  if (timer) clearTimeout(timer);
  pending.delete(m);
  wakeSolo(m);
}

export function scheduleSoloSleep(m) {
  if (m.mode !== 'solo' || m.test || !m.ownsScheduler || m.order.length !== 1 || m.order[0].isBot ||
      m.disposed || m.ended || pending.has(m) || sleeping.has(m)) return;
  const delay = Number(process.env.SP_SOLO_SLEEP_MS ?? 900000);
  if (!Number.isInteger(delay) || delay <= 0 || delay > 2147483647) return;
  const attempt = () => {
    pending.delete(m);
    if (m.disposed || m.ended || m.order[0].connected || m.order[0].left) return;
    if (!idle(m)) {
      pending.set(m, setTimeout(attempt, 60000).unref());
      return;
    }
    try { sleep(m); } catch (err) { m.log.warn?.('[solo-sleep] kept resident: ' + err.message); }
  };
  pending.set(m, setTimeout(attempt, delay).unref());
}
