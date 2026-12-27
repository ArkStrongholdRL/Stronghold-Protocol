import { html } from './components.js';
import { data } from '../data.js';
import { createStore, useStore } from '../store.js';
import { t } from '../../../shared/i18n.js';
import { deferredView, LoadingOverlay } from './deferredView.js';

const screenStore = createStore({ open: false });

/** Open the theme screen (the lobby's 更换主题, 设置 → 界面主题). */
export function openThemeScreen() {
  data.load('local');
  data.load('assets');
  screenStore.set({ open: true });
}
export const closeThemeScreen = () => screenStore.set({ open: false });
/** Whether the theme screen is open. */
export const useThemeScreenOpen = () => useStore((s) => s.open, Object.is, screenStore);

/** Mounted once by main.js: the screen while it is open. */
export function ThemeScreenHost() {
  const open = useThemeScreenOpen();
  return open ? html`<${DeferredTheme} onClose=${closeThemeScreen} />` : null;
}

const { Deferred: DeferredTheme } = deferredView(() => import('../screens/themeScreen.js').then(m => m.ThemeScreen), LoadingOverlay);

// ---- the lobby entry -----------------------------------------------------------------------------------------------

/** 更换主题's glyph: a wrench crossed with a screwdriver, as the official lobby's entry. [ASSUMED] drawn after the recording. */
function ToolsGlyph() {
  return html`<svg class="theme-entry__glyph" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
    <path d="M30.6 6.4a9 9 0 0 0-8.3 11.9L7.5 33.1a3.6 3.6 0 0 0 5.1 5.1l14.8-14.8A9 9 0 0 0 39.3 15l-5.6 5.6-5.6-1.5-1.5-5.6 5.6-5.6a9 9 0 0 0-1.6-1.5z" />
    <path d="M9.2 7.6l3.9-1.8 5.4 5.4-1.2 1.2 13.7 13.7 1.6-.5 7.4 7.4a3.3 3.3 0 0 1-4.7 4.7l-7.4-7.4.5-1.6-13.7-13.7-1.2 1.2-5.4-5.4z" />
  </svg>`;
}

/** The 规程 lobby's bottom-left 更换主题 (screens/lobby.js, outside 设置「经典界面」). */
export function ThemeEntry() {
  return html`<button type="button" class="theme-entry" onClick=${openThemeScreen} data-testid="theme-screen-open" title=${t('更换主题')}>
    <span class="theme-entry__box"><i class="theme-entry__brk" aria-hidden="true"></i><${ToolsGlyph} /><i class="theme-entry__brk theme-entry__brk--r" aria-hidden="true"></i></span>
    <span class="theme-entry__label">${t('更换主题')}</span>
  </button>`;
}
