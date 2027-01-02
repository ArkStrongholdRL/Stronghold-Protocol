// Harness 房间: operate a real device's match (docs/HARNESS.md). Every number and offer on this screen comes from the
// latest frame; what the device did not read is shown as 未知, never filled in. No battle is simulated here.

import { useEffect, useState } from '../../vendor/hooks.module.js';
import { html, Button, Panel } from '../ui/components.js';
import { UnitThumb } from '../ui/gameComponents.js';
import { useData } from '../data.js';
import { useStore } from '../store.js';
import { fallbackTileClass } from '../ui/fallbackField.js';
import { fieldTile, boardTileOf } from '../ui/gameLogic/camera.js';
import { arenaField } from '../render/arenaView.js';
import { mirrorDir } from '../render/prepfield.js';
import { actHarness, leaveHarness } from '../harness/session.js';
import { useHarnessData, record } from '../harness/data.js';
import { HAND_SLOTS, TEMP_SLOTS, HARNESS_DIRS, resolveAction, visiblePieces } from '../../../shared/harness.js';
import { t } from '../../../shared/i18n.js';
import { GEO } from '../../../shared/constants.js';

const list = (v) => (Array.isArray(v) ? v : []);
const known = (v) => (v === null || v === undefined ? t('未知') : v);
const ARROW = { LEFT: '←', RIGHT: '→', UP: '↑', DOWN: '↓' };

const pieceRecord = (d, p) => record(d, p?.kind === 'item' ? 'items' : p?.kind === 'token' ? 'tokens' : 'chess', p?.id);
const pieceName = (d, p) => pieceRecord(d, p)?.name || (p?.id ? t('未知（{id}）', { id: p.id }) : t('未知'));
const named = (d, table, id) => record(d, table, id)?.name || (id ? t('未知（{id}）', { id }) : t('未知'));

function Face({ d, piece }) {
  const kind = piece.kind === 'item' ? 'item' : piece.kind === 'token' ? 'token' : 'chess';
  return html`<${UnitThumb} kind=${kind} id=${piece.id} rec=${kind === 'chess' ? pieceRecord(d, piece) : null} size="sm"
    title=${pieceName(d, piece)} showTier=${false} />`;
}

/** Button text of a legal command the screen has no dedicated place for. */
function commandLabel(d, { name, command }, { self: own, match }) {
  if (command.name === 'bondGroup') {
    const off = new Set(list(command.disabledBonds));
    const bonds = list(match.bondChoice?.groups?.[command.group]).filter((b) => !off.has(b));
    return `${t('盟约组 {n}', { n: Number(command.group) + 1 })}：${bonds.map((b) => named(d, 'bonds', b)).join(' / ')}`;
  }
  if (command.name === 'commander') return named(d, 'bands', command.bandId);
  if (command.name === 'squad') return list(command.picks).join(' + ') || t('保持当前编队');
  const words = {
    refresh: t('刷新商店'), level: t('升级商店'), ready: t('就绪'), end: t('结束整备（自动布阵）'),
    freeze: command.frozen === false ? t('解除冻结') : t('冻结商店'),
  };
  if (Object.hasOwn(words, command.name)) return words[command.name];
  if (command.name === 'sell') {
    const p = [...list(own.hand), ...list(own.board)].find((x) => x && x.uid === command.uid);
    return `${t('出售')} ${p ? pieceName(d, p) : command.uid}`;
  }
  const values = Object.entries(command).filter(([k]) => k !== 'name').map(([, v]) => {
    if (typeof v !== 'string') return JSON.stringify(v);
    return ['chess', 'items', 'bonds', 'bands'].map((n) => record(d, n, v)?.name).find(Boolean) || v;
  });
  return [name || command.name, ...values].join(' ');
}

