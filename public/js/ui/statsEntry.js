import { html } from './components.js';
import { data } from '../data.js';
import { createStore, useStore } from '../store.js';
import { deferredView, LoadingOverlay } from './deferredView.js';

// `version`: the version filter (null: the version the page shows; 'all': every record — DESIGN §35.23)
export const statsStore = createStore({ open: false, tab: 'overview', withModded: false, version: null });

/** Open the stats viewer (title screen / lobby / room entry points). */
export function openStats() {
  data.load('config');
  data.load('bands');
  data.load('bonds');
  data.load('assets');
  statsStore.set({ open: true, tab: 'overview' });
}
export const closeStats = () => statsStore.set({ open: false });
/**
 * Whether 统计数据 is open (the lobby's 成就统计 card reads the records again when it closes; main.js floats the room's
 * version vote above it, ui/versionVote.js CoveredVersionVote).
 */
export const useStatsOpen = () => useStore((s) => s.open, Object.is, statsStore);

const { Deferred: DeferredStats } = deferredView(() => import('../screens/stats.js').then(m => m.StatsScreen), LoadingOverlay);
const { Deferred: DeferredAchievements } = deferredView(() => import('../screens/stats.js').then(m => m.AchievementDialog), LoadingOverlay);

export function StatsHost() {
  const { open, tab } = useStore((s) => s, Object.is, statsStore);
  return open ? html`<${DeferredStats} tab=${tab} onClose=${closeStats} />` : null;
}

export { DeferredAchievements as AchievementDialog };
