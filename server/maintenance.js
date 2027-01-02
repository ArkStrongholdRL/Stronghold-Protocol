// server/maintenance.js — the scheduled-maintenance notice (docs/MAINTENANCE.md). A local JSON file
// (SP_MAINTENANCE_FILE) written by the operator or ops/site/deploy.mjs, re-read on a timer and reported by /healthz.
// Read-only here: nothing on the network can write it. A missing, malformed or past notice reads as none.

import fs from 'node:fs/promises';

export const MAINTENANCE_POLL_MS = 5_000;
const MAX_BYTES = 4096;
const MAX_MESSAGE = 200;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parse the file's text. The time must carry its offset, so the server's own time zone never matters.
 * @param {string} text
 * @returns {{ scheduledAt: string, at: number, message: string } | null}
 */
export function parseMaintenance(text) {
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object' || typeof raw.scheduledAt !== 'string' || !TIME_RE.test(raw.scheduledAt)) return null;
  const at = Date.parse(raw.scheduledAt);
  if (!Number.isFinite(at)) return null;
  if (raw.message != null && typeof raw.message !== 'string') return null;
  const message = (raw.message || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_MESSAGE);
  return { scheduledAt: raw.scheduledAt, at, message };
}

/**
 * Watch the notice file. Requests read the cached value only (`current()`), never the disk.
 * @param {{ file?: string | null, intervalMs?: number, now?: () => number, log?: { warn: Function } }} [o]
 */
export function createMaintenanceWatch({ file = null, intervalMs = MAINTENANCE_POLL_MS, now = Date.now, log = null } = {}) {
  let notice = null;
  let timer = null;
  let problem = '';

  const report = (next) => {
    if (next && next !== problem) log?.warn(`[maintenance] ${file}: ${next}`);
    problem = next;
  };

  async function refresh() {
    if (!file) return;
    try {
      const st = await fs.stat(file);
      if (!st.isFile() || st.size > MAX_BYTES) { notice = null; report('not a file of at most 4 KiB'); return; }
      notice = parseMaintenance(await fs.readFile(file, 'utf8'));
      report(notice ? '' : 'not a valid notice');
    } catch (e) {
      notice = null;
      report(e.code === 'ENOENT' ? '' : `unreadable (${e.code || e.message})`);
    }
  }

  return {
    refresh,
    async start() {
      if (!file || timer) return;
      await refresh();
      timer = setInterval(() => { void refresh(); }, intervalMs);
      timer.unref?.();
    },
    /** The notice still ahead of the clock, with the time left (a page's own clock may be wrong), or null. */
    current() {
      const t = now();
      return notice && notice.at > t
        ? { scheduledAt: notice.scheduledAt, message: notice.message, remainingMs: notice.at - t }
        : null;
    },
    close() { if (timer) clearInterval(timer); timer = null; },
  };
}
