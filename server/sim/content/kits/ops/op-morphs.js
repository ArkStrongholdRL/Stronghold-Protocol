// 莫菲丝 (char_4152_morphs). PRTS 莫菲丝 skill notes and the resolved backup form's blackboards.
import { reserveTransfer } from '../../../attack.js';
import { bodyInRange } from '../../../body.js';
import { COLS } from '../../../constants.js';
import { absoluteRangeKeys, aggroCmp } from '../../../targeting.js';
import { skillBbOf, talentBb, traitBb, up } from '../shared/tier1.js';
import { kitSkills } from '../shared/version.js';

const TOKEN = 'token_10073_morphs_ghost';
const S1 = 'skchr_morphs_1';
const S2 = 'skchr_morphs_2';
const S3 = 'skchr_morphs_3';
const liveGhosts = unit => unit.mem.morphsGhosts.filter(up);
const ownKeys = unit => new Set(absoluteRangeKeys(unit.liveRangeGrid ?? unit.rangeGrid, unit.tileR, unit.tileC, unit.dir, 0));
const casting = (unit, id) => unit.skill?.active && unit.skill.id === id;
const arts = (battle, unit, target, scale, tag) => battle.dealDamage({ source: unit, target, type: 'arts',
  amount: unit.s.atk * scale, isSkill: true, ignoreSleep: tag === S1 || tag === S3, tags: [tag] });