function Details({ d, piece, price }) {
  if (!piece) return null;
  const rec = pieceRecord(d, piece);
  const items = list(piece.items).map((i) => (typeof i === 'string' ? i : i?.id));
  return html`<div class="hz-detail">
    <b>${pieceName(d, piece)}</b>
    <span>${rec?.tier ? t('{n} 阶', { n: rec.tier }) : ''}${price != null ? ` · ${t('价格 {n}', { n: price })}` : ''}</span>
    ${list(rec?.bonds).length ? html`<span>${list(rec.bonds).map((b) => named(d, 'bonds', b)).join(' / ')}</span>` : null}
    ${items.length ? html`<span>${t('装备')}：${items.map((id) => named(d, 'items', id)).join(' / ')}</span>` : null}
    ${rec?.desc || rec?.trait?.desc ? html`<p>${String(rec.desc || rec.trait.desc).replace(/<[^>]*>/g, '')}</p>` : null}
  </div>`;
}

/** The own half of the field. Boss rounds show it on the boss map; tiles stay board coordinates in every message. */
function Field({ d, frame, field, selected, moving, tile, onTile, onPiece }) {
  const { match, self: own } = frame.state;
  const boss = field !== 'normal';
  const stage = record(d, 'stages', match.stageId);
  const view = stage ? arenaField(stage, boss ? 'boss' : 'normal') : null;
  const tiles = own.deployTiles || {};
  const board = list(own.board).filter(Boolean);
  const coords = [...Object.keys(tiles).map((k) => k.split(',').map(Number)), ...board.map((p) => [p.row, p.col])]
    .filter(([r, c]) => Number.isInteger(r) && Number.isInteger(c) && r >= 0 && r < GEO.ROWS && c >= 0 && c < GEO.COLS).map(([r, c]) => fieldTile(field, r, c));
  const [r0, r1] = boss ? [2, 5] : [9, 12];
  const [c0, c1] = field === 'bossR' ? [10, 20] : [0, 10];
  const rows = [...new Set([...coords.map(([r]) => r), ...Array.from({ length: r1 - r0 + 1 }, (_, i) => r0 + i)])].sort((a, b) => b - a);
  const lo = Math.min(c0, ...coords.map(([, c]) => c));
  const hi = Math.max(c1, ...coords.map(([, c]) => c));
  return html`<div>
    ${!view ? html`<p class="hz-note">${t('地图数据未知，仅显示可部署格')}</p>` : null}
    <div class="hz-field" style=${`--hz-cols:${hi - lo + 1}`}>
      ${rows.flatMap((sr) => Array.from({ length: hi - lo + 1 }, (_, i) => {
        const sc = lo + i;
        const [row, col] = boardTileOf(field, sr, sc);
        const key = `${row},${col}`;
        const piece = board.find((p) => p.row === row && p.col === col);
        const dir = piece?.dir && field === 'bossR' ? mirrorDir(piece.dir) : piece?.dir;
        return html`<button type="button" key=${`${sr},${sc}`} data-tile=${key}
          class=${['hz-tile', view && `hz-tile--${fallbackTileClass(view, sr, sc)}`, Object.hasOwn(tiles, key) && 'is-deploy', piece && piece.uid === selected && 'is-selected', tile?.row === row && tile.col === col && 'is-target'].filter(Boolean).join(' ')}
          onClick=${() => (piece && !moving ? onPiece(piece) : onTile(row, col))}>
          ${piece ? html`<${Face} d=${d} piece=${piece} /><i class="hz-dir">${ARROW[dir] || ''}</i>` : null}
        </button>`;
      }))}
    </div>
  </div>`;
}

