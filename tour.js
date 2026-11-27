/* 方块交易所 · 新手教学（聚光灯 6 步 + 第一单提示）
   独立文件：exchange.html 里删掉 tour.css / tour.js 两行引用就回滚，页面照常能用。
   合同：docs/layout-v2/consensus.md §6 §7
   - 锚点：HTML 写死元素上的 data-tour="honest|side|risk|cost|positions|intel|help"；
     同名多个时把当前看得见的合起来框住，当前设备上全都看不见的那一步自动跳过。
   - window.ExchangeUI = { isPhone, setView, openCommunity, scrollToSubmit, holdEnvelope, toast }，每次调用前都判断有没有。
   - document 事件 exch:ready {loggedIn, allowed, open, openCount, tradedToday} → 第一次来的人自动开始一次。
   - document 事件 exch:opened {id} → 第一单开仓后，在持仓行 [data-id] 旁出一次气泡。
   - 对外：window.ExchangeTour = { start(), stop(), tipFor(id[, force]), active }；
     教学结束时派发 document 事件 exch:tour-end {reason: 'done'|'skip'|'stop'}。
   - 压暗层 pointer-events:none：教学进行中页面照样能点、能下单。 */
(function () {
  'use strict';
  if (window.ExchangeTour) return;

  // 文案严格照 consensus.md §7 表格（每步 ≤ 40 字），界面不加 emoji
  var STEPS = [
    { a: 'honest', center: true, t: '这是用免费积分玩的模拟交易。价格是随机生成的，不是真行情；长期玩多数人会亏。' },
    { a: 'side', t: '觉得会涨点「做多」，会跌点「做空」。中间的「点差」是成本，一开仓就先亏掉它。' },
    { a: 'risk', t: '保证金是押上的积分，最多就亏这么多。杠杆越大涨跌越猛，×20 反着走约 4% 就爆仓。' },
    { a: 'cost', t: '下单前看这三行：最多亏多少、点差先亏多少、到哪个价爆仓。看懂了再点下单。' },
    { a: 'positions', t: '下单后在这看赚亏，血条见底就爆仓。想收手点「平仓」；22:00 收盘会自动全平。' },
    { a: 'intel', t: '小道消息和密信可能是假的，看命中率和盖章自己判断；官方公告一定是真的。' }
  ];
  var TIP_TEXT = '刚开仓是负的很正常，那是点差。血条见底就爆仓，想收手点「平仓」。';
  var SKIP_TOAST = '随时点上面的『教学』再看';
  var KEY_TOUR = 'exch.tour';
  var KEY_TIP = 'exch.tip1';
  var PAD = 6;      // 金框离被框元素的距离
  var GAP = 18;     // 说明卡离金框的距离（中间夹小箭头）
  var EDGE = 8;     // 离屏幕边
  var TIP_WAIT = 10000;  // 新持仓行最多等 10 秒
  var TIP_GONE = 3000;   // 持仓行从页面上消失 3 秒（平掉了）→ 气泡收起

  var doc = document;
  var built = false;
  var root, hole, card, arrow, elCount, elDots, elText, btnSkip, btnPrev, btnRules, btnNext, live;
  var active = false;
  var cur = 0;
  var order = [];          // 本轮能显示的步骤下标
  var raf = 0;
  var needScroll = false;
  var easeUntil = 0;
  var box = null;          // 金框当前位置（换步时缓动）
  var shown = false;       // 说明卡第一次摆好位置后才露出来
  var ready = false;       // 第一步的文字填好了才开始摆
  var wantFocus = false;   // 卡片摆好、露出来之后再把焦点放进去（visibility:hidden 时 focus 不生效）
  var dlgHidden = false;
  var lastFocus = null;
  var autoDone = false;
  var tip = null;
  var pendingTip = null;
  var written = {};        // 上一次写进 style 的值，没变就不写
  var mem = {};

  /* ---------------- 小工具 ---------------- */
  function now() { return (window.performance && performance.now) ? performance.now() : Date.now(); }
  function clamp(v, lo, hi) { return hi < lo ? lo : Math.min(hi, Math.max(lo, v)); }
  function warn(what, err) { try { console.warn('[exchange tour] ' + what, err); } catch (_) { /* noop */ } }

  // localStorage 读写都包 try/catch；读不到就当没看过，退到 sessionStorage，再不行就记在内存里（本次只出一次）
  function getKey(k) {
    try { var v = localStorage.getItem(k); if (v != null) return v; } catch (_) { /* noop */ }
    try { var s = sessionStorage.getItem(k); if (s != null) return s; } catch (_) { /* noop */ }
    return mem[k] == null ? null : mem[k];
  }
  function setKey(k, v) {
    mem[k] = v;
    try { localStorage.setItem(k, v); return; } catch (_) { /* noop */ }
    try { sessionStorage.setItem(k, v); } catch (_) { /* noop */ }
  }

  // ExchangeUI 由 exchange.js 提供；没有或出错都不影响教学
  function ui(name) {
    var u = window.ExchangeUI;
    if (!u || typeof u[name] !== 'function') return undefined;
    try { return u[name].apply(u, Array.prototype.slice.call(arguments, 1)); }
    catch (err) { warn('ExchangeUI.' + name, err); return undefined; }
  }
  var phoneMq = window.matchMedia ? window.matchMedia('(max-width: 820px)') : null;
  var motionMq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  function isPhone() {
    var u = window.ExchangeUI;
    if (u && typeof u.isPhone === 'function') { try { return !!u.isPhone(); } catch (_) { /* noop */ } }
    return !!(phoneMq && phoneMq.matches);
  }
  function reduced() { return !!(motionMq && motionMq.matches); }
  function dialogOpen() { return !!doc.querySelector('dialog[open]'); }
  function cssEsc(s) {
    s = String(s);
    if (window.CSS && typeof CSS.escape === 'function') return CSS.escape(s);
    return s.replace(/["\\\]\[]/g, '\\$&');
  }
  function setStyle(el, key, prop, val) {
    var id = key + '.' + prop;
    if (written[id] === val) return;
    written[id] = val;
    el.style[prop] = val;
  }
  function px(v) { return Math.round(v) + 'px'; }

  function viewport() {
    var w = doc.documentElement.clientWidth || window.innerWidth;
    var h = window.innerHeight;
    var vv = window.visualViewport;
    if (vv && vv.height > 0) h = Math.min(h, vv.height + vv.offsetTop);
    return { w: w, h: h };
  }
  // 手机底栏的上沿（底栏看不见时就是屏幕底）
  function floorOf(vp) {
    var tb = doc.getElementById('tabbar');
    var r = tb && visibleRect(tb);
    return r && r.top > vp.h * 0.5 ? Math.min(vp.h, r.top) : vp.h;
  }

  // 看得见：有尺寸（display:none / display:contents 都是 0）、没被 visibility 藏
  function visibleRect(el) {
    if (!el || !el.getClientRects || !el.getClientRects().length) return null;
    var r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    var cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return null;
    return r;
  }
  function anchors(name) { return doc.querySelectorAll('[data-tour="' + name + '"]'); }
  function anchorRect(name) {
    var els = anchors(name);
    var u = null;
    for (var i = 0; i < els.length; i++) {
      var r = visibleRect(els[i]);
      if (!r) continue;
      if (!u) u = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      else {
        u.left = Math.min(u.left, r.left); u.top = Math.min(u.top, r.top);
        u.right = Math.max(u.right, r.right); u.bottom = Math.max(u.bottom, r.bottom);
      }
    }
    if (u) { u.width = u.right - u.left; u.height = u.bottom - u.top; }
    return u;
  }
  // 固定在屏幕上的锚点（手机底栏）滚页面也不会动，不用滚
  function anchorFixed(name) {
    var els = anchors(name);
    var any = false;
    for (var i = 0; i < els.length; i++) {
      if (!visibleRect(els[i])) continue;
      any = true;
      var fixed = false;
      for (var el = els[i]; el && el !== doc.body; el = el.parentElement) {
        if (window.getComputedStyle(el).position === 'fixed') { fixed = true; break; }
      }
      if (!fixed) return false;
    }
    return any;
  }
  function bodyView() { return (doc.body && doc.body.dataset && doc.body.dataset.view) || ''; }

  function scrollWin(top) {
    top = Math.max(0, Math.round(top));
    try { window.scrollTo({ top: top, behavior: reduced() ? 'auto' : 'smooth' }); }
    catch (_) { window.scrollTo(0, top); }
  }

  /* ---------------- 搭架子（第一次 start 时才建） ---------------- */
  function build() {
    if (built) return;
    built = true;
    root = doc.createElement('div');
    root.className = 'ex-tour';
    root.hidden = true;
    root.innerHTML =
      '<div class="ex-tour-hole" aria-hidden="true"></div>' +
      '<div class="ex-tour-card" role="dialog" aria-modal="false" aria-labelledby="exTourTitle exTourCountSr" aria-describedby="exTourText" tabindex="-1">' +
        '<i class="ex-tour-arrow" aria-hidden="true"></i>' +
        '<div class="ex-tour-head">' +
          '<span class="ex-tour-ico" aria-hidden="true"></span>' +
          '<h2 id="exTourTitle">新手教学</h2>' +
          '<span class="ex-tour-count"><span aria-hidden="true" id="exTourCount"></span><span class="ex-tour-sr" id="exTourCountSr"></span></span>' +
        '</div>' +
        '<div class="ex-tour-dots" aria-hidden="true"></div>' +
        '<p class="ex-tour-text" id="exTourText" aria-live="polite"></p>' +
        '<div class="ex-tour-row">' +
          '<button type="button" class="ex-tour-skip" data-act="skip">跳过教学</button>' +
          '<button type="button" class="ex-btn small ghost" data-act="prev">上一步</button>' +
          '<button type="button" class="ex-btn small ghost" data-act="rules" hidden>看完整规则</button>' +
          '<button type="button" class="ex-btn small gold" data-act="next">下一步</button>' +
        '</div>' +
      '</div>' +
      '<div class="ex-tour-sr" role="status" aria-live="polite" id="exTourLive"></div>';
    doc.body.appendChild(root);
    hole = root.querySelector('.ex-tour-hole');
    card = root.querySelector('.ex-tour-card');
    arrow = card.querySelector('.ex-tour-arrow');
    elCount = root.querySelector('#exTourCount');
    elDots = root.querySelector('.ex-tour-dots');
    elText = root.querySelector('#exTourText');
    btnSkip = card.querySelector('[data-act="skip"]');
    btnPrev = card.querySelector('[data-act="prev"]');
    btnRules = card.querySelector('[data-act="rules"]');
    btnNext = card.querySelector('[data-act="next"]');
    live = root.querySelector('#exTourLive');
    card.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-act]') : null;
      if (!b || !active) return;
      var act = b.getAttribute('data-act');
      if (act === 'skip') skip();
      else if (act === 'prev') go(cur - 1, -1);
      else if (act === 'next') { if (isLast()) play(); else go(cur + 1, 1); }
      else if (act === 'rules') { finish('done'); openRules(); }
    });
  }

  /* ---------------- 教学：开始 / 换步 / 结束 ---------------- */
  function start() {
    if (!doc.body) { doc.addEventListener('DOMContentLoaded', start); return false; }
    build();
    // 规则弹窗里点「从头看新手教学」：先把规则收起来，教学才看得见
    var rules = doc.getElementById('rulesDlg');
    if (rules && rules.open) { try { if (rules.close) rules.close(); else rules.removeAttribute('open'); } catch (_) { /* noop */ } }
    // 第一单气泡如果正开着：教学期间先藏起来（placeTip 里判断），教学完再露出来
    if (!active) lastFocus = doc.activeElement;
    active = true;
    shown = false;
    ready = false;
    order = [];
    box = null;
    root.hidden = false;
    root.style.visibility = 'hidden';
    dlgHidden = false;
    ui('holdEnvelope', true);
    if (isPhone()) ui('setView', 'trade');
    requestAnimationFrame(function () { if (active) go(0, 1); });
    loop();
    return true;
  }

  function stepVisible(i) { return !!anchorRect(STEPS[i].a); }
  function computeOrder() {
    var out = [];
    for (var i = 0; i < STEPS.length; i++) if (stepVisible(i)) out.push(i);
    return out;
  }
  function isLast() { return order.length > 0 && order.indexOf(cur) === order.length - 1; }

  // 换到第 i 步；那一步在这台设备上看不见就沿 dir 方向找下一个看得见的
  function go(i, dir, retried) {
    if (!active) return;
    // 手机上用户自己切到了别的页（新闻/聊天…），按上一步/下一步时切回交易页再找
    if (!retried && isPhone() && bodyView() && bodyView() !== 'trade' && window.ExchangeUI && typeof window.ExchangeUI.setView === 'function') {
      var want = STEPS[clamp(i, 0, STEPS.length - 1)].a;
      if (want !== 'intel' && want !== 'honest') {
        ui('setView', 'trade');
        requestAnimationFrame(function () { go(i, dir, true); });
        return;
      }
    }
    order = computeOrder();
    if (!order.length) { finish('stop'); return; }
    var j = i;
    while (j >= 0 && j < STEPS.length && order.indexOf(j) < 0) j += dir;
    if (j >= STEPS.length) { play(); return; }
    if (j < 0) j = order[0];
    cur = j;
    render();
    ready = true;
    needScroll = true;
    easeUntil = now() + 420;
    wantFocus = true;
  }

  function render() {
    var pos = order.indexOf(cur), n = order.length, last = pos === n - 1;
    elCount.textContent = (pos + 1) + ' / ' + n;
    root.querySelector('#exTourCountSr').textContent = '第 ' + (pos + 1) + ' 步，共 ' + n + ' 步';
    var dots = '';
    for (var k = 0; k < n; k++) dots += '<i class="' + (k < pos ? 'done' : k === pos ? 'on' : '') + '"></i>';
    elDots.innerHTML = dots;
    elText.textContent = STEPS[cur].t;
    btnPrev.disabled = pos <= 0;
    btnSkip.hidden = last;
    btnRules.hidden = !last;
    btnNext.textContent = last ? '开始玩' : '下一步';
    card.classList.remove('pop');
    void card.offsetWidth;
    card.classList.add('pop');
  }

  function play() {
    finish('done');
    if (isPhone() && bodyView() && bodyView() !== 'trade') ui('setView', 'trade');
    ui('scrollToSubmit');
  }

  function skip() {
    finish('skip');
    var helps = anchors('help');
    for (var i = 0; i < helps.length; i++) {
      helps[i].classList.remove('ex-tour-flash');
      void helps[i].offsetWidth;
      helps[i].classList.add('ex-tour-flash');
    }
    setTimeout(function () {
      for (var k = 0; k < helps.length; k++) helps[k].classList.remove('ex-tour-flash');
    }, 2600);
    toast(SKIP_TOAST);
  }

  function finish(reason) {
    if (!active) return;
    active = false;
    var hadFocus = card && card.contains(doc.activeElement);
    root.hidden = true;
    ui('holdEnvelope', false);
    if (hadFocus) {
      var back = lastFocus;
      if (!back || back === doc.body || !back.isConnected || (root && root.contains(back))) {
        var h = anchors('help');
        back = h.length ? h[0] : null;
      }
      if (back && back.focus) { try { back.focus({ preventScroll: true }); } catch (_) { back.focus(); } }
      else if (doc.activeElement && doc.activeElement.blur) doc.activeElement.blur();
    }
    lastFocus = null;
    try { doc.dispatchEvent(new CustomEvent('exch:tour-end', { detail: { reason: reason } })); } catch (_) { /* noop */ }
    if (pendingTip != null) { var id = pendingTip; pendingTip = null; startTip(id); }
  }

  function toast(msg) {
    var u = window.ExchangeUI;
    if (u && typeof u.toast === 'function') { ui('toast', msg); return; }
    // 没有 ExchangeUI 时退回页面上现成的提示条
    var el = doc.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'ex-toast';
    el.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(function () { el.hidden = true; }, 3000);
  }

  // 「看完整规则」：exchange.js 有 openRules 就用；否则点页面上打开规则的按钮；再不行直接 showModal
  function openRules() {
    var dlg = doc.getElementById('rulesDlg');
    if (window.ExchangeUI && typeof window.ExchangeUI.openRules === 'function') { ui('openRules'); return; }
    if (dlg && dlg.open) return;
    var trig = null, cands = doc.querySelectorAll('button[data-rules], #rulesButton');
    for (var i = 0; i < cands.length; i++) { if (!(root && root.contains(cands[i]))) { trig = cands[i]; break; } }
    if (trig) trig.click();
    dlg = doc.getElementById('rulesDlg');
    if (dlg && !dlg.open) {
      try { if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', ''); }
      catch (_) { dlg.setAttribute('open', ''); }
      dlg.scrollTop = 0;
    }
  }

  /* ---------------- 每帧摆位置 ---------------- */
  function loop() { if (!raf) raf = requestAnimationFrame(frame); }
  function frame() {
    raf = 0;
    if (!active && !tip) return;
    try {
      if (active) placeTour();
      if (tip) placeTip();
    } catch (err) { warn('frame', err); }
    if (active || tip) raf = requestAnimationFrame(frame);
  }

  // 说明卡放哪：手机固定在底栏上方；电脑先下方、再上方、再左右、都不行就贴屏幕底
  // 返回 {left, top, dir, off}：dir 是小箭头所在的边（up=卡片上沿朝上指），off 是箭头沿那条边的位置
  function placeBox(t, cw, ch, vp, floor, phone, center, preferAbove) {
    var p = { left: EDGE, top: 0, dir: '', off: 0 };
    var maxTop = Math.max(EDGE, floor - ch - EDGE);
    if (phone) {
      p.left = (vp.w - cw) / 2;
      p.top = maxTop;
      if (t) {
        // 被框的是底栏（或别的贴底元素）：卡片再往上让出箭头的位置
        if (t.top > vp.h / 2 && t.top < p.top + ch + GAP && t.bottom > p.top + ch) p.top = t.top - GAP - ch;
        // 被框的元素在页面最底下、滚不上来（手机上持仓在最后）：卡片会盖住它 → 改放到它上面
        else if (t.bottom > p.top - 4 && t.top < p.top + ch && t.top - GAP - EDGE >= ch) p.top = t.top - GAP - ch;
        if (t.bottom <= p.top - 4) p.dir = 'up';
        else if (t.top >= p.top + ch + 4) p.dir = 'down';
        p.off = (t.left + t.right) / 2 - p.left;
      }
    } else if (!t) {
      p.left = (vp.w - cw) / 2;
      p.top = maxTop;
    } else {
      var cx = (t.left + t.right) / 2, cy = (t.top + t.bottom) / 2;
      var below = floor - t.bottom - GAP - EDGE, above = t.top - GAP - EDGE;
      var hl = clamp(center ? (vp.w - cw) / 2 : cx - cw / 2, EDGE, vp.w - cw - EDGE);
      if (preferAbove && above >= ch) { p.left = hl; p.top = t.top - GAP - ch; p.dir = 'down'; p.off = cx - hl; }
      else if (below >= ch) { p.left = hl; p.top = t.bottom + GAP; p.dir = 'up'; p.off = cx - hl; }
      else if (above >= ch) { p.left = hl; p.top = t.top - GAP - ch; p.dir = 'down'; p.off = cx - hl; }
      else {
        var right = vp.w - t.right - GAP - EDGE, left = t.left - GAP - EDGE;
        if (right >= cw || left >= cw) {
          var onRight = right >= cw && (right >= left || left < cw);
          p.left = onRight ? t.right + GAP : t.left - GAP - cw;
          p.top = clamp(cy - ch / 2, EDGE, maxTop);
          p.dir = onRight ? 'left' : 'right';
          p.off = cy - p.top;
        } else {
          p.left = clamp((vp.w - cw) / 2, EDGE, vp.w - cw - EDGE);
          p.top = maxTop;
        }
      }
    }
    p.top = clamp(p.top, EDGE, phone ? p.top : maxTop);
    var len = (p.dir === 'left' || p.dir === 'right') ? ch : cw;
    p.off = clamp(p.off, 22, len - 22);
    return p;
  }

  function setArrow(key, a, dir, off) {
    setStyle(a, key, 'display', dir ? '' : 'none');
    if (!dir) return;
    if (written[key + '.dir'] !== dir) { written[key + '.dir'] = dir; a.className = 'ex-tour-arrow ' + dir; }
    if (dir === 'up' || dir === 'down') { setStyle(a, key, 'left', px(off - 16)); setStyle(a, key, 'top', ''); }
    else { setStyle(a, key, 'top', px(off - 8)); setStyle(a, key, 'left', ''); }
  }

  function placeTour() {
    if (!ready) return;
    var dlg = dialogOpen();
    if (dlg !== dlgHidden) { dlgHidden = dlg; root.hidden = dlg; }
    if (dlg) return;
    var vp = viewport();
    var phone = isPhone();
    var floor = phone ? floorOf(vp) : vp.h;
    var step = STEPS[cur];
    var r = anchorRect(step.a);

    if (card.classList.contains('is-phone') !== phone) card.classList.toggle('is-phone', phone);
    setStyle(card, 'card', 'width', phone ? px(vp.w - 2 * EDGE) : '');
    var cw = card.offsetWidth, ch = card.offsetHeight;

    // 换步后：被框元素没完整露出来就平滑滚到屏幕中部（手机是底栏和说明卡上面那块）
    if (needScroll) {
      needScroll = false;
      if (r && !anchorFixed(step.a)) {
        var lo = EDGE + PAD, hi = (phone ? floor - ch - EDGE - GAP : vp.h - EDGE) - PAD;
        if (r.top < lo || r.bottom > hi) {
          var delta = (r.height > hi - lo) ? r.top - lo : (r.top + r.bottom) / 2 - (lo + hi) / 2;
          scrollWin(window.pageYOffset + delta);
        }
      }
    }

    var t = null;
    if (!r) {
      setStyle(hole, 'hole', 'display', 'none');
      box = null;
    } else {
      // 只框屏幕里的那段；被裁掉的那边金边放到屏幕外
      var x0 = Math.max(r.left - PAD, -12), x1 = Math.min(r.right + PAD, vp.w + 12);
      var y0 = Math.max(r.top - PAD, -12), y1 = Math.min(r.bottom + PAD, vp.h + 12);
      var want = { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
      if (box && now() < easeUntil && !reduced()) {
        var k = 0.32;
        box = { x: box.x + (want.x - box.x) * k, y: box.y + (want.y - box.y) * k, w: box.w + (want.w - box.w) * k, h: box.h + (want.h - box.h) * k };
      } else box = want;
      setStyle(hole, 'hole', 'display', '');
      setStyle(hole, 'hole', 'transform', 'translate(' + px(box.x) + ',' + px(box.y) + ')');
      setStyle(hole, 'hole', 'width', px(box.w));
      setStyle(hole, 'hole', 'height', px(box.h));
      t = { left: want.x, top: want.y, right: want.x + want.w, bottom: want.y + want.h };
    }

    var p = placeBox(t, cw, ch, vp, floor, phone, !!step.center);
    setStyle(card, 'card', 'left', px(p.left));
    setStyle(card, 'card', 'top', px(p.top));
    setArrow('cardArrow', arrow, p.dir, p.off);
    if (!shown) { shown = true; root.style.visibility = ''; }
    if (wantFocus) {
      wantFocus = false;
      try { btnNext.focus({ preventScroll: true }); } catch (_) { btnNext.focus(); }
    }
  }

  /* ---------------- 第一单提示 ---------------- */
  function findRow(id) {
    var sel = '[data-id="' + cssEsc(id) + '"]';
    var scopes = anchors('positions'), any = false, el, r, i, j, list;
    for (i = 0; i < scopes.length; i++) {
      list = scopes[i].querySelectorAll(sel);
      for (j = 0; j < list.length; j++) { any = true; el = list[j]; r = visibleRect(el); if (r) return { el: el, r: r }; }
    }
    if (!any) {
      list = doc.querySelectorAll('.ex-pos' + sel);
      for (j = 0; j < list.length; j++) { any = true; el = list[j]; r = visibleRect(el); if (r) return { el: el, r: r }; }
    }
    return any ? { el: null, r: null } : null;   // null = 页面上已经没有这一行
  }

  function startTip(id) {
    if (tip) return;
    tip = { id: String(id), since: now(), lost: 0, el: null, arrow: null, shown: false };
    loop();
  }

  function buildTip() {
    var el = doc.createElement('div');
    el.className = 'ex-tour-tip';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'false');
    el.setAttribute('aria-labelledby', 'exTourTipText');
    el.innerHTML = '<i class="ex-tour-arrow" aria-hidden="true"></i>' +
      '<p id="exTourTipText"></p>' +
      '<div class="ex-tour-tip-row"><button type="button" class="ex-btn small gold" data-act="ok">知道了</button></div>';
    el.querySelector('p').textContent = TIP_TEXT;
    el.style.visibility = 'hidden';
    el.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('[data-act="ok"]')) closeTip(true);
    });
    doc.body.appendChild(el);
    tip.el = el;
    tip.arrow = el.querySelector('.ex-tour-arrow');
    // 读屏：教学层里那个常驻的 status 区念一遍
    if (built && live) { live.textContent = ''; setTimeout(function () { if (live) live.textContent = TIP_TEXT; }, 60); }
  }

  function closeTip(byUser) {
    if (!tip) return;
    var el = tip.el;
    var hadFocus = el && el.contains(doc.activeElement);
    if (el && el.parentNode) el.parentNode.removeChild(el);
    tip = null;
    if (live) live.textContent = '';
    for (var k in written) if (k.indexOf('tip') === 0) delete written[k];
    if (hadFocus && byUser && doc.activeElement && doc.activeElement.blur) doc.activeElement.blur();
  }

  function placeTip() {
    var found = findRow(tip.id);
    var t = now();
    if (!tip.el) {
      if (active) { tip.since = t; return; }   // 教学进行中：等教学结束再开始等那 10 秒
      if (!found || !found.r) { if (t - tip.since > TIP_WAIT) tip = null; return; }
      if (getKey(KEY_TIP) && !tip.force) { tip = null; return; }
      buildTip();
      setKey(KEY_TIP, '1');
    }
    if (!found) {
      if (!tip.lost) tip.lost = t;
      if (t - tip.lost > TIP_GONE) { closeTip(false); return; }
    } else tip.lost = 0;
    var hide = active || dialogOpen() || !found || !found.r;
    setStyle(tip.el, 'tip', 'display', hide ? 'none' : '');
    if (hide) return;
    var vp = viewport();
    var phone = isPhone();
    var floor = phone ? floorOf(vp) : vp.h;
    var r = found.r;
    var tw = tip.el.offsetWidth, th = tip.el.offsetHeight;
    // 气泡贴着这一行的左半边（品种名、盈亏在那）；先放上方，避开屏幕底下的「开仓成功」提示条和信封，放不下再放下方
    var target = { left: r.left, right: Math.min(r.right, r.left + 96), top: r.top, bottom: r.bottom };
    var p = placeBox(target, tw, th, vp, floor, false, false, true);
    if (p.dir === 'left' || p.dir === 'right' || !p.dir) {
      // 一行很宽、上下都放不下（很少见）：贴在行里面靠下
      p.left = clamp(r.left + 12, EDGE, vp.w - tw - EDGE);
      p.top = clamp(r.bottom - th - 4, EDGE, floor - th - EDGE);
      p.dir = '';
    } else {
      p.left = clamp(r.left + 8, EDGE, vp.w - tw - EDGE);
      p.off = clamp((target.left + target.right) / 2 - p.left, 22, tw - 22);
    }
    setStyle(tip.el, 'tip', 'left', px(p.left));
    setStyle(tip.el, 'tip', 'top', px(p.top));
    setArrow('tipArrow', tip.arrow, p.dir, p.off);
    if (!tip.shown) { tip.shown = true; tip.el.style.visibility = ''; }
  }

  function tipFor(id, force) {
    if (id == null || id === '') return false;
    if (!force && getKey(KEY_TIP)) return false;
    if (tip) { if (!force) return false; closeTip(false); }
    if (active) { pendingTip = String(id); return true; }
    startTip(id);
    if (force) tip.force = true;
    return true;
  }

  /* ---------------- 事件 ---------------- */
  doc.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' || e.key === 'Esc') {
      if (dialogOpen()) return;   // 弹窗自己处理 Esc
      if (active) { e.preventDefault(); skip(); return; }
      if (tip && tip.el && (tip.el.contains(doc.activeElement) || doc.activeElement === doc.body)) closeTip(true);
      return;
    }
    if (!active || !card || !card.contains(doc.activeElement)) return;
    // 方向键只在焦点在说明卡里时换步，免得抢了保证金输入框的方向键
    if (e.key === 'ArrowRight') { e.preventDefault(); if (isLast()) play(); else go(cur + 1, 1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); if (order.indexOf(cur) > 0) go(cur - 1, -1); }
  });

  function onReady(d) {
    d = d || {};
    if (autoDone || active) return;
    if (!d.loggedIn || !d.allowed) return;
    if (getKey(KEY_TOUR)) return;
    if ((+d.openCount || 0) !== 0 || d.tradedToday) return;
    autoDone = true;
    setKey(KEY_TOUR, '1');   // 一开始就记下，每个浏览器最多自动出现一次
    setTimeout(function () { if (!active) start(); }, 350);
  }
  doc.addEventListener('exch:ready', function (e) { onReady(e && e.detail); });

  doc.addEventListener('exch:opened', function (e) {
    var d = (e && e.detail) || {};
    tipFor(d.id);
  });

  var api = {
    start: start,
    stop: function () { finish('stop'); },
    tipFor: tipFor
  };
  try { Object.defineProperty(api, 'active', { get: function () { return active; } }); } catch (_) { /* noop */ }
  window.ExchangeTour = api;
  // tour.js 比 exch:ready 晚加载时（比如以后改成 defer），用 exchange.js 记下的那份补一次
  if (window.ExchangeUI && window.ExchangeUI.readyDetail) onReady(window.ExchangeUI.readyDetail);
})();
