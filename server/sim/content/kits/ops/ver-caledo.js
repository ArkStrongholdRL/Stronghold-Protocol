// 镜匠 (char_4169_caledo), 规程 V3_1_1. Both forms read their resolved skill, talent and module.
import { canTargetEnemy } from '../../../targeting.js';
import { num, talentBb, traitBb, up } from '../shared/tier1.js';
import { kitSkills } from '../shared/version.js';

const S1 = 'skchr_caledo_1';
const S2 = 'skchr_caledo_2';

function caledo(_bb, chess, def) {
  const talent = talentBb(chess);
  const moduleScale = num(traitBb(chess).ep_damage_scale, 1);
  const { skills, skill } = kitSkills(chess, def, (id, rec, bb) => {
    const ratio = id === S1 ? bb.ep_damage_ratio : bb['attack@ep_damage_ratio'];
    const attack = {
      onHit({ battle, unit, target }) {
        battle.dealElementDamage({ source: unit, target, element: 'rampage', amount: unit.s.atk * ratio });
      },
    };
    if (id === S1) return { kind: 'instant', attack: { ...attack, atkScale: bb.atk_scale } };
    return {
      kind: 'duration', duration: rec.duration, attack, mods: { atkPct: bb.atk, hpPct: bb.max_hp },
      onStart({ battle, unit }) {
        battle.addBuff(unit, { key: 'caledo:mirror', injury(event) {
          if (event.type !== 'phys' && event.type !== 'arts') return;
          const incoming = event.amount;
          event.amount *= 1 - bb.damage_resistance;
          event.defer(() => battle.dealElementDamage({ source: event.source, target: unit,
            element: 'rampage', amount: incoming * bb.ep_damage_ratio }));
        } });
      },
      onEnd({ battle, unit }) { battle.removeBuff(unit, 'caledo:mirror'); },
    };
  });
  return { skills, skill, install(battle, unit) {
    battle.on('beforeAttack', (ctx) => {
      if (ctx.attacker !== unit || !(unit.skill?.pending && unit.skill.id === S1 || unit.skill?.active && unit.skill.id === S2)) return;
      const blocked = unit.blocking.filter(e => canTargetEnemy(unit, e, ctx.profile));
      if (blocked.length) ctx.targets = blocked;
    }, { owner: unit });
    if (moduleScale !== 1) battle.on('elementHit', ({ source, target, dmg }) => {
      if (source === unit && target.side === 'enemy' && unit.blocking.length) dmg.mul *= moduleScale;
    }, { owner: unit });
    battle.every(1, () => {
      if (!up(unit) || !unit.s.flags.burstLock) return;
      const ratio = unit.findBuff('rampageBurst') ? talent.hp_ratio_2 : talent.hp_ratio_1;
      battle.heal(unit, unit, unit.s.maxHp * ratio);
    }, { owner: unit });
  } };
}

export default { char_4169_caledo: caledo };
