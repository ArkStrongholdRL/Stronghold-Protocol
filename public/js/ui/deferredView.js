import { useEffect, useState } from '../../vendor/hooks.module.js';
import { html, Modal, Spinner } from './components.js';
import { t } from '../../../shared/i18n.js';

function LoadingScreen() {
  return html`<main class="screen crash" aria-busy="true"><${Spinner} label=${t('加载中')} /></main>`;
}

export function LoadingOverlay({ onClose, error }) {
  return html`<${Modal} open=${true} closeX onClose=${onClose} title=${error ? t('界面发生错误') : t('加载中')}>
    ${error ? null : html`<${Spinner} label=${t('加载中')} />`}
  <//>`;
}

/** Share the import across intent preloads and any mounted view. */
export function deferredView(load, Pending = LoadingScreen) {
  let screen = null;
  let pending;
  const warm = () => pending ??= load().then((component) => {
    screen = component;
    return screen;
  }, (error) => {
    pending = undefined;
    throw error;
  });
  function Deferred(props) {
    const [result, setResult] = useState(() => ({ screen }));
    useEffect(() => {
      if (result.screen) return undefined;
      let current = true;
      warm().then(
        (component) => { if (current) setResult({ screen: component }); },
        (error) => { if (current) setResult({ error }); },
      );
      return () => { current = false; };
    }, []);
    if (result.error && Pending === LoadingScreen) throw result.error;
    return result.screen
      ? html`<${result.screen} ...${props} />`
      : html`<${Pending} ...${props} error=${result.error} />`;
  }
  return { Deferred, warm };
}