function morphs(_bb, chess, def) {
  const summon = talentBb(chess, 0), waltz = talentBb(chess, 1);
  const b1 = skillBbOf(chess, S1), b2 = skillBbOf(chess, S2), b3 = skillBbOf(chess, S3);
  const traitScale = traitBb(chess).atk_scale ?? 1;

  function spawn(battle, unit, at) {
    if (!up(unit)) return;
    const ghosts = liveGhosts(unit);
    const extra = casting(unit, S2) ? b2['talent@skill_token_cnt_add'] : casting(unit, S3) ? b3['talent@skill_token_cnt_add'] : 0;
    const free = (r, c) => battle.grid.inRect(r, c) && battle.grid.canStand(r, c, { ranged: false }) && !battle.isReservedTile(r, c);
    if (ghosts.length < summon.max_token_cnt + extra) {
      let tile = at && free(...at) ? at : null;
      if (!tile) {
        const candidates = [...ownKeys(unit)].map(k => [Math.floor(k / COLS), k % COLS]).filter(([r, c]) => free(r, c));
        if (candidates.length) tile = battle.rng.pick(candidates);
      }
      if (tile) {
        const ghost = battle.spawnToken(unit, TOKEN, tile[0], tile[1], { anySource: true });
        if (ghost) {
          ghost.mem.yieldsToOperator = unit.skill?.id === S3;
          unit.mem.morphsGhosts = [...ghosts, ghost];
          return;
        }
      }
    }
    // [ASSUMED] Choose uniformly among unstacked ghosts when there is no free tile.
    const candidates = ghosts.filter(g => !g.findBuff('morphs:stack'));
    if (candidates.length) battle.addBuff(battle.rng.pick(candidates), { key: 'morphs:stack', mods: { blockCnt: summon.block_cnt } });
  }

  function ghostDown(battle, unit, ghost, guaranteed) {
    if (unit.skill?.id === S1) unit.mem.morphsStars = Math.min(b1.max_stack_cnt, unit.mem.morphsStars + 1);
    const near = battle.foesInRadius(ghost.x, ghost.y, waltz.range_radius, true);
    if (near.length) {
      const foe = battle.rng.pick(near);
      battle.addBuff(foe, { key: 'morphs:waltz:' + unit.id, duration: waltz.damage_duration,
        interval: waltz.interval, refresh: 'replace', onTick: () => arts(battle, unit, foe, waltz.damage_scale, 'morphs:waltz') });
    }
    if (guaranteed || battle.rng.chance(summon.spawn_prob)) battle.after(0, () => spawn(battle, unit), { owner: unit });
    if (casting(unit, S3) && battle.rng.chance(b3['talent@skill_spawn_prob'])) battle.after(0, () => spawn(battle, unit), { owner: unit });
  }

  const { skills, skill } = kitSkills(chess, def, (id, rec, bb) => {
    if (id === S1) return { kind: 'charges', onStart({ battle, unit }) {
      const scale = bb.base_atk_scale * (1 + unit.mem.morphsStars * bb.extra_atk_scale);
      unit.mem.morphsStars = 0;
      const keys = ownKeys(unit);
      for (const foe of battle.enemiesInKeys([...keys], unit, { canHitFly: true, hitSleep: true })) arts(battle, unit, foe, scale, S1);
      for (const ghost of liveGhosts(unit)) if (keys.has(ghost.tileR * COLS + ghost.tileC)) arts(battle, unit, ghost, scale, S1);
    } };
    if (id === S2) return { kind: 'duration', duration: rec.duration,
      mods: { atkPct: bb.atk, aspd: bb.attack_speed }, targeting: { maxTargets: bb['attack@max_target'] } };
    return { kind: 'duration', duration: rec.duration, mods: { atkPct: bb.atk },
      targeting: { rangeGrid: rec.rangeGrid, maxTargets: bb['attack@max_target'], hitSleep: true },
      onStart({ battle, unit }) {
        unit.profile.hitSleep = true;
        for (let i = 0; i < bb.spawn_cnt_start; i++) spawn(battle, unit);
      },
      onEnd({ unit }) { unit.profile.hitSleep = false; },
      attack: { atkScale: bb['attack@atk_scale'], onHit({ battle, unit, target, x, y }) {
        for (const other of [...battle.foesInRadius(x, y, 1.5, true), ...liveGhosts(unit)]) {
          const dx = other.x - x, dy = other.y - y;
          if (other === target || dx * dx + dy * dy > 2.25) continue;
          arts(battle, unit, other, bb['attack@splash_atk_scale'], S3);
        }
      } },
    };
  });

  return { skills, skill, install(battle, unit) {
    if (unit.skill?.id === S1) {
      const sleeping = { canHitFly: true, hitSleep: true, skipEnemy: foe => !foe.s.flags.sleep };
      unit.skill.addTriggerRange(() => [{ keys: [...ownKeys(unit)], profile: sleeping }]);
    }
    unit.mem.morphsStars = 0;
    unit.mem.morphsGhosts = [];
    const marks = new WeakMap(), dreams = new Map();
    const mine = ghost => ghost?.ownerUnit === unit && ghost.defId === TOKEN;
    battle.on('fatal', ctx => {
      if (!mine(ctx.unit) || !ctx.unit.findBuff('morphs:stack') || ctx.prevented) return;
      battle.removeBuff(ctx.unit, 'morphs:stack');
      ctx.prevented = true;
      ctx.unit.hp = ctx.unit.s.maxHp;
      ghostDown(battle, unit, ctx.unit, ctx.source === unit);
    }, { owner: unit });
    battle.on('death', ({ unit: dead, reason, killer }) => {
      if (dead === unit) {
        for (const ghost of liveGhosts(unit)) battle.retreat(ghost, { reason: 'expired', permanent: true });
        dreams.clear();
        unit.mem.morphsStars = 0;
      } else if (reason === 'killed' && up(unit)) {
        if (mine(dead)) ghostDown(battle, unit, dead, killer === unit);
        else if (dead.side === 'enemy' && bodyInRange(dead, ownKeys(unit))) spawn(battle, unit, [Math.round(dead.y), Math.round(dead.x)]);
      }
    }, { owner: unit });
    battle.on('hit', ({ source, target, dmg }) => {
      if (source !== unit || target.side !== 'enemy') return;
      dmg.resIgnoreFlat += (marks.get(target) ?? 0) * waltz.pen_per_stack;
      if (mine(target.blockedBy)) dmg.amount *= traitScale;
    }, { owner: unit });
    battle.on('damaged', ({ source, target, dmg, amount }) => {
      if (target.side !== 'enemy' || !(amount > 0)) return;
      const dream = dreams.get(target);
      if (dream && target.findBuff('morphs:nightmare')) {
        dream.damage += target.s.flags.hitCount ? 1 : amount;
        if (dream.damage >= dream.cap) battle.removeBuff(target, 'morphs:nightmare');
      }
      if (mine(source) || (source === unit && dmg.tags.includes('morphs:waltz'))) {
        marks.set(target, Math.min(waltz['morphs_t_2[penetrate].max_stack_cnt'], (marks.get(target) ?? 0) + 1));
      }
      if ((mine(source) || source === unit) && casting(unit, S2) && battle.rng.chance(b2['attack@sleep_prob'])) {
        battle.applyStatus(target, 'sleep', { source: unit, duration: b2['attack@sleep'] });
      }
    }, { owner: unit });
    function nightmare(foe) {
      const sleep = foe.findBuff('sleep');
      if (!sleep || !casting(unit, S2)) return;
      const fresh = !dreams.has(foe);
      const duration = sleep.timeLeft;
      battle.removeBuff(foe, 'sleep');
      battle.addBuff(foe, { key: 'morphs:nightmare', flags: { stun: true }, duration, refresh: 'extend' });
      if (fresh) dreams.set(foe, { damage: 0, cap: foe.s.maxHp * 0.5, atk: unit.s.atk });
      if (fresh) spawn(battle, unit, [Math.round(foe.y), Math.round(foe.x)]);
    }
    battle.on('statusApplied', ({ status, target }) => {
      if (status === 'sleep' && target.side === 'enemy') nightmare(target);
    }, { owner: unit });
    battle.on('skillStart', ({ unit: caster }) => {
      if (caster === unit && casting(unit, S2)) for (const foe of battle.enemies) nightmare(foe);
    }, { owner: unit });
    battle.on('beforeAttack', ctx => {
      if (ctx.attacker !== unit || !casting(unit, S2) || !dreams.size) return;
      const priority = battle.enemiesInKeys(unit.rangeKeys, unit, ctx.profile).filter(e => dreams.has(e));
      ctx.targets = [...new Set([...priority, ...ctx.targets])].slice(0, b2['attack@max_target']);
    }, { owner: unit });
    battle.on('tick', () => {
      if (!up(unit)) return;
      const keys = [...new Set(liveGhosts(unit).flatMap(g => g.blocking.map(e => Math.round(e.y) * COLS + Math.round(e.x))))].sort((a, b) => a - b);
      const previous = unit.extraRangeKeys ?? [];
      if (keys.length !== previous.length || keys.some((k, i) => k !== previous[i])) battle.setExtraRange(unit, keys);
      for (const [foe, dream] of dreams) {
        if (casting(unit, S2)) dream.atk = unit.s.atk;
        if (foe.alive && foe.findBuff('morphs:nightmare')) continue;
        dreams.delete(foe);
        if (foe.alive) for (const other of battle.foesInRadius(foe.x, foe.y, 1.5, true)) battle.dealDamage({
          source: unit, target: other, amount: dream.atk * b2['attack@wake_atk_scale'], type: 'arts', isSkill: true, tags: [S2],
        });
      }
    }, { owner: unit });
    battle.on('hpDamage', ctx => {
      if (ctx.target !== unit || !casting(unit, S3) || !['phys', 'arts'].includes(ctx.dmg.type)) return;
      const ghost = liveGhosts(unit).sort((a, b) => a.hp - b.hp || aggroCmp(a, b))[0];
      if (ghost) reserveTransfer(ctx, b3.damage_morphs_resistance, 'transfer', (amount, tags) => {
        battle.dealHPLose({ source: null, credit: ctx.credit, target: ghost, amount, origin: ctx.dmg, tags });
      });
    }, { owner: unit, priority: -4000 });
  } };
}

export default { char_4152_morphs: morphs };
