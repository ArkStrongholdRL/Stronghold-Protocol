// The paired page's side of a Harness room (docs/HARNESS.md). The device state lives in store.harness only — never in
// store.match or store.room, so stats, rehearsal, the battle runner and match resume never see it. Nothing is queued or
// resent: losing the socket drops the session here, as the server does.

import { store } from '../store.js';
import { net, NetError } from '../net.js';
import { toast } from '../ui/toasts.js';
import { t } from '../../../shared/i18n.js';

const patch = (value) => { if (store.get().harness) store.patch('harness', value); };

function drop(message) {
  if (!store.get().harness) return;
  store.set({ harness: null });
  if (message) toast(message, 'warn');
}

const closedText = (reason) => ({
  ended: t('真机对局已结束'),
  disconnected: t('真机连接已断开'),
  shutdown: t('服务器正在关闭'),
}[reason] || t('真机房间已关闭'));

export function installHarness(connection = net) {
  connection.on('harness.joined', (m) => store.set({ harness: { code: m.code, status: m.status, frame: null, pending: null, accepted: false, error: null } }));
  connection.on('harness.frame', ({ t: _t, ...frame }) => patch({ frame, pending: null, accepted: false, error: null }));
  connection.on('harness.status', (m) => patch({ status: m.status }));
  connection.on('harness.result', (m) => {
    // a reply about an older revision never unlocks the current frame
    if (store.get().harness?.pending !== m.revision) return;
    patch({ pending: null, accepted: m.accepted, error: m.accepted ? null : m.error || '' });
  });
  connection.on('harness.closed', (m) => drop(closedText(m.reason)));
  connection.on('status', (snap) => {
    if (snap.status !== 'online' && snap.status !== 'handshaking') drop(t('连接中断，真机控制已结束。请重新配对。'));
  });
}

/** Pair with the room ArkHarness created. Never queued across a reconnect. */
export function joinHarness(code, pairCode) {
  if (net.status !== 'online') return Promise.reject(new NetError('OFFLINE'));
  return net.request('harness.join', { code, pairCode });
}

/** One explicit operator action on the current frame; the frame stays locked until its result or the next frame. */
export function actHarness(action) {
  const h = store.get().harness;
  if (!h?.frame || h.pending !== null || h.accepted) return;
  const { revision } = h.frame;
  patch({ pending: revision, error: null });
  // send(), not request(): an unsent frame must not be flushed after a reconnect
  if (!net.send('harness.act', { revision, action })) patch({ pending: null, error: t('未发送，当前未连接') });
}

export function leaveHarness() {
  net.send('harness.leave');
  store.set({ harness: null });
}
