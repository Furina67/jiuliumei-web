/* Toy 容器安全区适配：把 SDK 的 safeArea 写成 CSS 变量，页面只认变量。
   不在 Toy 里（普通浏览器 / 旧客户端）时什么都不做，退回 CSS env(safe-area-inset-*)。 */
(function () {
  var root = document.documentElement;
  function num(v) { return typeof v === 'number' && isFinite(v) && v > 0 ? v : 0; }
  function apply(state) {
    if (!state || typeof state !== 'object') return;
    var sa = (state.safeArea && typeof state.safeArea === 'object') ? state.safeArea : {};
    root.style.setProperty('--toy-sat', num(sa.top) + 'px');
    root.style.setProperty('--toy-sab', num(sa.bottom) + 'px');
    root.style.setProperty('--toy-sal', num(sa.left) + 'px');
    root.style.setProperty('--toy-sar', num(sa.right) + 'px');
    root.setAttribute('data-toy-safe', '1');
  }
  function boot() {
    var toy = window.toy;
    if (!toy || typeof toy.getContainerState !== 'function') return;
    try {
      if (typeof toy.isSupport === 'function' && !toy.isSupport('getContainerState')) return;
    } catch (e) {}
    try {
      var p = toy.getContainerState();
      if (p && typeof p.then === 'function') p.then(apply, function () {});
      else apply(p);
    } catch (e) {}
    try {
      if (typeof toy.onContainerChange === 'function') toy.onContainerChange(apply);
    } catch (e) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
