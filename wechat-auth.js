/* 演示替身：线上这里是 AutoMods 的微信扫码登录组件。
 * 页面只用到 window.BlockForgeWechatLogin.mount(host, { onSuccess })。
 *
 * 两种模式由后端 GET /api/auth/config 决定：
 *   mode=demo      → 「填个名字就进」（POST /api/demo/login），本地开发用
 *   mode=password  → 「名字 + 密码 + 6 位动态码」（POST /api/auth/login，TOTP 二次验证）；
 *                    注册走 POST /api/auth/register，注册完直接给 TOTP 密钥 + otpauth 链接。
 */
(function () {
  'use strict';

  var ORIGIN = (typeof window !== 'undefined' && window.JSMS_ORIGIN) || '';
  var cfg = null;
  var cfgPromise = null;

  function loadConfig() {
    if (cfg) return Promise.resolve(cfg);
    if (!cfgPromise) {
      cfgPromise = fetch(ORIGIN + '/api/auth/config', { headers: { Accept: 'application/json' } })
        .then(function (r) { return r.ok ? r.json() : { mode: 'demo' }; })
        .then(function (j) { cfg = j || { mode: 'demo' }; return cfg; })
        .catch(function () { cfg = { mode: 'demo' }; return cfg; });
    }
    return cfgPromise;
  }

  function post(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) {
          var e = new Error(j.detail || j.message || '登录失败');
          e.status = r.status;          // 428 = 这个账号是管理员，还得再验一次动态码
          e.body = j;
          throw e;
        }
        return j;
      });
    });
  }

  function reloadConfig() {
    cfg = null; cfgPromise = null;
    return loadConfig();
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&#34;', "'": '&#39;' }[c];
    });
  }

  function mount(host, opts) {
    opts = opts || {};
    if (!host) return;
    host.innerHTML = '<p class="demo-login-err">正在读登录配置…</p>';

    loadConfig().then(function (c) {
      if (c.mode === 'password') mountPassword(host, opts, c);
      else mountDemo(host, opts, c);
    });
  }
  /* -------------------------- 弹窗：再验一次 6 位动态码（管理员重名登录用） */
  // 注意：登录框本身可能在一个 <dialog> 里（dialog 属于「顶层」，z-index 再大也压不住），
  // 所以遮罩要挂到最近的 dialog 上，而不是 document.body。
  function askCode(message, host) {
    return new Promise(function (resolve, reject) {
      var dlg = null;
      try { dlg = host && host.closest ? host.closest('dialog') : null; } catch (_) { dlg = null; }
      if (!dlg) dlg = document.querySelector('dialog[open]') || null;
      var root = dlg || document.body;
      var wrap = document.createElement('div');
      wrap.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,.58);'
        + 'display:flex;align-items:center;justify-content:center;z-index:2147483000';
      wrap.innerHTML =
        '<div style="background:#1f2430;color:#e8e8e8;border-radius:12px;padding:18px;'
        + 'width:min(320px,86vw);box-shadow:0 10px 30px rgba(0,0,0,.45);font-size:14px">' +
        '<p style="margin:0 0 12px;line-height:1.5">' + esc(message || '这个账号是管理员，请输入验证器上的 6 位动态码') + '</p>' +
        '<input class="otp" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="6 位动态码"'
        + ' style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #3a4252;'
        + 'background:#161a23;color:#fff;font-size:18px;letter-spacing:4px;text-align:center" />' +
        '<div style="display:flex;gap:8px;margin-top:12px">' +
        '<button class="cancel" type="button" style="flex:1;padding:10px;border-radius:8px;border:1px solid #3a4252;'
        + 'background:transparent;color:#bbb">取消</button>' +
        '<button class="ok" type="button" style="flex:1;padding:10px;border-radius:8px;border:0;'
        + 'background:#4b7bec;color:#fff">验证</button></div></div>';
      root.appendChild(wrap);
      var inp = wrap.querySelector('.otp');
      setTimeout(function () { inp.focus(); }, 80);
      function done(v) { wrap.parentNode && wrap.parentNode.removeChild(wrap); v ? resolve(v) : reject(new Error('已取消')); }
      wrap.querySelector('.ok').addEventListener('click', function () {
        var v = (inp.value || '').trim();
        if (!/^\d{6}$/.test(v)) { inp.style.borderColor = '#e74c3c'; inp.focus(); return; }
        done(v);
      });
      wrap.querySelector('.cancel').addEventListener('click', function () { done(''); });
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); wrap.querySelector('.ok').click(); }
      });
    });
  }

  /* ------------------------------ 首次部署引导：库里没有管理员账号时先让玩家设 */
  function mountSetup(host, opts) {
    host.innerHTML =
      '<form class="demo-login">' +
      '<p style="margin:0 0 10px;line-height:1.5">第一次在本机部署：先给管理员配一把动态码钥匙。' +
      '用验证器扫下面的二维码（或手输密钥），然后填个管理员账号名（不一定是 admin）。</p>' +
      '<div class="qr" style="width:164px;margin:0 0 10px;background:#fff;padding:8px;border-radius:8px">' +
      '<p style="margin:0;color:#666;font-size:12px">正在生成二维码…</p></div>' +
      '<label>密钥（手输用）<input name="s" readonly /></label>' +
      '<label>管理员账号名<input name="u" maxlength="20" autocomplete="off" value="admin" placeholder="1–20 个字，可以不是 admin" /></label>' +
      '<label>验证器上当前的 6 位数字<input name="c" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="6 位动态码" /></label>' +
      '<button type="submit">确认并开启</button><p class="demo-login-err" hidden></p></form>';
    var form = host.querySelector('form');
    var err = host.querySelector('.demo-login-err');
    var qr = form.querySelector('.qr');
    var info = null;

    function showErr(t) { err.textContent = t; err.hidden = false; }

    fetch(ORIGIN + '/api/auth/admin-setup', { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (j) {
        if (j && j.needed === false) {   // 别处已经配好了，直接回到登录
          reloadConfig().then(function (c) { mount(host, opts); });
          return;
        }
        info = j || {};
        form.s.value = info.secret || '';
        if (info.username) form.u.value = info.username;
        if (info.qr_svg) qr.innerHTML = info.qr_svg;
        else qr.innerHTML = '<p style="margin:0;color:#666;font-size:12px">（服务器没装 qrcode 包，只能手输上面那串密钥）</p>';
      })
      .catch(function () { showErr('拿不到密钥，刷新页面重试'); });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = form.u.value.trim();
      var code = form.c.value.trim();
      if (!info || !form.s.value) { showErr('密钥还没加载出来，等一秒再来'); return; }
      if (!/^[\w\u4e00-\u9fa5-]{1,20}$/.test(name)) { showErr('账号名 1–20 个字，只能用中文/字母/数字/下划线/横线'); form.u.focus(); return; }
      if (!/^\d{6}$/.test(code)) { showErr('填验证器上那 6 位数字'); form.c.focus(); return; }
      err.hidden = true;
      post(ORIGIN + '/api/auth/admin-setup', { secret: form.s.value, code: code, username: name })
        .then(function (j) {
          reloadConfig().then(function (c) {
            host.innerHTML = '<p class="demo-login-err">管理员账号「' + esc(name) + '」已设好。'
              + '以后用这个名字登录会再弹窗验一次动态码。</p>';
            setTimeout(function () { mount(host, opts); }, 1800);
          });
        })
        .catch(function (x) { showErr(x.message); });
    });
  }

  /* ---------------------------------------------------- 演示模式：填名字 */
  function mountDemo(host, opts, c) {
    if (c && c.admin_setup_needed) { mountSetup(host, opts); return; }
    host.innerHTML =
      '<form class="demo-login">' +
      '<label>演示登录：填个名字<input name="n" maxlength="20" autocomplete="off" placeholder="比如 小明" /></label>' +
      '<button type="submit">进入</button><p class="demo-login-err" hidden></p></form>';
    var form = host.querySelector('form');
    var err = host.querySelector('.demo-login-err');

    function send(codeTxt) {
      err.hidden = true;
      var body = { name: form.n.value.trim() };
      if (codeTxt) body.code = codeTxt;
      return post(ORIGIN + '/api/demo/login', body);
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = form.n.value.trim();
      if (!name) { form.n.focus(); return; }
      err.hidden = true;
      send('')
        .then(function (j) { if (opts.onSuccess) opts.onSuccess({ token: j.token, user: j.user }); })
        .catch(function (x) {
          if (x.status !== 428) { err.textContent = x.message; err.hidden = false; return; }
          // 名字撞上了管理员账号：弹窗再验一次 TOTP，过了才放行
          askCode(x.message, host).then(function (code2) {
            return send(code2).then(function (j) {
              if (opts.onSuccess) opts.onSuccess({ token: j.token, user: j.user });
            });
          }).catch(function (x2) {
            if (x2 && x2.message === '已取消') { err.textContent = '已取消，没有登录'; err.hidden = false; return; }
            err.textContent = (x2 && x2.message) || '验证失败'; err.hidden = false;
          });
        });
    });
  }


  /* ---------------------------------------------------- 密码模式：密码 + TOTP */
  function mountPassword(host, opts, c) {
    if (c && c.admin_setup_needed) { mountSetup(host, opts); return; }
    host.innerHTML =
      '<div class="demo-login">' +
      '  <div class="demo-login-tabs">' +
      '    <button type="button" data-tab="in" class="on">登录</button>' +
      '    <button type="button" data-tab="up"' + (c.register === 'closed' ? ' hidden' : '') + '>注册</button>' +
      '  </div>' +
      '  <form class="demo-login-pane" data-pane="in">' +
      '    <label>账号<input name="n" maxlength="20" autocomplete="username" placeholder="登录账号名" /></label>' +
      '    <label>密码<input name="p" type="password" autocomplete="current-password" placeholder="至少 8 位" /></label>' +
      '    <button type="submit">进入</button>' +
      '  </form>' +
      '  <form class="demo-login-pane" data-pane="up" hidden>' +
      '    <label>账号<input name="n" maxlength="20" autocomplete="off" placeholder="1–20 个字，之后就是游戏名" /></label>' +
      '    <label>密码<input name="p" type="password" autocomplete="new-password" placeholder="8–64 位" /></label>' +
      '    <button type="submit">注册并拿验证器密钥</button>' +
      '  </form>' +
      '  <div class="demo-login-key" hidden></div>' +
      '  <p class="demo-login-err" hidden></p>' +
      '</div>';

    var box = host.querySelector('.demo-login');
    var err = host.querySelector('.demo-login-err');
    var keyBox = host.querySelector('.demo-login-key');
    var paneIn = host.querySelector('[data-pane="in"]');
    var paneUp = host.querySelector('[data-pane="up"]');
    var tabIn = host.querySelector('[data-tab="in"]');
    var tabUp = host.querySelector('[data-tab="up"]');

    function fail(x) { err.textContent = x && x.message ? x.message : '出错了'; err.hidden = false; }
    function clearErr() { err.hidden = true; }

    (box.querySelector('.demo-login-tabs')).addEventListener('click', function (e) {
      var b = e.target.closest('[data-tab]');
      if (!b) return;
      var up = b.dataset.tab === 'up';
      tabIn.classList.toggle('on', !up);
      tabUp.classList.toggle('on', up);
      paneIn.hidden = up;
      paneUp.hidden = !up;
      clearErr();
    });

    paneIn.addEventListener('submit', function (e) {
      e.preventDefault();
      var n = paneIn.n.value.trim(), p = paneIn.p.value;
      if (!n || !p) { paneIn.n.focus(); return; }
      clearErr();
      function send(otp) {
        return post(ORIGIN + '/api/auth/login', { name: n, password: p, code: otp || '' })
          .then(function (j) { if (opts.onSuccess) opts.onSuccess({ token: j.token, user: j.user }); });
      }
      send('').catch(function (x) {
        if (x.status !== 428) { fail(x); return; }
        // 名字是管理员账号：弹窗再验一次动态码
        askCode(x.message, host).then(function (c2) {
          return send(c2);
        }).catch(function (x2) {
          fail(x2 && x2.message === '已取消' ? { message: '已取消，没有登录' } : x2);
        });
      });
    });

    paneUp.addEventListener('submit', function (e) {
      e.preventDefault();
      var n = paneUp.n.value.trim(), p = paneUp.p.value;
      if (!n || !p) { paneUp.n.focus(); return; }
      clearErr();
      post(ORIGIN + '/api/auth/register', { name: n, password: p })
        .then(function (j) {
          keyBox.hidden = false;
          keyBox.innerHTML =
            '<p class="demo-login-note">' + esc(j.note || '') + '</p>' +
            '<p class="demo-login-secret">' + esc(j.secret) + '</p>' +
            '<a class="demo-login-otp" href="' + esc(j.otpauth) + '">在验证器 App 里打开</a>' +
            '<button type="button" class="demo-login-goto">我配好了，去登录</button>' +
            '<p class="demo-login-note">这串密钥只显示这一次，建议先截图；丢了只能找管理员重置。</p>';
          box.querySelector('.demo-login-goto').addEventListener('click', function () {
            paneIn.n.value = n;
            tabIn.classList.add('on');
            tabUp.classList.remove('on');
            paneIn.hidden = false;
            paneUp.hidden = true;
            paneIn.n.focus();
          });
        })
        .catch(fail);
    });
  }

  window.BlockForgeWechatLogin = { mount: mount, reloadConfig: function () { cfg = null; cfgPromise = null; } };
})();