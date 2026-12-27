// Verify server-side trajectory JSONL without importing it into training or publishing it.
import { createReadStream, realpathSync } from 'node:fs';
import { stat, readdir, open, appendFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCHEMA, BATTLE_SETTLEMENT } from '../server/match/trajectory.js';

export async function verify(file) {
  const info = await stat(file);
  if (!info.isFile() || info.size === 0 || info.size > 64 * 1024 * 1024) throw new Error('Empty, non-file or oversized capture');
  const fd = await open(file, 'r');
  try {
    const last = Buffer.alloc(1);
    await fd.read(last, 0, 1, info.size - 1);
    if (last[0] !== 10) throw new Error('Missing final newline: incomplete write');
  } finally { await fd.close(); }
  const hash = createHash('sha256');
  let header = null, footer = null, seq = 0, resultSeen = false, parsedBytes = 0;
  const battles = new Map();
  const counts = { states: 0, battleStarts: 0, battleSettlements: 0, actions: 0, accepted: 0, rejected: 0, moves: 0,
    upgrades: 0, confirmedUpgrades: 0, outcomes: 0 };
  const stream = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let inputError = null;
  stream.on('error', error => { inputError = error; lines.close(); });
  try {
    for await (const line of lines) {
      parsedBytes += Buffer.byteLength(line + '\n');
      if (!line || footer) throw new Error('Blank line or data after footer');
      const row = JSON.parse(line);
      const pending = [row];
      while (pending.length) {
        const entry = pending.pop();
        if (entry && typeof entry === 'object') {
          for (const [key, value] of Object.entries(entry)) {
            // One explicit offline reproduction field; older v1 headers may omit it.
            if (entry === row && seq === 0 && row.kind === 'header' && key === 'seed') {
              if (!Number.isInteger(value) || value < 1 || value > 0xffffffff) throw new Error('Invalid header seed: expected normalized uint32');
              continue;
            }
            if (/seed|rng|hiddenBossId/i.test(key)) throw new Error('Forbidden hidden-state field');
            if (value && typeof value === 'object') pending.push(value);
          }
        }
      }
      if (row.seq !== seq) throw new Error(`Sequence gap at ${seq}`);
      if (seq === 0) {
        if (row.kind !== 'header' || row.schema !== SCHEMA) throw new Error('Unsupported trajectory header/schema');
        header = row;
      } else if (row.kind === 'footer') {
        if (row.rows !== seq || row.rowsSha256 !== hash.digest('hex')) throw new Error('Footer row count/checksum mismatch');
        if (!['settled', 'interrupted', 'truncated', 'capture-error'].includes(row.status)) throw new Error('Unknown capture status');
        if (row.complete !== (row.status === 'settled' && header.startedFromLobby && resultSeen)) throw new Error('Invalid completeness claim');
        footer = row;
      } else if (row.kind === 'state') {
        if (!row.state?.own || !row.state?.public) throw new Error('Missing state views');
        if (row.reason === 'battle-start') {
          const { battleId, round, lineup } = row.battle || {};
          if (typeof battleId !== 'string' || !Number.isInteger(round) || !Array.isArray(lineup) || battles.has(battleId)) {
            throw new Error('Invalid or repeated battle start');
          }
          battles.set(battleId, round);
          counts.battleStarts++;
        }
        counts.states++;
      } else if (row.kind === 'action') {
        if (!row.before?.own || !row.before?.public || !row.after?.own || !row.after?.public
          || typeof row.action?.t !== 'string' || typeof row.accepted !== 'boolean') throw new Error('Incomplete action row');
        if (!(row.action.t.startsWith('g.') || ['room.loadout', 'room.rerollSetup', 'room.cancelReroll'].includes(row.action.t))) throw new Error('Unknown action origin');
        counts.actions++;
        counts[row.accepted ? 'accepted' : 'rejected']++;
        if (row.accepted && row.action.t === 'g.move') counts.moves++;
        if (row.action.t === 'g.levelUp') {
          counts.upgrades++;
          if (row.accepted && row.after.own.shop.level === row.before.own.shop.level + 1) counts.confirmedUpgrades++;
        }
      } else if (row.kind === 'outcome-message') {
        if (row.message?.t === BATTLE_SETTLEMENT) {
          if (battles.get(row.message.battleId) !== row.message.round) throw new Error('Battle settlement has no matching start');
          battles.delete(row.message.battleId);
          counts.battleSettlements++;
        }
        if (!['m.result', 'b.end', BATTLE_SETTLEMENT].includes(row.message?.t)) throw new Error('Unknown outcome message');
        counts.outcomes++;
        resultSeen ||= row.message.t === 'm.result';
      } else throw new Error('Unsupported row kind');
      if (row.kind !== 'footer') hash.update(line + '\n');
      seq++;
    }
  } finally { lines.close(); stream.destroy(); }
  if (inputError) throw inputError;
  if (parsedBytes !== info.size) throw new Error('Noncanonical line endings or file changed while reading');
  if (!header || !footer) throw new Error('Missing header/footer: interrupted or damaged capture');
  return { file, valid: true, schema: header.schema, appVersion: header.appVersion,
    gameVersion: header.gameVersion ?? null, modeId: header.modeId ?? null,
    codeRevision: header.codeRevision, seed: header.seed ?? null, dataSha256: header.content?.dataSha256,
    captureId: header.captureId, seat: header.seat, complete: footer.complete, status: footer.status,
    rows: seq, bytes: info.size, counts, source: header.source };
}

