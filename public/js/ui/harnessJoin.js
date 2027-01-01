// The lobby's entry to a Harness room (docs/HARNESS.md): room code and one-time pair code printed by ArkHarness. The
// pair code stays in this component: never in the URL, storage or logs.

import { useState } from '../../vendor/hooks.module.js';
import { html, Button, Modal } from './components.js';
import { toast, toastError } from './toasts.js';
import { joinHarness } from '../harness/session.js';
import { t } from '../../../shared/i18n.js';

export function HarnessEntry() {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [busy, setBusy] = useState(false);
  const close = () => { setOpen(false); setPairCode(''); };
  const ready = /^[A-Z]{4}$/.test(code) && /^[A-Za-z0-9_-]{22}$/.test(pairCode) && !busy;
  const submit = async (e) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    try {
      await joinHarness(code, pairCode);
      setPairCode('');
    } catch (err) {
      if (err?.code === 'ROOM_NOT_FOUND') toast(t('房号或配对码错误，或配对码已失效'), 'warn');
      else toastError(err);
    } finally {
      setBusy(false);
    }
  };
  return html`
    <button type="button" class="hz-entry" data-testid="harness-entry" onClick=${() => setOpen(true)}>${t('真机房间')}</button>
    <${Modal} open=${open} title=${t('真机房间')} onClose=${close} closeX=${true}>
      <form class="hz-join" onSubmit=${submit}>
        <p>${t('输入 ArkHarness 终端显示的房号和一次性配对码。配对后你的操作会在真机上执行。')}</p>
        <label>${t('房号')}<input name="hz-code" value=${code} maxlength="4" autocomplete="off" autocapitalize="characters"
          onInput=${(e) => setCode(e.currentTarget.value.toUpperCase().trim())} /></label>
        <label>${t('配对码')}<input name="hz-pair" value=${pairCode} maxlength="22" autocomplete="one-time-code" autocapitalize="off" spellcheck="false"
          onInput=${(e) => setPairCode(e.currentTarget.value.trim())} /></label>
        <${Button} type="submit" variant="primary" disabled=${!ready} loading=${busy}>${t('配对')}<//>
      </form>
    <//>`;
}
