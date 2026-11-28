/* 久留美模拟器 · admin.js
 *
 * 管理后台（纯静态页面，不用构建、不轮询，全部手动刷新）。
 * 只碰三个接口：
 *   GET  /api/exchange/admin/stats?day=          概览
 *   GET  /api/exchange/admin/chat?day=&only=      聊天 + 密信 + 禁言名单
 *   POST /admin/mute /admin/unmute /admin/chat/{id}/hide /admin/pletters/{id}/hide
 * 身份就是浏览器里那个 token（和游戏页共用同一组 localStorage 键）；非管理员访问一律 404。
 */
(function () {
  'use strict';

  const ORIGIN = (typeof window !== 'undefined' && window.JSMS_ORIGIN) || '';
  const API = ORIGIN + '/api/exchange';
  const TOKEN_KEYS = ['blockforge.authToken', 'blockforge.sessionToken', 'bf_token'];
  const THEME_KEY = 'blockforge.theme';

  const $ = (s) => document.querySelector(s);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&#34;', "'": '&#39;' }[c]));
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const NF2 = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const NF0 = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
  const fmtPts = (v) => NF0.format(Math.round(num(v)));
  const fmt2 = (v) => (v == null || !Number.isFinite(Number(v)) ? '--' : NF2.format(Number(v)));
  const pct = (v) => (v == null || !Number.isFinite(Number(v)) ? '--' : (num(v) * 100).toFixed(1) + '%');
  const BJ = 'Asia/Shanghai';
  const fHM = new Intl.DateTimeFormat('zh-CN', { timeZone: BJ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

  const STATUS_LABEL = { ok: '已公开', pending: '待审', busy: '审核繁忙', rejected: 'AI 拒绝', delivered: '已送达' };

  function token() {
    for (const k of TOKEN_KEYS) {
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      try { const v = JSON.parse(raw); if (typeof v === 'string' && v) return v; } catch (_) { /* 不是 JSON 就当裸串 */ }
      if (raw && raw !== 'null') return raw.replace(/^"|"$/g, '');
    }
    return '';
  }

  function clearToken() { for (const k of TOKEN_KEYS) localStorage.removeItem(k); }

  async function api(path, opts) {
    const o = Object.assign({ headers: {} }, opts || {});
    o.headers = Object.assign({}, o.headers);
    const t = token();
    if (t) o.headers.Authorization = 'Bearer ' + t;
    if (o.body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(o.body); }
    let r;
    try { r = await fetch(API + path, o); } catch (_) { throw { code: 'network', message: '网络连不上，稍后再试' }; }
    let j = null;
    try { j = await r.json(); } catch (_) { /* 空体 */ }
    if (!r.ok) throw { status: r.status, code: (j && j.code) || 'http_' + r.status, message: (j && (j.message || j.detail)) || '请求失败' };
    return j;
  }

  /* ---------------- toast ---------------- */
  let toastTimer = 0;
  function toast(msg, isErr) {
    const el = $('#adToast');
    el.textContent = msg;
    el.dataset.err = isErr ? '1' : '';
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, isErr ? 4200 : 2200);
  }
  function fail(e) { toast((e && (e.message || e.code)) || '操作失败', true); }

  /* 弹窗：再验一次 6 位动态码（用管理员账号名登录时） */
  function askCode(message) {
    return new Promise((resolve, reject) => {
      const dlg = document.querySelector('dialog[open]');
      const root = dlg || document.body;
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,.58);'
        + 'display:flex;align-items:center;justify-content:center;z-index:2147483000';
      wrap.innerHTML = '<div style="background:#fff;border-radius:12px;padding:18px;width:min(330px,86vw);'
        + 'box-shadow:0 10px 30px rgba(0,0,0,.35);font-size:14px;color:#222">'
        + '<p class="ad-ask-msg" style="margin:0 0 12px;line-height:1.5"></p>'
        + '<input class="ad-ask-otp" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="6 位动态码"'
        + ' style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #ccd;'
        + 'font-size:18px;letter-spacing:4px;text-align:center" />'
        + '<div style="display:flex;gap:8px;margin-top:12px">'
        + '<button class="ad-ask-no" type="button" style="flex:1;padding:9px;border-radius:8px;border:1px solid #ccd;'
        + 'background:#f2f3f5">取消</button>'
        + '<button class="ad-ask-ok" type="button" style="flex:1;padding:9px;border-radius:8px;border:0;'
        + 'background:#3b6ef0;color:#fff">验证</button></div></div>';
      root.appendChild(wrap);
      wrap.querySelector('.ad-ask-msg').textContent = message || '这个账号是管理员，请输入验证器上的 6 位动态码';
      const inp = wrap.querySelector('.ad-ask-otp');
      setTimeout(() => inp.focus(), 80);
      const done = (v) => { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); v ? resolve(v) : reject(new Error('已取消')); };
      const submit = () => {
        const v = (inp.value || '').trim();
        if (!/^\d{6}$/.test(v)) { inp.style.borderColor = '#e74c3c'; inp.focus(); return; }
        done(v);
      };
      wrap.querySelector('.ad-ask-ok').addEventListener('click', submit);
      wrap.querySelector('.ad-ask-no').addEventListener('click', () => done(''));
      inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); submit(); } });
    });
  }

  /* ---------------- 状态 ---------------- */
  const S = { day: '', only: '', tokenAdmin: false, messages: [], lastBefore: 0 };
  const AUTH = { mode: 'demo', adminTotp: false, setupNeeded: false, username: '' };

  // 登录方式由后端 /api/auth/config 决定：
  //   demo     → 填名字就进（管理员账号如果开了 TOTP 门禁，还要 6 位动态码）
  //   password → 账号 + 密码 + 6 位动态码
  async function loadAuth() {
    try {
      const r = await fetch(ORIGIN + '/api/auth/config');
      const j = await r.json();
      AUTH.mode = (j && j.mode) || 'demo';
      AUTH.adminTotp = !!(j && j.admin_totp);
      AUTH.setupNeeded = !!(j && j.admin_setup_needed);
      AUTH.username = (j && j.admin_username) || '';
    } catch (_) { AUTH.mode = 'demo'; AUTH.adminTotp = false; AUTH.setupNeeded = false; AUTH.username = ''; }
    const pw = AUTH.mode === 'password';
    $('#loginName').hidden = false;
    $('#loginPw').hidden = !pw;
    $('#loginLabel').textContent = pw ? '管理员账号 + 密码' : '用管理员账号登录（demo：名字即账号）';
    $('#loginName').placeholder = pw ? '账号名' : '例如 ' + (AUTH.username || 'admin');
    $('#loginHint').textContent = pw
      ? '已开启密码登录（AUTH_MODE=password）。老账号还没密码的话，先在游戏页「注册」一次拿验证器密钥。'
      : (AUTH.adminTotp
        ? '随便填名字就进；如果填的就是管理员账号名，会再弹窗要一次动态码授权。'
        : '演示模式：随便填名字就进。');
    applySetupUI();
  }

  /* ---------------- 首次部署引导（配管理员密钥） ---------------- */
  let setupInfo = null;

  function applySetupUI() {
    if (AUTH.setupNeeded) {
      $('#adLoginBox').hidden = true;
      $('#adSetup').hidden = false;
      $('#gateTitle').textContent = '第一步：给管理员配动态码';
      $('#gateText').textContent = '本机还没有管理员账号 / 密钥。扫下面的二维码（或手输密钥）加进验证器，填个管理员账号名（不一定是 admin），再回填一次动态码确认。';
      loadSetup();
    }
  }

  async function loadSetup() {
    try {
      const r = await fetch(ORIGIN + '/api/auth/admin-setup', { headers: { Accept: 'application/json' } });
      const j = await r.json();
      if (!r.ok) throw { message: (j && j.detail) || '拿不到密钥' };
      if (j.needed === false) {          // 别的标签页已经配好了
        AUTH.setupNeeded = false;
        $('#adSetup').hidden = true;
        $('#adLoginBox').hidden = false;
        $('#gateTitle').textContent = '需要管理员身份';
        $('#gateText').textContent = '这个页面只对 is_admin 为真的账号开放，其他账号进来只会看到这一屏。';
        return;
      }
      setupInfo = j;
      $('#setupQr').innerHTML = j.qr_svg ||
        '<p class="ad-hint">（服务器没装 qrcode 包，只能手输下面这串密钥）</p>';
      $('#setupSecret').textContent = j.secret || '';
      $('#setupAccount').textContent = (j.issuer || '久留美模拟器') + ' / ' + (j.account || 'admin');
      if ($('#setupUser')) $('#setupUser').value = j.username || AUTH.username || 'admin';
      $('#setupOtpLink').href = j.otpauth || '#';
      if (j.store) $('#setupStore').textContent = j.store;
    } catch (e) { fail(e); }
  }

  /* ---------------- 门槛 ---------------- */
  function showGate(title, text) {
    $('#adMain').hidden = true;
    $('#adGate').hidden = false;
    if (title) $('#gateTitle').textContent = title;
    if (text) $('#gateText').textContent = text;
  }
  function showMain() { $('#adGate').hidden = true; $('#adMain').hidden = false; }

  /* ---------------- 概览 ---------------- */
  function statTile(label, value, tone) {
    return `<div class="ad-stat"${tone ? ` data-tone="${tone}"` : ''}><small>${esc(label)}</small><b>${esc(value)}</b></div>`;
  }

  function renderStats(d) {
    S.day = d.day || S.day;
    $('#dayPick').value = S.day || '';
    const house = num(d.house_result);
    const grid = [
      statTile('质押保证金', fmtPts(d.staked)),
      statTile('已平仓赔付', fmtPts(d.payout)),
      statTile('赔付率（全场）', pct(d.ratio)),
      statTile('赔付率（已平仓）', pct(d.ratio_closed)),
      statTile('庄家结果', fmtPts(house), house >= 0 ? 'up' : 'down'),
      statTile('爆仓单数', fmtPts(d.liquidations)),
      statTile('下单数 / 未平', fmtPts(d.positions) + ' / ' + fmtPts(d.open_now)),
      statTile('玩家数', fmtPts(d.players)),
      statTile('盈利人数', fmtPts(d.winning_players)),
      statTile('亏损玩家占比', pct(d.losing_player_share)),
    ];
    $('#statGrid').innerHTML = grid.join('');

    const ev = (d.events || []).map((e) => `${esc(e.kind)}·${esc(e.text_source)}×${fmtPts(e.count)}`);
    const w = d.writer_stats ? Object.keys(d.writer_stats).map((k) => `${esc(k)}=${fmtPts(d.writer_stats[k])}`) : [];
    $('#statHint').innerHTML = `文案来源：${ev.length ? ev.join('、') : '今天没有事件'}${w.length ? ' · writer：' + w.join('、') : ''}`;

    const cols = ['日期', '质押', '赔付', '赔付率', '爆仓', '玩家'];
    const rows = (d.previous_days || []).map((p) => `<tr><td>${esc(p.day)}</td><td>${fmtPts(p.staked)}</td><td>${fmtPts(p.payout)}</td><td>${pct(p.ratio)}</td><td>${fmtPts(p.liquidations)}</td><td>${fmtPts(p.players)}</td></tr>`);
    $('#prevDays').innerHTML = `<thead><tr>${cols.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.join('') || `<tr><td colspan="6">没有历史数据</td></tr>`}</tbody>`;
  }

  /* ---------------- 聊天 ---------------- */
  function avatarHtml(av, name) {
    if (av) return `<img src="/exchange/assets/${esc(av)}.png" alt="" onerror="this.style.visibility='hidden'" />`;
    const ch = (name || '?').trim().charAt(0) || '?';
    return `<div style="width:100%;height:100%;display:grid;place-items:center;font-size:12px">${esc(ch)}</div>`;
  }

  function chatRow(m) {
    const tags = [];
    tags.push(`<span class="ad-tag" data-t="${esc(m.status)}">${esc(STATUS_LABEL[m.status] || m.status)}</span>`);
    if (m.hidden) tags.push(`<span class="ad-tag" data-t="hidden">已隐藏${m.hidden_by ? '·' + esc(m.hidden_by) : ''}</span>`);
    if (num(m.reports) > 0) tags.push(`<span class="ad-tag" data-t="report">举报 ${fmtPts(m.reports)}</span>`);
    if (m.muted) tags.push(`<span class="ad-tag" data-t="mute">禁言中</span>`);
    if (num(m.pnl_today)) tags.push(`<span class="ad-tag">今日 ${num(m.pnl_today) > 0 ? '+' : ''}${fmtPts(m.pnl_today)}</span>`);
    const reason = (m.reject_reason || m.hidden_reason) ? `<div class="ad-reason">${esc(m.reject_reason || m.hidden_reason)}</div>` : '';
    const hideBtn = m.hidden
      ? `<button class="ad-btn ok" data-act="unhide" data-id="${fmtPts(m.id)}">恢复公开</button>`
      : `<button class="ad-btn danger" data-act="hide" data-id="${fmtPts(m.id)}">隐藏</button>`;
    const muteBtns = m.muted
      ? `<button class="ad-btn ok" data-act="unmute" data-user="${esc(m.user_id)}">解除禁言</button>`
      : `<button class="ad-btn" data-act="mute" data-user="${esc(m.user_id)}" data-hours="1">禁言 1h</button>
         <button class="ad-btn" data-act="mute" data-user="${esc(m.user_id)}" data-hours="24">1 天</button>
         <button class="ad-btn danger" data-act="mute" data-user="${esc(m.user_id)}" data-hours="0">永久</button>`;
    return `<article class="ad-row" data-hidden="${m.hidden ? 1 : 0}" data-bad="${m.status === 'rejected' || num(m.reports) > 0 ? 1 : 0}">
      <div class="ad-av">${avatarHtml(m.avatar, m.name)}</div>
      <div class="ad-head">
        <b>${esc(m.name || '?')}</b>
        <i>${esc(fHM.format(new Date(num(m.t) * 1000)))}</i>
        <i>#${esc(m.pub_id || '未公开')}</i>
        <i>uid ${esc(m.user_prefix)}</i>
        ${tags.join('')}
      </div>
      <div style="text-align:right"></div>
      <div class="ad-text">${esc(m.text)}</div>
      ${reason}
      <div class="ad-acts">${hideBtn}${muteBtns}</div>
    </article>`;
  }

  function letterRow(l) {
    const tags = [`<span class="ad-tag" data-t="${esc(l.status)}">${esc(STATUS_LABEL[l.status] || l.status)}</span>`];
    if (l.hidden) tags.push(`<span class="ad-tag" data-t="hidden">已隐藏</span>`);
    if (l.sender_muted) tags.push(`<span class="ad-tag" data-t="mute">发件人禁言中</span>`);
    if (l.read) tags.push(`<span class="ad-tag">已读</span>`);
    const reason = l.reject_reason || l.hidden_reason ? `<div class="ad-reason">${esc(l.reject_reason || l.hidden_reason)}</div>` : '';
    const hideBtn = l.hidden
      ? `<button class="ad-btn ok" data-act="unhide-letter" data-id="${esc(l.id)}">恢复送达</button>`
      : `<button class="ad-btn danger" data-act="hide-letter" data-id="${esc(l.id)}">隐藏</button>`;
    return `<article class="ad-row" data-hidden="${l.hidden ? 1 : 0}">
      <div class="ad-av">${avatarHtml(null, l.from_name)}</div>
      <div class="ad-head">
        <b>${esc(l.from_name)}</b><span style="color:var(--text-muted)">→</span><b>${esc(l.to_name)}</b>
        <i>${esc(fHM.format(new Date(num(l.t) * 1000)))}</i>
        <i>${esc(l.id)}</i>
        <i>${esc(l.sender_prefix)} → ${esc(l.recipient_prefix)}</i>
        ${tags.join('')}
      </div>
      <div style="text-align:right"></div>
      <div class="ad-text">${esc(l.text)}</div>
      ${reason}
      <div class="ad-acts">${hideBtn}
        <button class="ad-btn" data-act="mute" data-user="${esc(l.sender_id)}" data-hours="24">禁言发件人 1 天</button>
      </div>
    </article>`;
  }

  function muteRow(m) {
    return `<article class="ad-row">
      <div class="ad-av"></div>
      <div class="ad-head"><b>${esc(m.user_prefix)}</b>
        <span class="ad-tag" data-t="mute">${m.forever ? '永久' : '至 ' + esc(fHM.format(new Date(num(m.until) * 1000)))}</span>
        <i>${esc(m.user_id)}</i>
      </div>
      <div style="text-align:right"></div>
      <div class="ad-text" style="color:var(--text-secondary)">${esc(m.reason || '（没写理由）')}</div>
      <div class="ad-acts"><button class="ad-btn ok" data-act="unmute" data-user="${esc(m.user_id)}">解除</button></div>
    </article>`;
  }

  function renderChat(payload) {
    const msgs = payload.messages || [];
    S.messages = S.messages.concat(msgs);
    S.lastBefore = msgs.length ? Math.min.apply(null, msgs.map((x) => num(x.id))) : S.lastBefore;
    $('#chatCount').textContent = `共 ${S.messages.length} 条${S.only ? '（已筛选）' : ''}`;
    $('#chatList').innerHTML = S.messages.length ? S.messages.map(chatRow).join('') : '<div class="ad-empty">这一天没有聊天记录</div>';
    $('#chatMore').hidden = msgs.length < 50 || msgs.length >= 2000;

    const letters = payload.letters || [];
    $('#letterCount').textContent = letters.length ? `共 ${letters.length} 封` : '';
    $('#letterList').innerHTML = letters.length ? letters.map(letterRow).join('') : '<div class="ad-empty">今天没有玩家密信</div>';

    const mutes = payload.mutes || [];
    $('#muteCount').textContent = mutes.length ? `共 ${mutes.length} 人` : '';
    $('#muteList').innerHTML = mutes.length ? mutes.map(muteRow).join('') : '<div class="ad-empty">现在没人被禁言</div>';

    $('#reviewHint').textContent = payload.review_enabled
      ? 'AI 审核在跑：新发言过审后才进公共列表。'
      : 'AI 审核没启用（没配 EXCHANGE_LLM_*），玩家发言会一直返回「审核繁忙」，这时隐藏/恢复就是唯一的人工通道。';
  }

  /* ---------------- 加载 ---------------- */
  async function loadStats() {
    const d = await api('/admin/stats?day=' + encodeURIComponent(S.day || ''));
    renderStats(d);
  }

  async function loadChat(reset) {
    if (reset) { S.messages = []; S.lastBefore = 0; }
    const q = [];
    if (S.day) q.push('day=' + encodeURIComponent(S.day));
    if (S.only) q.push('only=' + encodeURIComponent(S.only));
    if (!reset && S.lastBefore) q.push('before_id=' + S.lastBefore);
    q.push('limit=200');
    const d = await api('/admin/chat?' + q.join('&'));
    if (reset && d.day) { S.day = d.day; $('#dayPick').value = d.day; }
    renderChat(d);
  }

  async function boot() {
    if (!token()) {
      showGate('先登录', '这个页面用的是你浏览器里游戏页的登录令牌，现在还没登录。');
      return;
    }
    try {
      await loadStats();
      showMain();
      await loadChat(true);
    } catch (e) {
      if (e && (e.status === 404 || e.status === 401 || e.status === 403)) {
        showGate('需要管理员身份', '当前账号不是管理员（或者令牌过期了）。后端对非管理员统一返回 404。');
      } else {
        fail(e);
        showGate('连不上后端', (e && (e.message || e.code)) || '未知错误');
      }
    }
  }

  /* ---------------- 操作 ---------------- */
  async function act(el) {
    const a = el.dataset.act;
    if (!a) return;
    const id = el.dataset.id, user = el.dataset.user;
    if (a === 'hide' || a === 'unhide') {
      const hidden = a === 'hide';
      if (hidden && !confirm('隐藏这条发言？玩家那边立刻看不到了。')) return;
      el.disabled = true;
      try {
        await api(`/admin/chat/${id}/hide`, { method: 'POST', body: { hidden, reason: hidden ? '管理员手动隐藏' : '' } });
        toast(hidden ? '已隐藏' : '已恢复公开');
        await loadChat(true);
      } catch (e) { fail(e); el.disabled = false; }
      return;
    }
    if (a === 'hide-letter' || a === 'unhide-letter') {
      const hidden = a === 'hide-letter';
      if (hidden && !confirm('隐藏这封信？收信人那边立刻看不到了。')) return;
      el.disabled = true;
      try {
        await api(`/admin/pletters/${id}/hide`, { method: 'POST', body: { hidden, reason: hidden ? '管理员手动隐藏' : '' } });
        toast(hidden ? '密信已隐藏' : '密信已恢复送达');
        await loadChat(true);
      } catch (e) { fail(e); el.disabled = false; }
      return;
    }
    if (a === 'mute') {
      const hours = num(el.dataset.hours);
      const label = hours === 0 ? '永久禁言' : `禁言 ${hours} 小时`;
      if (!confirm(`${label}这个账号？`)) return;
      const reason = prompt('禁言理由（会写进库里，可留空）', '') || '';
      el.disabled = true;
      try {
        await api('/admin/mute', { method: 'POST', body: { user_id: user, hours, reason, hide_today: !!$('#hideToday').checked } });
        toast(`${label}已生效`);
        await loadChat(true);
      } catch (e) { fail(e); el.disabled = false; }
      return;
    }
    if (a === 'unmute') {
      el.disabled = true;
      try {
        await api('/admin/unmute', { method: 'POST', body: { user_id: user } });
        toast('已解除禁言');
        await loadChat(true);
      } catch (e) { fail(e); el.disabled = false; }
    }
  }

  /* ---------------- 事件 ---------------- */
  $('#adMain').addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-act]');
    if (btn) { ev.preventDefault(); act(btn); }
  });

  $('#chatFilters').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-only]');
    if (!b) return;
    S.only = b.dataset.only || '';
    Array.from($('#chatFilters').children).forEach((x) => x.classList.toggle('on', x === b));
    loadChat(true).catch(fail);
  });

  $('#refreshBtn').addEventListener('click', () => { loadStats().catch(fail); loadChat(true).catch(fail); });
  $('#chatMore').addEventListener('click', () => { loadChat(false).catch(fail); });

  $('#dayPick').addEventListener('change', () => {
    S.day = $('#dayPick').value || S.day;
    loadStats().catch(fail);
    loadChat(true).catch(fail);
  });

  $('#loginBtn').addEventListener('click', async () => {
    const name = ($('#loginName').value || '').trim();
    const password = ($('#loginPw').value || '');
    const pw = AUTH.mode === 'password';

    async function tryLogin(otp) {
      const body = pw ? { name, password } : { name };
      if (otp) body.code = otp;
      const r = await fetch(ORIGIN + (pw ? '/api/auth/login' : '/api/demo/login'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!r.ok) throw { status: r.status, message: (j && (j.detail || j.message)) || '登录失败' };
      return j;
    }

    try {
      if (!name) { toast('先填账号名', true); return; }
      if (pw && !password) { toast('还要填密码', true); return; }
      let j;
      try {
        j = await tryLogin('');
      } catch (e) {
        // 428：这个名字就是管理员账号 → 弹窗要一次动态码授权
        if (e.status !== 428) throw e;
        const otp = await askCode(e.message);
        j = await tryLogin(otp);
      }
      localStorage.setItem(TOKEN_KEYS[0], JSON.stringify(j.token));
      localStorage.setItem(TOKEN_KEYS[1], JSON.stringify(j.token));
      localStorage.setItem(TOKEN_KEYS[2], j.token);
      if (!j.user || !j.user.is_admin) {
        toast('登录成功，但这个账号不是管理员，去 exchange.html 里换 admin 登录', true);
        return;
      }
      toast('已登录：' + (j.user.name || name));
      boot();
    } catch (e) { fail(e && e.message === '已取消' ? { message: '已取消，没有登录' } : e); }
  });

  // 首次引导：管理员账号名 + 密钥 + 可选密码
  $('#setupOkBtn').addEventListener('click', async () => {
    const username = ($('#setupUser') ? $('#setupUser').value : 'admin' || '').trim() || 'admin';
    const code = ($('#setupCode').value || '').trim();
    const password = ($('#setupPw').value || '');
    if (!setupInfo || !setupInfo.secret) { toast('密钥还没加载出来，刷新页面再来', true); return; }
    if (!username) { toast('先填管理员账号名', true); return; }
    if (!/^[\w\u4e00-\u9fa5-]{1,20}$/.test(username)) { toast('账号名 1–20 个字，只能用中文/字母/数字/下划线/横线', true); return; }
    if (!/^\d{6}$/.test(code)) { toast('填验证器上那 6 位数字', true); return; }
    if (password && (password.length < 8 || password.length > 64)) { toast('密码要 8–64 位', true); return; }
    try {
      const r = await fetch(ORIGIN + '/api/auth/admin-setup', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: setupInfo.secret, code, username, password }),
      });
      const j = await r.json();
      if (!r.ok) throw { message: (j && (j.detail || j.message)) || '配置失败' };
      AUTH.setupNeeded = false;
      AUTH.adminTotp = true;
      AUTH.username = (j && j.admin_username) || username;
      $('#adSetup').hidden = true;
      $('#adLoginBox').hidden = false;
      $('#gateTitle').textContent = '需要管理员身份';
      $('#gateText').textContent = '密钥已配好，现在只凭动态码就能进后台。';
      await loadAuth();
      toast('配好了' + (j.password ? '（密码也设上了）' : '') + '，填动态码登录吧');
    } catch (e) { fail(e); }
  });

  $('#themeToggle').addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = cur;
    try { localStorage.setItem(THEME_KEY, cur); } catch (_) { /* 隐私模式 */ }
  });

  loadAuth().then(boot);
})();