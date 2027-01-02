// Harness 房间 v1 (docs/HARNESS.md): the shape of a real-device frame and the whitelist of operator actions.
// Pure: the server checks with it before forwarding, the browser before offering a control. The rules mirror
// ArkHarness tools/web_bridge/actions.py, which checks again against the local MCP decision.

export const HARNESS_VERSION = 1;
export const HAND_SLOTS = 10;
export const TEMP_SLOTS = 5;
export const HARNESS_STATUSES = Object.freeze(['idle', 'starting', 'waiting', 'ended']);
export const HARNESS_DIRS = Object.freeze(['LEFT', 'RIGHT', 'UP', 'DOWN']);
/** Pair code: 16 random bytes, base64url without padding. */
export const PAIR_CODE_RE = /^[A-Za-z0-9_-]{22}$/;
// squad openings list every 0–2 pick combination; the 64 KiB frame limit bounds the list long before this
export const LEGAL_ACTIONS_MAX = 4096;

const isInt = (v) => Number.isSafeInteger(v);
const isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o, keys) => Object.keys(o).every((k) => keys.includes(k));

export const isRevision = (v) => isInt(v) && v >= 1;

export const isLegalActions = (v) => Array.isArray(v) && v.length <= LEGAL_ACTIONS_MAX
  && v.every((a) => isPlain(a) && isInt(a.id) && typeof a.name === 'string' && a.name.length <= 200
    && isPlain(a.command) && typeof a.command.name === 'string');

/** `state`: only the three sections are required; their fields are the device's and may be missing or null. */
export const isHarnessState = (v) => isPlain(v) && isPlain(v.config) && isPlain(v.match) && isPlain(v.self);

const list = (v) => (Array.isArray(v) ? v : []);

/** The pieces the device's current decision can address: hand, temp rack and board. */
export function visiblePieces(own) {
  const hand = list(own?.hand).slice(0, HAND_SLOTS).filter(isPlain);
  const temp = list(own?.temp).slice(0, TEMP_SLOTS).filter(isPlain);
  const board = list(own?.board).filter(isPlain);
  return { hand, temp, board };
}

/**
 * Check one operator action against the current frame.
 * @returns {{ action: object } | { error: string }} `action` is rebuilt from the whitelisted fields only.
 */
export function resolveAction(frame, input) {
  const no = (error) => ({ error });
  if (!frame || !isPlain(input)) return no('invalid action');
  const { type } = input;

  if (type === 'select') {
    if (!onlyKeys(input, ['type', 'actionId']) || !isInt(input.actionId)) return no('invalid action');
    const item = frame.legalActions.find((a) => a.id === input.actionId);
    if (!item || (frame.makeRoom && item.command.name !== 'sell')) return no('not a legal action');
    return { action: { type, actionId: input.actionId } };
  }

  if (!frame.manualLayout || (frame.makeRoom && type !== 'move')) return no('not available now');
  const { hand, temp, board } = visiblePieces(frame.state.self);
  const has = (pieces, uid) => isInt(uid) && pieces.some((p) => p.uid === uid);

  if (type === 'ready') return onlyKeys(input, ['type']) ? { action: { type } } : no('invalid action');

  if (type === 'destroy') {
    if (!onlyKeys(input, ['type', 'uid']) || !has(temp.filter((p) => p.kind === 'item'), input.uid)) return no('invalid item');
    return { action: { type, uid: input.uid } };
  }

  if (type === 'move') {
    const { uid, to, dir } = input;
    if (!onlyKeys(input, ['type', 'uid', 'to', 'dir']) || !isPlain(to)) return no('invalid move');
    if (!has(hand, uid) && !has(board, uid)) return no('invalid piece');
    if (to.area === 'hand') {
      if (!has(board, uid)) return no('hand to hand is not supported');
      if (dir !== undefined || !onlyKeys(to, ['area', 'idx']) || !isInt(to.idx) || to.idx < 0 || to.idx >= HAND_SLOTS) return no('invalid hand slot');
      return { action: { type, uid, to: { area: 'hand', idx: to.idx } } };
    }
    const { row, col } = to;
    const tiles = frame.state.self.deployTiles;
    if (to.area !== 'board' || !onlyKeys(to, ['area', 'row', 'col']) || !isInt(row) || !isInt(col)
      || !isPlain(tiles) || !Object.hasOwn(tiles, `${row},${col}`)) return no('tile is not deployable');
    if (!HARNESS_DIRS.includes(dir)) return no('direction required');
    return { action: { type, uid, to: { area: 'board', row, col }, dir } };
  }

  if (type === 'equip') {
    const { itemUid, targetUid, replaceSlot } = input;
    if (!onlyKeys(input, ['type', 'itemUid', 'targetUid', 'replaceSlot'])) return no('invalid action');
    if (!has(temp.filter((p) => p.kind === 'item'), itemUid)) return no('invalid item');
    const target = [...hand, ...board].find((p) => p.uid === targetUid && p.kind === 'chess');
    if (!isInt(targetUid) || !target) return no('invalid target');
    if (replaceSlot === undefined) return { action: { type, itemUid, targetUid } };
    if (!isInt(replaceSlot) || replaceSlot < 0 || replaceSlot >= list(target.items).length) return no('invalid replace slot');
    return { action: { type, itemUid, targetUid, replaceSlot } };
  }

  return no('unsupported action');
}
