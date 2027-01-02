// Names and art ids for a real-device frame. The device plays the current 规程 season, which may be newer than any
// version this site ships: an id that is not found is shown as itself, marked unknown.

import { useEffect, useState } from '../../vendor/hooks.module.js';

const FILES = ['chess', 'items', 'enemies', 'bonds', 'bands', 'bosses', 'stages', 'tokens', 'config', 'factions', 'choices'];
const VERSION_DIR = '/data/versions/act3autochess-v3_1_1/';

let pending = null;

async function loadOne(name) {
  for (const dir of [VERSION_DIR, '/data/']) {
    const res = await fetch(`${dir}${name}.json`).catch(() => null);
    if (res?.ok) return res.json().catch(() => ({}));
  }
  return {};
}

const load = () => (pending ??= Promise.all(FILES.map(loadOne)).then((all) => {
  const tables = Object.fromEntries(FILES.map((n, i) => [n, all[i]]));
  const cards = tables.choices?.cards?.tactic;
  tables.tactics = Object.fromEntries((Array.isArray(cards) ? cards : [])
    .filter((card) => typeof card?.effectId === 'string').map((card) => [card.effectId, card]));
  return tables;
}));

/** The record `id` of table `name`, or null. */
export const record = (tables, name, id) => {
  const table = tables?.[name];
  return typeof id === 'string' && table && Object.hasOwn(table, id) ? table[id] : null;
};

export function useHarnessData() {
  const [tables, setTables] = useState(null);
  useEffect(() => { let live = true; load().then((d) => { if (live) setTables(d); }); return () => { live = false; }; }, []);
  return tables;
}
