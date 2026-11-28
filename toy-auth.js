/* B站 Toy 登录适配（toy-auth.js）
 * ------------------------------------------------------------------
 * 在 B站 Toy 容器里：用 toy.getUserProfile() 拿到「昵称 / 头像 / 当前 Toy 内用户标识」，
 *   POST /api/toy/login 换成站点自己的 token。拿不到 UID，也不能跨 Toy 认人（符合平台约定）。
 * 在普通浏览器里：原样退回 wechat-auth.js 的 demo / 密码登录，什么都不变。
 *
 * 加载顺序：必须在 wechat-auth.js 之后（会包一层 window.BlockForgeWechatLogin.mount）。
 */
(function () {
  var ORIGIN = (typeof window !== 'undefined' && window.JSMS_ORIGIN) || '';
  var sdk = typeof window !== 'undefined' ? window.toy : null;
  var toyOk = null; // null = 还没判定，false = 不支持，true = 支持
  var busy = false;

  function support() {
    if (toyOk !== null) return Promise.resolve(toyOk);
    if (!sdk || typeof sdk.isSupport !== 'function') { toyOk = false; return Promise.resolve(false); }
    return Promise.resolve()
      .then(function () { return sdk.isSupport('getUserProfile'); })
      .then(function (v) { toyOk = !!v; return toyOk; })
      .catch(function () { toyOk = false; return false; });
  }

  function post(url, body) {
    return fetch(ORIGIN + url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.text().then(function (t) {
        var j = {};
        try { j = JSON.parse(t || '{}'); } catch (e) { /* 非 JSON 就当空 */ }
        if (!r.ok) {
          var err = new Error((j && (j.detail || j.message)) || ('HTTP ' + r.status));
          err.status = r.status;
          throw err;
        }
        return j;
      });
    });
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '"', "'": '&#39;' }[c];
    });
  }

  function mountToy(host, opts) {
    host.innerHTML =
      '<div class="demo-login">' +
      '  <p class="demo-login-note">在 B站里打开，可以直接用 B站账号进入。只会拿到你在这个 Toy 里显示的昵称、头像，以及一个只在本 Toy 有效的小号码——拿不到 UID，也不能跨 Toy 认出你。</p>' +
      '  <button type="button" class="toy-login-go">用 B站账号进入</button>' +
      '  <p class="demo-login-err" hidden></p>' +
      '</div>';
    var btn = host.querySelector('.toy-login-go');
    var err = host.querySelector('.demo-login-err');
    if (!btn) return null;

    btn.addEventListener('click', function () {
      if (busy) return;
      busy = true;
      btn.disabled = true;
      var was = btn.textContent;
      btn.textContent = '正在获取 B站身份…';
      err.hidden = true;
      Promise.resolve()
        .then(function () { return sdk.getUserProfile(); })
        .then(function (p) {
          p = p || {};
          if (!p.toyOpenId && !p.nickname) throw new Error('没拿到 B站身份，重试一下');
          return post('/api/toy/login', {
            open_id: p.toyOpenId || '',
            nickname: p.nickname || '',
            avatar: p.avatar || ''
          });
        })
        .then(function (j) {
          if (opts && typeof opts.onSuccess === 'function') opts.onSuccess({ token: j.token, user: j.user });
        })
        .catch(function (x) {
          err.hidden = false;
          err.textContent = (x && x.message) || '登录失败，重试一下';
        })
        .then(function () { busy = false; btn.disabled = false; btn.textContent = was; });
    });

    return { destroy: function () { host.innerHTML = ''; } };
  }

  var lib = window.BlockForgeWechatLogin;
  if (!lib || typeof lib.mount !== 'function') return;

  var origMount = lib.mount;
  lib.mount = function (host, opts) {
    support().then(function (ok) {
      if (ok) mountToy(host, opts);
      else origMount.call(lib, host, opts);
    });
    return { destroy: function () { host.innerHTML = ''; } };
  };

  window.JSMS_TOY = { support: support, esc: esc, post: post };
})();