function Enemies({ d, own }) {
  const enemies = list(own.nextEnemies).filter(Boolean);
  if (!enemies.length) return html`<p class="hz-note">${t('敌情未知')}</p>`;
  const gates = [...new Set(enemies.map((e) => e.gate ?? ''))];
  return html`<div>${gates.map((gate) => html`<div class="hz-row" key=${gate}>
    <b class="hz-gate">${gate === 'upper' ? t('上路') : gate === 'lower' ? t('下路') : t('入口未知')}</b>
    ${enemies.filter((e) => (e.gate ?? '') === gate).map((e, i) => html`<span class="hz-enemy" key=${i}>
      <${UnitThumb} kind="enemy" id=${e.enemyKey} size="sm" title=${named(d, 'enemies', e.enemyKey)} />
      <span>${named(d, 'enemies', e.enemyKey)} ×${e.count ?? '?'}</span>
      <small>${[e.fly && t('飞行'), e.elite && t('精英'), e.boss && t('首领')].filter(Boolean).join(' ')}</small>
    </span>`)}
  </div>`)}</div>`;
}

function Room({ h, d }) {
  const frame = h.frame;
  const { match, self: own, config } = frame.state;
  const field = ['bossR', 'bossRight'].includes(own.deployField) ? 'bossR'
    : ['bossL', 'bossLeft'].includes(own.deployField) ? 'bossL' : 'normal';
  const locked = h.pending !== null || h.accepted;
  const [sel, setSel] = useState(null);       // { area, uid | slot }
  const [itemUid, setItem] = useState(null);  // equipment picked from the temp rack
  const [moving, setMoving] = useState(false);
  const [tile, setTile] = useState(null);     // move target waiting for a direction
  const [replace, setReplace] = useState(null); // { itemUid, targetUid }
  const reset = () => { setSel(null); setMoving(false); setItem(null); setTile(null); setReplace(null); };
  useEffect(() => { reset(); if (frame.selectedUid != null) setSel({ area: 'board', uid: frame.selectedUid }); }, [frame.revision]);

  const pieces = visiblePieces(own);
  const all = [...pieces.hand, ...pieces.temp, ...pieces.board];
  const shopSlots = list(own.shop?.slots);
  // a slot the device could not identify has no uid: shown, never selected or acted on
  const selected = sel && sel.area !== 'shop' && Number.isSafeInteger(sel.uid) ? all.find((p) => p.uid === sel.uid) || null : null;
  const selectedUid = selected?.uid ?? null;
  const canMove = frame.manualLayout && !locked && selected && selected.kind !== 'item' && (sel.area === 'board' || sel.area === 'hand');
  const offer = sel?.area === 'shop' ? shopSlots[sel.slot] : null;
  const allowed = (action) => !locked && !resolveAction(frame, action).error;
  const act = (action) => { if (allowed(action)) { actHarness(action); reset(); } };
  const legal = (pred) => frame.legalActions.find((a) => pred(a.command) && (!frame.makeRoom || a.command.name === 'sell'));
  const used = new Set();
  const use = (a) => { if (a) used.add(a.id); return a; };
  const choose = (a, label) => (a ? html`<${Button} size="sm" variant="primary" disabled=${locked} data-action=${a.id}
    onClick=${() => act({ type: 'select', actionId: a.id })}>${label}<//>` : null);

  const equip = (target) => {
    const item = pieces.temp.find((p) => p.uid === itemUid);
    const rec = pieceRecord(d, item);
    const slots = record(d, 'chess', target.id)?.equipSlotNum || d?.config?.economy?.equipPerChess || 2;
    if (list(target.items).length >= slots && !String(rec?.kind || '').startsWith('consume_on_equip')) setReplace({ itemUid, targetUid: target.uid });
    else act({ type: 'equip', itemUid, targetUid: target.uid });
  };
  const onPiece = (area) => (piece) => {
    if (!Number.isSafeInteger(piece.uid)) return;
    if (itemUid !== null && piece.kind === 'chess' && area !== 'temp') { equip(piece); return; }
    reset(); setSel({ area, uid: piece.uid });
  };
  const onTile = (row, col) => {
    if (canMove && !pieces.board.some((p) => p.row === row && p.col === col && !Number.isSafeInteger(p.uid)) && Object.hasOwn(own.deployTiles || {}, `${row},${col}`)) setTile({ row, col });
  };
  const onHandSlot = (idx, piece) => {
    if (piece) onPiece('hand')(piece);
    else if (selected) act({ type: 'move', uid: selected.uid, to: { area: 'hand', idx } });
  };

  const sell = selected ? use(legal((c) => c.name === 'sell' && c.uid === selected.uid)) : null;
  const boss = match.bossId ? named(d, 'bosses', match.bossId) : null;
  const hiddenBoss = match.hiddenBossId ? named(d, 'bosses', match.hiddenBossId) : null;

  const shopCards = shopSlots.map((s, i) => {
    if (!s) return null;
    const buy = use(legal((c) => c.name === 'buy' && c.slot === i));
    return html`<div class=${['hz-card', s.sold && 'is-sold'].filter(Boolean).join(' ')} key=${i}>
      <button type="button" class="hz-face" onClick=${() => { reset(); setSel({ area: 'shop', slot: i }); }}>
        <${Face} d=${d} piece=${s} /><span>${pieceName(d, s)}</span><small>${s.sold ? t('已售出') : t('价格 {n}', { n: known(s.price) })}</small>
      </button>
      ${choose(buy, t('购买'))}
    </div>`;
  });
  const rewards = list(own.shop?.rewardOffer?.slots).map((s, i) => {
    if (!s) return null;
    const take = use(legal((c) => c.name === 'reward' && c.slot === i));
    return html`<div class=${['hz-card', s.sold && 'is-sold'].filter(Boolean).join(' ')} key=${i}>
      <span class="hz-face"><${Face} d=${d} piece=${s} /><span>${pieceName(d, s)}</span></span>${choose(take, t('领取'))}
    </div>`;
  });
  const cards = list(match.sp?.cards).map((c, i) => {
    if (!c) return null;
    const pick = use(legal((cmd) => cmd.name === 'card' && cmd.slot === i));
    const tactic = !c.enemyKey && record(d, 'tactics', c.effectId || c.id);
    const label = c.enemyKey ? named(d, 'enemies', c.enemyKey) : tactic?.name || named(d, 'tactics', c.effectId || c.id);
    return html`<div class=${['hz-card', tactic && 'hz-tactic', c.soldOut && 'is-sold'].filter(Boolean).join(' ')} key=${i}>
      <span class="hz-face"><span>${label}</span>${tactic?.desc ? html`<small>${tactic.desc}</small>` : null}<small>${[c.tier && t('{n} 阶', { n: c.tier }), c.coin != null && t('赏金 {n}', { n: c.coin }), c.count > 1 && `×${c.count}`].filter(Boolean).join(' · ')}</small></span>
      ${choose(pick, t('选择'))}
    </div>`;
  });
  const rest = frame.legalActions.filter((a) => !used.has(a.id) && a.command.name !== 'sell' && (!frame.makeRoom || a.command.name === 'sell'));

  return html`<div class="hz-body">
    <div class="hz-row hz-stats">
      <span>${t('回合')} <b>${known(frame.round)}</b></span><span>${t('资金')} <b>${known(own.funds)}</b></span>
      <span>LP <b>${known(own.lp)}</b></span><span>${t('部署')} <b>${known(own.deployCount)}/${known(own.deployCap)}</b></span>
      <span>${t('商店等级')} <b>${known(own.shop?.level)}</b></span>
      <span>${t('指挥官')} <b>${own.bandId ? named(d, 'bands', own.bandId) : t('未知')}</b></span>
      <span>${t('难度')} <b>${known(config.difficulty)}</b></span>
      ${boss ? html`<span>${t('首领')} <b>${boss}</b></span>` : null}
      ${hiddenBoss ? html`<span>${t('隐秘首领')} <b>${hiddenBoss}</b></span>` : null}
    </div>
    ${frame.makeRoom ? html`<p class="hz-warn" role="alert">${t('免费招募被拒：请先出售或移动干员腾出位置')}</p>` : null}
    <div class="hz-row">${list(own.bonds).filter((b) => b?.bondId).map((b) => html`<span key=${b.bondId} class=${['hz-bond', b.active && 'is-active'].filter(Boolean).join(' ')}>
      ${named(d, 'bonds', b.bondId)} ${b.count ?? '?'}${b.layers ? ` · ${t('{n} 层', { n: b.layers })}` : ''}</span>`)}</div>
    ${list(match.factions).length ? html`<div class="hz-row"><span>${t('敌方阵营')}</span>${list(match.factions).map((f, i) => {
      const id = typeof f === 'string' ? f : f?.id;
      return html`<span class="hz-bond" key=${i}>${record(d, 'factions', id)?.name || f?.name || id || t('未知')}</span>`;
    })}</div>` : null}
    <${Panel} title=${t('敌情')}><${Enemies} d=${d} own=${own} /><//>
    <${Panel} title=${t('战场')}><${Field} d=${d} frame=${frame} field=${field} selected=${selectedUid} moving=${moving && canMove} tile=${tile} onTile=${onTile} onPiece=${onPiece('board')} /><//>
    <${Panel} title=${t('手牌')}>
      <div class="hz-slots">${Array.from({ length: HAND_SLOTS }, (_, i) => {
        const p = list(own.hand)[i];
        return html`<button type="button" key=${i} data-hand=${i} class=${['hz-slot', p && p.uid === selectedUid && 'is-selected'].filter(Boolean).join(' ')}
          onClick=${() => onHandSlot(i, p)}>${p ? html`<${Face} d=${d} piece=${p} /><small>${pieceName(d, p)}</small>` : null}</button>`;
      })}</div>
      <p class="hz-note">${t('装备栏')}</p>
      <div class="hz-slots">${Array.from({ length: TEMP_SLOTS }, (_, i) => {
        const p = list(own.temp)[i];
        return html`<button type="button" key=${i} data-temp=${i} class=${['hz-slot', p && (p.uid === selectedUid || p.uid === itemUid) && 'is-selected'].filter(Boolean).join(' ')}
          onClick=${() => p && onPiece('temp')(p)}>${p ? html`<${Face} d=${d} piece=${p} /><small>${pieceName(d, p)}</small>` : null}</button>`;
      })}</div>
    <//>
    ${selected || offer ? html`<${Panel} title=${t('详情')}>
      <${Details} d=${d} piece=${selected || offer} price=${offer?.price} />
      <div class="hz-row">
        ${canMove ? html`<${Button} size="sm" active=${moving} data-move=${selected.uid}
          onClick=${() => { setMoving(!moving); setTile(null); }}>${t('移动')}<//>` : null}
        ${choose(sell, t('出售'))}
        ${selected?.kind === 'item' && frame.manualLayout && sel.area === 'temp' ? html`
          <${Button} size="sm" disabled=${locked || frame.makeRoom} active=${itemUid === selected.uid} onClick=${() => setItem(selected.uid)}>${t('装备给干员')}<//>
          <${Button} size="sm" variant="danger" disabled=${!allowed({ type: 'destroy', uid: selected.uid })} onClick=${() => act({ type: 'destroy', uid: selected.uid })}>${t('销毁')}<//>` : null}
        <${Button} size="sm" onClick=${reset}>${t('取消')}<//>
      </div>
      ${itemUid !== null ? html`<p class="hz-note">${t('请点击手牌或战场上的干员')}</p>` : null}
      ${canMove ? html`<p class="hz-note">${moving ? t('点原格转向，点其他干员换位，点空格移动') : t('点击可部署格移动；场上干员可点击空手牌位撤回')}</p>` : null}
    <//>` : null}
    ${tile && selected ? html`<div class="hz-row hz-pick"><span>${t('选择朝向')}</span>
      ${HARNESS_DIRS.map((shown) => {
        const mirrored = field === 'bossR';
        return html`<${Button} key=${shown} size="sm" data-dir=${shown} disabled=${locked}
          onClick=${() => act({ type: 'move', uid: selected.uid, to: { area: 'board', ...tile }, dir: mirrored ? mirrorDir(shown) : shown })}>${ARROW[shown]}<//>`;
      })}
      <${Button} size="sm" onClick=${() => { setTile(null); setMoving(false); }}>${t('取消')}<//></div>` : null}
    ${replace ? html`<div class="hz-row hz-pick"><span>${t('装备已满，请选择要替换的槽位')}</span>
      ${list(all.find((p) => p.uid === replace.targetUid)?.items).map((entry, i, items) => {
        const id = typeof entry === 'string' ? entry : entry?.id;
        const name = record(d, 'items', id)?.name;
        const ambiguous = !name || items.filter((x) => record(d, 'items', typeof x === 'string' ? x : x?.id)?.name === name).length > 1;
        return html`<${Button} key=${i} size="sm" disabled=${locked || ambiguous} onClick=${() => act({ type: 'equip', ...replace, replaceSlot: i })}>${i + 1}. ${name || t('未知')}<//>`;
      })}
      <${Button} size="sm" disabled=${locked} onClick=${() => act({ type: 'equip', ...replace })}>${t('直接消耗，不替换')}<//>
      <${Button} size="sm" onClick=${() => setReplace(null)}>${t('取消')}<//></div>` : null}
    ${cards.some(Boolean) ? html`<${Panel} title=${t('机变')}><div class="hz-row">${cards}</div><//>` : null}
    ${rewards.some(Boolean) ? html`<${Panel} title=${t('奖励')}><div class="hz-row">${rewards}</div><//>` : null}
    <${Panel} title=${t('商店')}>${shopCards.some(Boolean) ? html`<div class="hz-row">${shopCards}</div>` : html`<p class="hz-note">${t('商店未知')}</p>`}<//>
    <div class="hz-row hz-actions">
      ${rest.map((a) => {
        const price = a.command.name === 'refresh' ? own.shop?.refreshPrice : a.command.name === 'level' ? own.shop?.upgradePrice : null;
        return html`<${Button} key=${a.id} size="sm" disabled=${locked} data-action=${a.id}
          onClick=${() => act({ type: 'select', actionId: a.id })}>${commandLabel(d, a, frame.state)}${price != null ? ` (${price})` : ''}<//>`;
      })}
      ${frame.manualLayout && !frame.makeRoom && !frame.legalActions.some((a) => a.command.name === 'ready')
        ? html`<${Button} size="sm" variant="primary" disabled=${locked} onClick=${() => act({ type: 'ready' })}>${t('就绪（保留布阵）')}<//>` : null}
    </div>
  </div>`;
}

export function HarnessScreen() {
  const h = useStore((s) => s.harness);
  const d = useHarnessData();
  useData('assets');
  if (!h) return null;
  const status = { idle: t('空闲'), starting: t('开局中'), waiting: t('等待真机'), ended: t('已结束') };
  return html`<main class="screen harness">
    <header class="hz-head">
      <h1>${t('真机房间')} ${h.code}</h1>
      <span>${status[h.status] || ''}</span>
      ${h.frame ? html`<span>${t('局面 {n}', { n: h.frame.revision })}</span>` : null}
      <${Button} size="sm" variant="danger" onClick=${leaveHarness}>${t('结束控制')}<//>
    </header>
    <p class="hz-status" role="status">${h.pending !== null ? t('操作发送中…')
      : h.accepted ? t('已交给真机，等待新局面') : h.error === null ? '' : h.error ? t('操作未被接受：{reason}', { reason: h.error }) : t('操作无效或局面已过期')}</p>
    ${h.frame ? html`<${Room} h=${h} d=${d} />` : html`<p class="hz-wait">${t('等待真机')}</p>`}
  </main>`;
}
