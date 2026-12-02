// Actual December 2 records and room loadouts, including the operator that displaced a launch shop ID.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadData } from '../../server/data.js';
import { DataSource } from '../../server/sim/simdata.js';
import { setGameData } from '../../server/sim/content/support/index.js';
import { enemyRec, makeBattle } from '../helpers/battleHarness.js';

const data = loadData(fileURLToPath(new URL('../../data/versions/act3autochess-v3_1_1', import.meta.url)));
before(() => setGameData(data));
after(() => setGameData(null));

function field(selection) {
  const h = makeBattle({ data: new DataSource(data), autoFinish: false,
    units: [{ uid: 1, row: 9, col: 5, ...selection }] });
  h.step();
  return h;
}

function enemy(h, col = 6) {
  return h.b.spawnEnemy('dummy', { pos: [9, col], def: enemyRec({ hp: 1e6, speed: 0, atk: 0, res: 0, def: 0 }) });
}

function activate(u) {
  u.skill.gainSp(999, 'test');
  assert.ok(u.skill.activate('test'));
}

test('镜匠 absorbs part of physical damage as 狂躁 and bursts on the enemy side with increasing damage', () => {
  const h = field({ chessId: 'chess_char_1_20_a', skillIndex: 1 });
  const u = h.unit(1), foe = enemy(h);
  assert.equal(u.skill.id, 'skchr_caledo_2');
  activate(u);
  const hp = u.s.maxHp;
  h.b.dealDamage({ source: foe, target: u, amount: u.s.def + 1000, type: 'phys', canDodge: false });
  assert.ok(Math.abs(hp - u.hp - 700) < 1e-6, `hp=${hp} now=${u.hp} gauge=${u.elem.rampage}`);
  assert.ok(Math.abs(u.elem.rampage - 150) < 1e-6);
  h.b.dealElementDamage({ source: u, target: foe, amount: foe.gaugeMax, element: 'rampage' });
  assert.ok(foe.findBuff('rampageBurst'));
  const ticks = [];
  h.b.on('damaged', c => { if (c.target === foe && c.dmg.tags.includes('rampage')) ticks.push(c.amount); });
  h.run(2.1);
  assert.deepEqual(ticks, [290, 420]);
  assert.deepEqual(h.b.errors, []);
});

test('截云 resolves by charId, gets her first-deployment talent and reads her selected skill', () => {
  const h = field({ chessId: 'chess_char_2_24_a', skillIndex: 0 });
  const u = h.unit(1);
  assert.equal(u.skill.id, 'skchr_bdhkgt_1');
  assert.ok(u.findBuff('bdhkgt:first'));
  const atk = u.s.atk, speed = u.s.aspd;
  activate(u);
  assert.ok(u.s.atk > atk);
  assert.equal(u.s.aspd, speed + 20);
  assert.deepEqual(h.b.errors, []);
});

test('莫菲丝 in an owned slot summons on a kill and redirects damage to 卡尔顿 during S3', () => {
  const h = field({ diy: { slot: 6, charId: 'char_4152_morphs', skillIndex: 2 } });
  const u = h.unit(1);
  assert.equal(u.skill.id, 'skchr_morphs_3');
  h.b.kill(enemy(h), null);
  assert.equal(u.mem.morphsGhosts.length, 1);
  activate(u);
  assert.equal(u.mem.morphsGhosts.length, 5);
  const hp = u.hp, total = () => u.mem.morphsGhosts.reduce((n, g) => n + g.hp, 0), before = total();
  h.b.dealDamage({ source: null, target: u, amount: u.s.def + 100, type: 'phys', canDodge: false });
  assert.ok(Math.abs(hp - u.hp - 10) < 1e-6);
  assert.ok(Math.abs(before - total() - 90) < 1e-6);
  assert.deepEqual(h.b.errors, []);
});

test('莫菲丝 S2 turns sleep into a nightmare and wakes the target after half its maximum HP in damage', () => {
  const h = field({ diy: { slot: 6, charId: 'char_4152_morphs', skillIndex: 1 } });
  const u = h.unit(1), foe = enemy(h);
  activate(u);
  h.b.applyStatus(foe, 'sleep', { duration: 10, source: u });
  assert.ok(foe.findBuff('morphs:nightmare'));
  assert.equal(u.mem.morphsGhosts.length, 1);
  h.b.dealDamage({ target: foe, amount: foe.s.maxHp / 2, type: 'true' });
  assert.ok(!foe.findBuff('morphs:nightmare'));
  const hp = foe.hp;
  h.step();
  assert.ok(foe.hp < hp);
  assert.deepEqual(h.b.errors, []);
});

test('a deploying operator knocks out the S3 卡尔顿 on the destination tile', () => {
  const h = makeBattle({ data: new DataSource(data), autoFinish: false, units: [
    { uid: 1, row: 9, col: 5, diy: { slot: 6, charId: 'char_4152_morphs', skillIndex: 2 } },
    { uid: 2, row: 9, col: 3, chessId: 'chess_char_1_20_a' },
  ] });
  h.step();
  const u = h.unit(1), other = h.unit(2);
  activate(u);
  const ghost = u.mem.morphsGhosts[0];
  h.b.kill(other);
  assert.ok(h.b.redeploy(other, { tile: [ghost.tileR, ghost.tileC] }));
  assert.equal(ghost.alive, false);
  assert.deepEqual([other.tileR, other.tileC], [ghost.tileR, ghost.tileC]);
});

for (const [form, gain] of [['a', 1], ['b', 2]]) {
  test(`冻河 ${form} grants layers on each in-range defeat, with separate bond caps`, () => {
    const active = { count: 3, active: true, tier: 1, layers: 0 };
    const h = makeBattle({ data: new DataSource(data), autoFinish: false,
      units: [{ chessId: 'chess_char_5_25_' + form, row: 9, col: 5 }],
      bonds: { ursusShip: { ...active }, swiftShip: { ...active } } });
    h.step();
    h.b.kill(enemy(h, 0));
    for (let kills = 0; kills <= 17; kills++) {
      if (kills) h.b.kill(enemy(h));
      const gains = h.result().perPlayer.p1.layerGains;
      assert.equal(gains.ursusShip || 0, Math.min(kills, 16) * gain);
      assert.equal(gains.swiftShip || 0, Math.min(kills, 8) * gain);
    }
  });
}

test('莫菲丝 S1 deals its arts damage to a sleeping enemy in range', () => {
  const h = field({ diy: { slot: 6, charId: 'char_4152_morphs', skillIndex: 0 } });
  const u = h.unit(1), foe = enemy(h);
  h.step();
  h.b.applyStatus(foe, 'sleep', { duration: 10, source: u });
  const hp = foe.hp;
  u.skill.gainSp(999, 'test');
  assert.ok(h.runUntil(() => foe.hp < hp, 2), 'S1 casts when the only target is asleep');
  assert.ok(foe.findBuff('sleep'));
});