async function annotate(file, seqText, annotationText) {
  const seq = Number(seqText);
  const entry = JSON.parse(annotationText);
  const { P = null, S = [], note = '' } = entry ?? {};
  const bondId = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
  if (!/^\d+$/.test(seqText) || !Number.isSafeInteger(seq) || (P != null && !bondId(P))
    || !Array.isArray(S) || S.length > 32 || !S.every(bondId) || typeof note !== 'string' || note.length > 500
    || (P == null && S.length === 0 && !note.trim())) throw new Error('Invalid sequence or plan annotation');
  const capture = await verify(file);
  if (seq >= capture.rows - 1) throw new Error('Plan must refer to a row before the footer');
  const sidecar = file + '.annotations.jsonl';
  await appendFile(sidecar, JSON.stringify({
    schema: 'stronghold-trajectory-plan/v1', captureId: capture.captureId, seat: capture.seat, seq,
    at: new Date().toISOString(), P, S: [...new Set(S)], note,
  }) + '\n', { mode: 0o600 });
  console.log(sidecar);
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'annotate' && args.length === 4) {
    await annotate(path.resolve(args[1]), args[2], args[3]);
    return;
  }
  if (args[0] !== 'verify' || args.length < 2) {
    console.error('Usage: node tools/trajectory.mjs verify <file-or-directory> [--require-complete]');
    console.error('       node tools/trajectory.mjs annotate <file> <seq> <plan-json>');
    process.exitCode = 1; return;
  }
  const target = path.resolve(args[1]);
  const info = await stat(target);
  const files = info.isDirectory()
    ? (await readdir(target)).filter(name => name.endsWith('.jsonl') && !name.endsWith('.annotations.jsonl')).sort().map(name => path.join(target, name))
    : [target];
  if (!files.length) throw new Error('No JSONL captures found');
  const reports = [];
  for (const file of files) {
    try {
      const report = await verify(file);
      reports.push(report);
      if (args.includes('--require-complete') && !report.complete) process.exitCode = 1;
    } catch (error) { reports.push({ file, valid: false, error: error.message }); process.exitCode = 1; }
  }
  console.log(JSON.stringify({ files: reports }, null, 2));
}

const invoked = (() => {
  try { return pathToFileURL(realpathSync(process.argv[1] || '')).href; }
  catch { return null; }
})();
if (import.meta.url === invoked) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
