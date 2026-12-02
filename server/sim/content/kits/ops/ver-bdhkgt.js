// 截云 (char_4078_bdhkgt). PRTS 截云: S2 stops on the third tile ahead, clamped to the board.
import { makeZone, statBuff, talentBb, traitBb } from '../shared/tier1.js';
import { kitSkills } from '../shared/version.js';

function bdhkgt(_bb, chess, def) {
  const { skills, skill } = kitSkills(chess, def, (id, rec, bb) => {
    if (id === 'skchr_bdhkgt_1') return {
      kind: 'duration', duration: rec.duration, mods: { atkPct: bb.atk, aspd: bb.attack_speed },
    };
    return {
      kind: 'duration', duration: rec.duration, attack: { noAttack: true },
      onStart({ battle, unit }) {
        const [dr, dc] = unit.fwd;
        const y = Math.max(battle.grid.rect.r0, Math.min(battle.grid.rect.r1, unit.tileR + dr * 3));
        const x = Math.max(battle.grid.rect.c0, Math.min(battle.grid.rect.c1, unit.tileC + dc * 3));
        const radius = bb.projectile_range;
        const distance = Math.abs(y - unit.tileR) + Math.abs(x - unit.tileC);
        battle.after(distance / 11, () => makeZone(battle, unit, {
          x, y, radius, duration: bb.projectile_delay_time, interval: bb.interval, skill: id,
          onPulse(b) {
            for (const e of b.foesInRadius(x, y, radius, true)) {
              b.addBuff(e, { key: 'bdhkgt:wheel', duration: bb.slow_down_duration,
                mods: { moveMul: 1 + bb.move_speed }, source: unit });
              b.dealDamage({ source: unit, target: e, amount: unit.s.atk * bb.atk_scale, type: 'phys', isSkill: true });
            }
          },
        }));
      },
    };
  });
  return { skills, skill, install(battle, unit) {
    statBuff(battle, unit, 'bdhkgt:module', { defIgnoreFlat: traitBb(chess).def_penetrate_fixed });
    // The first placement costs no DP. Its ATK buff ends when she leaves the field.
    let first = true;
    battle.on('deploy', ({ unit: deployed }) => {
      if (deployed !== unit || !first) return;
      first = false;
      battle.addBuff(unit, { key: 'bdhkgt:first', mods: { atkPct: talentBb(chess).atk } });
    }, { owner: unit });
  } };
}

export default { char_4078_bdhkgt: bdhkgt };
