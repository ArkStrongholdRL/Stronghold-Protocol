// public/js/ui/maintenance.js — the scheduled-maintenance strip (docs/MAINTENANCE.md), mounted once by main.js over
// every screen, laid out like the game's own notice line: a see-through band over a large NOTICE, the text running
// from right to left, the time and 停机维护 in blue. It shows what /healthz `maintenance` says (read by ui/buildGuard.js's checks and when the page comes
// back to the front), counts down on this page's own clock, and for the last minute turns those red and keeps the countdown at the end of the band. It cannot be closed
// and takes no pointer or touch events (css/components.css .maint-banner).

import { html, useTicker } from './components.js';
import { useStore } from '../store.js';
import { useDocClass } from './device.js';
import { t, tParts, N_ } from '../../../shared/i18n.js';

const DEFAULT_MESSAGE = N_('届时所有对局将中断，离线保留的对局也将失效，请提前结束对局。');
export const MAINTENANCE_URGENT_MS = 60_000;
/** A fresh reading this close to the one shown is the same countdown (request time jitter). */
const SAME_DEADLINE_MS = 2_000;
const RETURN_GAP_MS = 5_000;

/**
 * The state of a /healthz body: null, or the notice with its deadline on this page's clock. Returns `prev` itself when
 * nothing changed, so the caller can skip the store write.
 * @param {any} body
 * @param {{ scheduledAt: string, message: string, deadline: number } | null} [prev]
 */
export function maintenanceFromHealth(body, prev = null, now = Date.now()) {
  const m = body?.maintenance;
  if (!m || typeof m.scheduledAt !== 'string' || !Number.isFinite(m.remainingMs) || !Number.isFinite(Date.parse(m.scheduledAt))) return null;
  const next = { scheduledAt: m.scheduledAt, message: typeof m.message === 'string' ? m.message : '', deadline: now + Math.max(0, m.remainingMs) };
  const same = prev && prev.scheduledAt === next.scheduledAt && prev.message === next.message
    && Math.abs(prev.deadline - next.deadline) < SAME_DEADLINE_MS;
  return same ? prev : next;
}

/** The date and time in Beijing (UTC+8, no daylight saving), whatever the browser's zone is. */
export function beijingTime(iso) {
  const d = new Date(Date.parse(iso) + 8 * 3600_000);
  const p = (n) => String(n).padStart(2, '0');
  return { y: String(d.getUTCFullYear()), m: p(d.getUTCMonth() + 1), d: p(d.getUTCDate()), hm: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` };
}

/** `m:ss`, or `h:mm:ss` from an hour on; never negative. */
export function countdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const p = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h ? `${h}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
}

/** Call `fn` when the page comes back to the front (focus, shown tab, back/forward cache), at most once per 5 s. */
export function watchPageReturn(fn, win = globalThis) {
  let last = 0;
  const run = () => {
    if (win.document.visibilityState === 'hidden' || Date.now() - last < RETURN_GAP_MS) return;
    last = Date.now();
    fn();
  };
  win.addEventListener('focus', run);
  win.addEventListener('pageshow', run);
  win.document.addEventListener('visibilitychange', run);
}

export function MaintenanceBanner() {
  const notice = useStore((s) => s.maintenance);
  const left = notice ? notice.deadline - Date.now() : 0;
  useTicker(left > 0 ? 500 : 0);
  useDocClass('sp-maint', left > 0);
  if (!notice || left <= 0) return null;
  const urgent = left <= MAINTENANCE_URGENT_MS;
  const time = t('{y}年{m}月{d}日{hm}', beijingTime(notice.scheduledAt));
  const message = t(notice.message || DEFAULT_MESSAGE);
  // a constant speed whatever the length of the line
  const seconds = Math.max(14, Math.round((time.length + message.length + 30) * 0.28));
  return html`<div class=${`maint-banner${urgent ? ' maint-banner--urgent' : ''}`} data-testid="maintenance-banner" data-cover-keep>
    <div class="maint-banner__view" role="status">
      <span class="maint-banner__text" style=${{ animationDuration: `${seconds}s` }}>${tParts('服务器将于北京时间{time}进行{maintenance}，剩余{left}。', {
        time: html`<b>${time}</b>`,
        maintenance: html`<b>${t('停机维护')}</b>`,
        left: html`<b class="num">${countdown(left)}</b>`,
      })}${message}</span>
    </div>
    ${urgent ? html`<b class="maint-banner__pin num" aria-hidden="true">${countdown(left)}</b>` : null}
  </div>`;
}
