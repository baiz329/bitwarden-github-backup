'use strict';

/* 界面外观：皮肤（modern | classic）、明暗（light | dark | system）、侧栏收起。
 * 在 <head> 里同步加载，首帧绘制前就把 data-* 属性和皮肤样式表定好，避免闪烁。
 * 只存在浏览器 localStorage，和后端设置无关。 */
(function () {
  const root = document.documentElement;
  const KEY = 'bwb-ui';
  const SKINS = ['modern', 'classic'];
  const THEMES = ['light', 'dark', 'system'];
  const DEFAULTS = { skin: 'modern', theme: 'system', sidebar: 'open' };
  const mq = window.matchMedia('(prefers-color-scheme: dark)');

  function load(raw) {
    try { return { ...DEFAULTS, ...JSON.parse(raw || '{}') }; } catch { return { ...DEFAULTS }; }
  }

  let prefs;
  try { prefs = load(localStorage.getItem(KEY)); } catch { prefs = { ...DEFAULTS }; }

  function apply() {
    if (!SKINS.includes(prefs.skin)) prefs.skin = DEFAULTS.skin;
    if (!THEMES.includes(prefs.theme)) prefs.theme = DEFAULTS.theme;
    const dark = prefs.theme === 'dark' || (prefs.theme === 'system' && mq.matches);
    root.dataset.skin = prefs.skin;
    root.dataset.themePref = prefs.theme;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.sidebar = prefs.sidebar === 'collapsed' ? 'collapsed' : 'open';
    root.style.colorScheme = dark ? 'dark' : 'light';
    // 现代皮肤是叠加层：经典皮肤 = 关掉这张样式表。
    const link = document.getElementById('skin-modern');
    if (link) link.media = prefs.skin === 'modern' ? 'all' : 'not all';
    document.querySelectorAll('[data-set-skin], [data-set-theme]').forEach((el) => {
      el.classList.toggle('active', el.dataset.setSkin === prefs.skin || el.dataset.setTheme === prefs.theme);
    });
  }

  function set(patch) {
    Object.assign(prefs, patch);
    try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* 隐私模式：只在本页生效 */ }
    root.classList.add('theme-anim');
    apply();
    setTimeout(() => root.classList.remove('theme-anim'), 350);
  }

  const api = {
    get: () => ({ ...prefs }),
    set,
    cycle: () => set({ theme: THEMES[(THEMES.indexOf(prefs.theme) + 1) % THEMES.length] }),
    toggleSidebar: () => set({ sidebar: prefs.sidebar === 'collapsed' ? 'open' : 'collapsed' }),
  };
  window.BWBTheme = api;

  apply();
  mq.addEventListener('change', () => { if (prefs.theme === 'system') apply(); });
  // 多个标签页之间同步。
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    prefs = load(e.newValue);
    apply();
  });
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-set-skin], [data-set-theme], [data-theme-cycle], [data-sidebar-toggle]');
    if (!el) return;
    if (el.dataset.setSkin) set({ skin: el.dataset.setSkin });
    else if (el.dataset.setTheme) set({ theme: el.dataset.setTheme });
    else if ('themeCycle' in el.dataset) api.cycle();
    else api.toggleSidebar();
  });
  document.addEventListener('DOMContentLoaded', apply);
}());
