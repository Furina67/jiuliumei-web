/* 方块交易所 · exchange.js
 *
 * 一张独立页面，只靠轮询（不用 WebSocket）：
 *   行情 ticks 3 秒、新闻 / 聊天 5 秒、持仓 5 秒（没持仓时 20 秒）、状态 15 秒、
 *   多空比 20 秒、信箱 15 秒、排行榜 60 秒。切到别的标签页就全部暂停，回来立刻补一次。
 *
 * 接口见 SPEC.md §4（前缀 /api/exchange）。字段名有出入的地方都做了兜底，
 * 具体假设写在 docs/requests-E.md。
 *
 * 图片：/exchange/assets/<key>.png（美术 agent F 出图）。没图时露出 CSS / 像素兜底，
 * 加载失败的键记下来不再请求。 */
(function () {
  'use strict';

  const ORIGIN = (typeof window !== 'undefined' && window.JSMS_ORIGIN) || '';
  const API = ORIGIN + '/api/exchange';
  const ASSET = (typeof window !== 'undefined' && window.JSMS_ASSET) || '/exchange/assets/';
  const TOKEN_KEYS = ['blockforge.authToken', 'blockforge.sessionToken', 'bf_token'];
  const INSTS = ['emerald', 'gold', 'diamond', 'netherite'];
  const META = {
    emerald: { name: '绿宝石', vol: '低波动', color: '#3ccf6b' },
    gold: { name: '金锭', vol: '中波动', color: '#f2c230' },
    diamond: { name: '钻石', vol: '高波动', color: '#5fe3e0' },
    netherite: { name: '下界合金', vol: '超高波动', color: '#9a7f8c' },
  };
  const KINDS = {
    official: { label: '官方', badge: 'badge_official', cls: 'k-official' },
    report: { label: '就业报告', badge: 'badge_report', cls: 'k-report' },
    rumor: { label: '小道消息', badge: 'badge_rumor', cls: 'k-rumor' },
    overnight: { label: '隔夜', badge: 'badge_overnight', cls: 'k-overnight' },
  };
  const TF_SEC = { '1m': 60, '5m': 300, '15m': 900 };
  const MARGIN_MIN = 50;
  const MARGIN_MAX = 5000;
  const MAX_OPEN = 3;
  const LIQ_LOSS = 0.8; // 亏到只剩 20% 保证金就强平
  const CHAT_MAX = 20;
  const CHAT_COOLDOWN = 60;
  const MINUS = '−';

  const ERRORS = {
    closed: '休市中，09:00 开盘后才能下单',
    beta: '久留美模拟器内测中，即将开放',
    not_logged_in: '请先登录',
    free_insufficient: '免费积分不够（交易所只能用免费积分）',
    too_many: '最多同时持有 3 单，先平掉一个吧',
    margin_range: '保证金要在 50–5000 之间',
    daily_cap: '今天已经赚到 20,000 上限，明天再来开新仓（现在只能平仓）',
    bad_sl_tp: '止损 / 止盈价位不对：做多时止损要低于现价、止盈要高于现价；做空反过来',
    blocked: '这句话发不出去',
    cooldown: '说得太快了，10 秒一句',
    too_fast: '说得太快了，10 秒一句',
    muted: '你被禁言了',
    review_busy: '审核繁忙，这条没发出去，稍后再试',
    inbox_full: 'TA 今天的信箱满了',
    cannot_chat: '今天下过单才能发言',
    not_trader: '今天开过至少一单才能发言',
    self: '不能举报自己',
    network: '网络连不上，稍后再试',
  };
  const CLOSE_REASONS = {
    manual: '手动平仓', user: '手动平仓', close: '手动平仓',
    sl: '止损', stop_loss: '止损', stop: '止损',
    tp: '止盈', take_profit: '止盈',
    liquidation: '爆仓', liquidated: '爆仓', liq: '爆仓',
    eod: '收盘强平', session_close: '收盘强平', market_close: '收盘强平', forced: '收盘强平', force: '收盘强平', force_close: '收盘强平',
  };

  /* ------------------------------------------------------------------
     小工具
     ------------------------------------------------------------------ */
  const $ = (s, root) => (root || document).querySelector(s);

  // 聊天板块已整体移除：DOM 不在时所有聊天逻辑静默跳过
  const CHAT_ON = !!document.getElementById('chatPanel');
  const $$ = (s, root) => Array.from((root || document).querySelectorAll(s));
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const numOrNull = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* 隐私模式 */ } },
  };

  const NF2 = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const NF0 = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
  const fmtPx = (v) => (v == null || !Number.isFinite(Number(v)) ? '--' : NF2.format(Number(v)));
  const fmtPts = (v) => NF0.format(Math.round(num(v)));
  const fmtSigned = (v) => { const n = Math.round(num(v)); return n > 0 ? '+' + NF0.format(n) : n < 0 ? MINUS + NF0.format(-n) : '0'; };
  const fmtPct = (v, d = 2) => { const n = num(v); const s = Math.abs(n).toFixed(d); return (n > 0 ? '+' : n < 0 ? MINUS : '') + s + '%'; };
  const sgnCls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : 'flat');
  const instName = (id) => (S.instMeta[id] && S.instMeta[id].name) || (META[id] && META[id].name) || id || '';
  const round2 = (v) => Math.round(v * 100) / 100;

  // 时间：接口可能给 epoch 秒、epoch 毫秒或 ISO 字符串，统一成毫秒
  function toMs(v) {
    if (v === null || v === undefined || v === '') return NaN;
    if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
    const s = String(v).trim();
    if (/^\d+(\.\d+)?$/.test(s)) { const n = Number(s); return n > 1e12 ? n : n * 1000; }
    return Date.parse(s);
  }
  const BJ = 'Asia/Shanghai';
  const fHM = new Intl.DateTimeFormat('zh-CN', { timeZone: BJ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const fMD = new Intl.DateTimeFormat('zh-CN', { timeZone: BJ, month: 'numeric', day: 'numeric' });
  const fParts = new Intl.DateTimeFormat('en-CA', { timeZone: BJ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  function bj(ms) { const o = {}; for (const p of fParts.formatToParts(new Date(ms))) o[p.type] = p.value; return o; }
  const dayKey = (ms) => { const p = bj(ms); return `${p.year}-${p.month}-${p.day}`; };
  const hm = (ms) => (Number.isFinite(ms) ? fHM.format(new Date(ms)) : '');
  function when(ms) {
    if (!Number.isFinite(ms)) return '';
    const today = dayKey(nowMs());
    const d = dayKey(ms);
    if (d === today) return hm(ms);
    if (d === dayKey(nowMs() - 86400000)) return '昨天 ' + hm(ms);
    if (d === dayKey(nowMs() + 86400000)) return '明天 ' + hm(ms);
    return fMD.format(new Date(ms)) + ' ' + hm(ms);
  }
  function hms(ms) {
    if (!Number.isFinite(ms) || ms < 0) ms = 0;
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
  }
  // 北京时间某天 hh:mm 对应的毫秒（北京没有夏令时，固定 +08:00）
  function bjAt(ms, h, m) { const p = bj(ms); return Date.parse(`${p.year}-${p.month}-${p.day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+08:00`); }
  const nowMs = () => Date.now() + S.offset;

  function hashHue(s) { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) >>> 0; return h % 360; }

  /* ------------------------------------------------------------------
     像素兜底图标（没有美术图的时候用；美术图到了会盖在上面）
     ------------------------------------------------------------------ */
  const PIX = {
    emerald: { pal: { a: '#08401d', b: '#138a3d', c: '#2fc463', d: '#8af0a8', e: '#e4ffe9' }, rows: ['....aa....', '...abca...', '..abcdca..', '.abcddcca.', 'abcdeedcca', 'abccddccba', '.abccccba.', '..abccba..', '...abba...', '....aa....'] },
    gold: { pal: { a: '#5a3c00', b: '#b07d0c', c: '#f0bf2a', d: '#fff0a0' }, rows: ['...aaaaaa...', '..adddddca..', '.addcccccbba', 'adcccccccbba', 'abbbbbbbbbba', '.aaaaaaaaaa.'] },
    diamond: { pal: { a: '#0b3f46', b: '#1a9f9a', c: '#4fd9d4', d: '#a8fff8', e: '#ffffff' }, rows: ['..aaaaaa..', '.abddddca.', 'abdeeddcca', 'abcddddcca', '.abccccca.', '..abccca..', '...abca...', '....aa....'] },
    netherite: { pal: { a: '#0c080a', b: '#2e2529', c: '#4a3d44', d: '#857380' }, rows: ['...aaaaaa...', '..adddddca..', '.addcccccbba', 'adcccccccbba', 'abbbbbbbbbba', '.aaaaaaaaaa.'] },
    tb_trade: { pal: { a: '#55ff55', b: '#ff5555', c: '#9a9aa0' }, rows: ['....b.....', '....b...a.', '.a..bb..a.', '.a.bbb.aaa', 'aaa.bb.aaa', 'aaa.b..aaa', 'aaa.b...a.', '.a......a.', '.a........', 'cccccccccc'] },
    tb_news: { pal: { a: '#cfcfcf', b: '#f4f0e0', c: '#e0322a', d: '#7a7a7a' }, rows: ['aaaaaaaaaa', 'abbbbbbbba', 'abccbdddba', 'abccbbbbba', 'abbbbbbbba', 'abddddddba', 'abbbbbbbba', 'abddddddba', 'abbbbbbbba', 'aaaaaaaaaa'] },
    tb_chat: { pal: { a: '#cfcfcf', b: '#f4f4f4', c: '#3a3a3a' }, rows: ['.aaaaaaaa.', 'abbbbbbbba', 'abbbbbbbba', 'abcbbcbbca', 'abbbbbbbba', '.aaabaaaa.', '...ab.....', '...a......'] },
    tb_board: { pal: { b: '#ffd84a', c: '#fff3b8', d: '#a86f10' }, rows: ['.bbbbbbbb.', 'bbbccbbbbb', 'b.bccbbb.b', 'b.bbbbbb.b', '.bbbbbbbb.', '..bbbbbb..', '....bb....', '....bb....', '..dddddd..', '..dddddd..'] },
    tb_mail: { pal: { a: '#c9a46a', b: '#f3e6c4', c: '#8a5c2a', r: '#d0302a' }, rows: ['aaaaaaaaaa', 'acbbbbbbca', 'abcbbbbcba', 'abbcbbcbba', 'abbbcrcbba', 'abbbbrbbba', 'abbbbbbbba', 'aaaaaaaaaa'] },
  };
  const pixCache = {};
  function pixUrl(key) {
    if (pixCache[key]) return pixCache[key];
    const m = PIX[key];
    if (!m) return '';
    const h = m.rows.length, w = Math.max(...m.rows.map((r) => r.length));
    const size = Math.max(w, h), ox = Math.floor((size - w) / 2), oy = Math.floor((size - h) / 2);
    let rects = '';
    m.rows.forEach((row, y) => { for (let x = 0; x < row.length; x++) { const c = m.pal[row[x]]; if (c) rects += `<rect x="${x + ox}" y="${y + oy}" width="1" height="1" fill="${c}"/>`; } });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">${rects}</svg>`;
    pixCache[key] = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
    return pixCache[key];
  }

  // 美术图：加载失败的键记住，之后不再请求；加载成功把兜底藏掉
  const artMissing = new Set();
  const artLoaded = new Set();
  function art(key, cls) {
    if (!key || artMissing.has(key)) return '';
    return `<img src="${ASSET}${encodeURIComponent(key)}.png" alt="" draggable="false" data-k="${esc(key)}"${cls ? ` class="${cls}"` : ''} />`;
  }
  document.addEventListener('error', (e) => {
    const t = e.target;
    if (!t || t.tagName !== 'IMG' || !t.dataset || !t.dataset.k) return;
    artMissing.add(t.dataset.k);
    const p = t.parentElement;
    t.remove();
    if (p) { p.classList.remove('has-img'); p.classList.remove('img-ok'); }
  }, true);
  document.addEventListener('load', (e) => {
    const t = e.target;
    if (!t || t.tagName !== 'IMG' || !t.dataset || !t.dataset.k) return;
    artLoaded.add(t.dataset.k);
    const p = t.parentElement;
    if (p && (p.classList.contains('ex-ico') || p.classList.contains('ex-av'))) { p.classList.add('img-ok'); if (p.classList.contains('ex-ico')) p.style.backgroundImage = 'none'; }
  }, true);
  function probe(key) {
    return new Promise((resolve) => {
      if (artLoaded.has(key)) return resolve(true);
      if (artMissing.has(key)) return resolve(false);
      const im = new Image();
      im.onload = () => { artLoaded.add(key); resolve(true); };
      im.onerror = () => { artMissing.add(key); resolve(false); };
      im.src = `${ASSET}${encodeURIComponent(key)}.png`;
    });
  }
  function instIcon(id, extra) {
    const bg = artLoaded.has('inst_' + id) ? 'none' : pixUrl(id);
    return `<span class="ex-ico${extra ? ' ' + extra : ''}" data-inst="${esc(id)}" style="background-image:${bg}">${art('inst_' + id)}</span>`;
  }
  function avatar(key, name) {
    const ch = String(name || '?').replace(/^好兄弟\s*/, '').trim().charAt(0) || '?';
    const hue = hashHue(name || key || '');
    return `<span class="ex-av${artLoaded.has(key) ? ' img-ok' : ''}" style="--av:hsl(${hue} 42% 36%)">${esc(ch)}${art(key)}</span>`;
  }
  // 玩家头像：键 pa_XX → /exchange/assets/pa_XX.png；
  // 没图时按键生成一张 8×8 的像素脸，同一个键永远一样
  const SKINS = ['#f2c6a0', '#e0a878', '#c68a5a', '#9a6440', '#f5d8c8', '#86b86a', '#b9a4d6'];
  const HAIRS = ['#3b2414', '#6b4423', '#d8b860', '#1c1c1c', '#a83a2a', '#8a8a8a', '#4a2a6a', '#2a5a8a'];
  const EYES = ['#3a6ad0', '#2a8a3a', '#5a3a1a', '#222222', '#8a2ad0', '#c03030'];
  const faceCache = {};
  function pixFace(seed) {
    seed = String(seed || '?');
    if (faceCache[seed]) return faceCache[seed];
    let h = hashHue(seed) * 7919 + seed.length;
    const pick = (arr) => { h = (h * 1103515245 + 12345) >>> 0; return arr[(h >>> 8) % arr.length]; };
    const pal = { h: pick(HAIRS), s: pick(SKINS), w: '#ffffff', e: pick(EYES), n: '#00000033', m: '#7a3a2a' };
    const beard = (h >>> 3) % 4 === 0;
    const fringe = (h >>> 5) % 2 === 0;
    const rows = ['hhhhhhhh', fringe ? 'hhhhhhhh' : 'hhshhshh', 'hssssssh', 'ssssssss', 'swesswes', 'sssnnsss', beard ? 'hhmmmmhh' : 'ssmmmmss', beard ? 'hhhhhhhh' : 'ssssssss'];
    let rects = '';
    rows.forEach((row, y) => { for (let x = 0; x < 8; x++) { const c = pal[row[x]]; if (c) rects += `<rect x="${x}" y="${y}" width="1" height="1" fill="${c}"/>`; } });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" shape-rendering="crispEdges">${rects}</svg>`;
    faceCache[seed] = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
    return faceCache[seed];
  }
  function playerAvatar(key, name, url) {
    // B站头像：avatar / avatar_url 可能是完整图片地址（带不带协议都行），直接铺满圆框
    const u = (typeof url === 'string' && url) || (typeof key === 'string' && (/^https?:/.test(key) || key.indexOf('//') === 0) ? key : '');
    if (u) {
      const src = u.indexOf('//') === 0 ? 'https:' + u : u;
      return `<span class="ex-av ex-pa img-ok photo" style="background-image:url('${esc(src)}')"></span>`;
    }
    const k = key || '';
    const ok = k && artLoaded.has(k);
    return `<span class="ex-av ex-pa${ok ? ' img-ok' : ''}" style="background-image:${ok ? 'none' : pixFace(key || name)}">${k ? art(k) : ''}</span>`;
  }
  function stampHtml(kind, extraCls) {
    const map = {
      confirmed: { key: 'stamp_confirmed', cls: 'ok', text: '证实 ✓' },
      denied: { key: 'stamp_denied', cls: 'bad', text: '辟谣 ✗' },
      hit: { key: 'stamp_hit', cls: 'ok', text: '应验 ✓' },
      miss: { key: 'stamp_miss', cls: 'bad', text: '打脸 ✗' },
      liquidated: { key: 'stamp_liquidated', cls: 'liq', text: '爆仓' },
      pending: { key: '', cls: 'pending', text: '待证实' },
      waiting: { key: '', cls: 'pending', text: '待揭晓' },
    };
    const m = map[kind];
    if (!m) return '';
    const im = m.key ? art(m.key) : '';
    return `<span class="ex-stamp ${m.cls}${im ? ' has-img' : ''}${extraCls ? ' ' + extraCls : ''}">${im}<span>${m.text}</span></span>`;
  }

  /* ------------------------------------------------------------------
     状态
     ------------------------------------------------------------------ */
  const S = {
    offset: 0,
    status: null,
    me: null,
    loggedIn: false,
    open: false,
    gate: '',
    instMeta: {},
    quotes: {},
    dayOpen: {},
    lastTick: {},
    tickSince: 0,
    cur: 'diamond',
    tf: '1m',
    side: 'long',
    lev: 5,
    margin: 500,
    positions: [],
    today: [],
    posTab: 'open',
    posUi: {}, // id -> 'confirm' | 'edit'
    news: [],
    newsMaxT: 0,
    newsReady: false,
    newsFilter: 'all',
    newsFullAt: 0,
    wantFullNews: false,
    newsLocked: null,        // null=还没判定；true=未关注锁住；false=可看
    chatFullAt: 0,
    wantFullChat: false,
    todayAt: 0,
    wantToday: false,
    reloadedFor: 0,
    chat: [],
    chatLastId: null,
    chatReady: false,
    chatCooldownUntil: 0,
    votes: {},
    board: null, boardPeriod: 'day', boardSyncAt: 0, boardSyncFail: 0,
    letters: [],
    lettersReady: false,
    mailTab: 'in',
    sent: [],
    sentReady: false,
    sentMissing: false,
    netFails: 0,
    hiddenAt: 0,
    view: 'trade',
    badges: { news: 0, chat: 0 },
    posOpen: {}, // 持仓行展开：id -> true（跨 5 秒重画保留，计入 posSignature）
    newsOpen: {}, // 新闻卡展开：id -> true
    boardAll: false, // 榜单看全部
    chatUnseen: 0, // 电脑上聊天收起时攒的新消息数
    readyFired: false,
    readyDetail: null,
  };
  // 折叠状态（聊天收起、止损止盈展开、费用明细展开、社区面板标签），读不到就用默认值
  const FOLD_KEY = 'exch.fold';
  const fold = (() => {
    const d = { chat: false, sltp: false, more: false, comm: 'board' };
    const v = store.get(FOLD_KEY, null);
    if (v && typeof v === 'object') {
      if (typeof v.chat === 'boolean') d.chat = v.chat;
      if (typeof v.sltp === 'boolean') d.sltp = v.sltp;
      if (typeof v.more === 'boolean') d.more = v.more;
      if (['board', 'votes', 'mail'].includes(v.comm)) d.comm = v.comm;
    }
    return d;
  })();
  const saveFold = () => store.set(FOLD_KEY, fold);
  try { S.cur = INSTS.includes(sessionStorage.getItem('exch.cur')) ? sessionStorage.getItem('exch.cur') : 'diamond'; } catch (_) { /* noop */ }
  S.lev = store.get('exch.lev', 5);
  if (![1, 2, 5, 10, 20].includes(S.lev)) S.lev = 5;
  S.margin = clamp(Math.round(num(store.get('exch.margin', 500))) || 500, MARGIN_MIN, MARGIN_MAX);
  S.tf = TF_SEC[store.get('exch.tf', '1m')] ? store.get('exch.tf', '1m') : '1m';

  function readToken() {
    for (const k of TOKEN_KEYS) {
      try { const v = localStorage.getItem(k) || sessionStorage.getItem(k); if (v) return v; } catch (_) { /* noop */ }
    }
    return '';
  }

  class ApiError extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
  }
  async function api(path, opts) {
    opts = opts || {};
    const headers = { Accept: 'application/json' };
    const token = readToken();
    if (token) headers.Authorization = 'Bearer ' + token;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    let r;
    try {
      r = await fetch(API + path, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined, cache: 'no-store', credentials: 'same-origin' });
    } catch (_) {
      throw new ApiError(0, 'network', ERRORS.network);
    }
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!r.ok) {
      const d = data && typeof data === 'object' ? (data.detail && typeof data.detail === 'object' && !Array.isArray(data.detail) ? data.detail : data) : {};
      let code = d.code || '';
      if (!code && r.status === 401) code = 'not_logged_in';
      if (!code) code = 'http_' + r.status;
      let msg = d.message || (data && typeof data.detail === 'string' ? data.detail : '') || ERRORS[code] || `请求失败（${r.status}）`;
      if (code === 'blocked' && msg && msg.indexOf('发不出去') < 0) msg = '这句话发不出去：' + msg;
      throw new ApiError(r.status, code, msg);
    }
    return data;
  }

  /* ------------------------------------------------------------------
     提示
     ------------------------------------------------------------------ */
  let toastTimer = 0;
  function toast(msg, kind) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'ex-toast' + (kind ? ' ' + kind : '');
    el.hidden = false;
    // 重新触发动画
    void el.offsetWidth;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'bad' ? 4200 : 3000);
  }

  function netOk() { S.netFails = 0; $('#netWarn').hidden = true; }
  function netBad() { S.netFails += 1; if (S.netFails >= 2) $('#netWarn').hidden = false; }
  function handlePollError(err) {
    if (!(err instanceof ApiError)) { console.warn('[exchange]', err); return; }
    if (err.code === 'beta') { showGate('beta'); return; }
    if (err.status === 0 || err.status >= 500) { netBad(); return; }
    if (err.status === 401 && S.loggedIn) { S.loggedIn = false; renderMe(); renderOrder(); renderPositions(); renderLetters(); renderChatForm(); }
  }

  /* ------------------------------------------------------------------
     K 线图（自己画，canvas，按设备像素对齐保证线条清晰）
     ------------------------------------------------------------------ */
  const Chart = {
    box: null, canvas: null, ctx: null, legend: null,
    w: 0, h: 0, dpr: 1,
    candles: [], tfSec: 60,
    step: 9, offset: 0,
    hover: null, drag: null, touchTimer: 0,
    colors: null, raf: 0,
    axisW: 66, axisH: 22, padTop: 26, padBottom: 12,

    init() {
      this.box = $('#chartBox');
      this.canvas = $('#chartCanvas');
      this.ctx = this.canvas.getContext('2d');
      this.legend = $('#chartLegend');
      this.step = clamp(num(store.get('exch.step', window.innerWidth < 821 ? 7 : 9)), 3, 28);
      const ro = window.ResizeObserver ? new ResizeObserver(() => this.resize()) : null;
      if (ro) ro.observe(this.box); else window.addEventListener('resize', () => this.resize());
      const c = this.canvas;
      c.addEventListener('pointerdown', (e) => this.onDown(e));
      c.addEventListener('pointermove', (e) => this.onMove(e));
      c.addEventListener('pointerup', (e) => this.onUp(e));
      c.addEventListener('pointercancel', (e) => this.onUp(e));
      c.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !this.drag) { this.hover = null; this.schedule(); } });
      // 滚轮默认留给页面滚动；按住 Ctrl / Shift（或触控板双指捏合，浏览器会带 ctrlKey）才缩放 K 线
      c.addEventListener('wheel', (e) => {
        if (!(e.ctrlKey || e.shiftKey || e.metaKey)) return;
        e.preventDefault();
        this.zoom((e.deltaY || e.deltaX) < 0 ? 1.15 : 1 / 1.15);
      }, { passive: false });
      c.addEventListener('dblclick', () => { this.offset = 0; this.schedule(); });
      $('#zoomIn').onclick = () => this.zoom(1.25);
      $('#zoomOut').onclick = () => this.zoom(1 / 1.25);
      $('#toLatest').onclick = () => { this.offset = 0; this.schedule(); };
      this.readColors();
      this.resize();
    },
    readColors() {
      const cs = getComputedStyle(document.documentElement);
      const g = (k, d) => (cs.getPropertyValue(k) || '').trim() || d;
      this.colors = {
        bg: g('--ex-chart-bg', '#0f0f11'), grid: g('--ex-grid', 'rgba(255,255,255,.06)'), axis: g('--ex-axis', '#8d8d94'),
        cross: g('--ex-cross', 'rgba(255,255,255,.45)'), up: g('--ex-up', '#3fd46b'), down: g('--ex-down', '#ff5b52'),
        gold: g('--ex-gold', '#ffd84a'), text: g('--ex-text', '#ececec'), panel: g('--ex-panel', '#2b2b2e'),
      };
      this.schedule();
    },
    resize() {
      const r = this.box.getBoundingClientRect();
      const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
      const w = Math.max(10, Math.floor(r.width)), h = Math.max(10, Math.floor(r.height));
      if (w === this.w && h === this.h && dpr === this.dpr) return;
      this.w = w; this.h = h; this.dpr = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.axisW = w < 420 ? 56 : 66;
      // 缩放按钮在右上角；「最新 高 低 收」只在鼠标悬停 / 手指按住时盖在图上，所以图表顶上只留按钮的高度
      const narrow = w < 600;
      this.box.classList.toggle('narrow', narrow);
      this.padTop = 30;
      this.draw();
    },
    setData(list, tfSec) {
      this.tfSec = tfSec;
      this.candles = (Array.isArray(list) ? list : [])
        .map((c) => ({ t: Math.round(toMs(c.t) / 1000), o: num(c.o), h: num(c.h), l: num(c.l), c: num(c.c) }))
        .filter((c) => Number.isFinite(c.t) && c.c > 0)
        .sort((a, b) => a.t - b.t);
      // 去重：同一个时间桶留最后一根
      const out = [];
      for (const c of this.candles) { if (out.length && out[out.length - 1].t === c.t) out[out.length - 1] = c; else out.push(c); }
      this.candles = out;
      this.offset = 0;
      $('#chartEmpty').hidden = this.candles.length > 0;
      if (!this.candles.length) $('#chartEmpty').textContent = S.open ? '还没有成交数据，等第一笔报价…' : '休市中，暂时没有 K 线';
      this.schedule();
    },
    pushTick(tSec, mid) {
      if (!(mid > 0) || !Number.isFinite(tSec)) return;
      const b = Math.floor(tSec / this.tfSec) * this.tfSec;
      const last = this.candles[this.candles.length - 1];
      if (!last || b > last.t) {
        this.candles.push({ t: b, o: last ? last.c : mid, h: Math.max(mid, last ? last.c : mid), l: Math.min(mid, last ? last.c : mid), c: mid });
        if (this.candles.length > 1500) this.candles.shift();
        if (this.offset > 0) this.offset += 1;
        $('#chartEmpty').hidden = true;
      } else if (b === last.t) {
        last.h = Math.max(last.h, mid); last.l = Math.min(last.l, mid); last.c = mid;
      }
      this.schedule();
    },
    zoom(f) {
      this.step = clamp(this.step * f, 3, 28);
      store.set('exch.step', Math.round(this.step * 10) / 10);
      this.schedule();
    },
    pos(e) { const r = this.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; },
    onDown(e) {
      const p = this.pos(e);
      if (e.pointerType === 'mouse') {
        this.drag = { x: p.x, offset: this.offset, moved: false };
        this.canvas.setPointerCapture && this.canvas.setPointerCapture(e.pointerId);
      } else {
        clearTimeout(this.touchTimer);
        this.hover = p; this.schedule();
      }
    },
    onMove(e) {
      const p = this.pos(e);
      if (this.drag) {
        const dx = p.x - this.drag.x;
        if (Math.abs(dx) > 3) { this.drag.moved = true; this.box.classList.add('dragging'); this.hover = null; }
        if (this.drag.moved) {
          const maxOff = Math.max(0, this.candles.length - 5);
          this.offset = clamp(Math.round(this.drag.offset + dx / this.step), 0, maxOff);
          this.schedule();
        }
        return;
      }
      if (e.pointerType !== 'mouse' && e.buttons === 0 && e.pressure === 0) return;
      this.hover = p; this.schedule();
    },
    onUp(e) {
      if (this.drag) { this.drag = null; this.box.classList.remove('dragging'); this.hover = this.pos(e); this.schedule(); return; }
      if (e.pointerType !== 'mouse') {
        clearTimeout(this.touchTimer);
        this.touchTimer = setTimeout(() => { this.hover = null; this.schedule(); }, 2500);
      }
    },
    schedule() {
      if (this.raf) return;
      this.raf = requestAnimationFrame(() => { this.raf = 0; this.draw(); });
    },
    niceStep(range, count) {
      const raw = range / Math.max(1, count);
      const mag = Math.pow(10, Math.floor(Math.log10(raw)));
      const n = raw / mag;
      return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
    },
    draw() {
      const ctx = this.ctx, d = this.dpr, W = this.w, H = this.h, C = this.colors;
      if (!ctx || !C) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = C.bg;
      ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      const plotW = W - this.axisW, plotTop = this.padTop, plotBot = H - this.axisH - this.padBottom, plotH = plotBot - plotTop;
      const P = (v) => Math.round(v * d); // CSS 像素 → 设备像素（取整）
      const line = (x) => Math.round(x * d) + 0.5; // 1 设备像素细线的位置
      const font = (px, w) => `${w || 600} ${Math.round(px * d)}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

      const n = this.candles.length;
      const step = this.step;
      const visCount = Math.max(2, Math.floor((plotW - 8) / step));
      const maxOff = Math.max(0, n - 5);
      if (this.offset > maxOff) this.offset = maxOff;
      const right = n - 1 - this.offset;
      const left = Math.max(0, right - visCount + 1);
      $('#toLatest').hidden = this.offset === 0;
      const xOf = (i) => plotW - 6 - (right - i) * step - step / 2;

      const q = S.quotes[S.cur];
      if (!n) { this.legend.innerHTML = ''; return; }
      let lo = Infinity, hi = -Infinity;
      for (let i = left; i <= right; i++) { const c = this.candles[i]; if (c.l < lo) lo = c.l; if (c.h > hi) hi = c.h; }
      if (this.offset === 0 && q && q.bid > 0 && q.ask > 0) { lo = Math.min(lo, q.bid); hi = Math.max(hi, q.ask); }
      if (!(hi > lo)) { const m = hi > 0 ? hi : 1; lo = m * 0.995; hi = m * 1.005; }
      const pad = (hi - lo) * 0.08;
      lo -= pad; hi += pad;
      const yOf = (p) => plotTop + (hi - p) / (hi - lo) * plotH;
      const pOf = (y) => hi - (y - plotTop) / plotH * (hi - lo);

      // 网格 + 价格轴
      ctx.lineWidth = 1;
      ctx.font = font(11);
      ctx.textBaseline = 'middle';
      const ys = this.niceStep(hi - lo, Math.max(3, Math.floor(plotH / 56)));
      ctx.strokeStyle = C.grid;
      ctx.fillStyle = C.axis;
      ctx.beginPath();
      for (let p = Math.ceil(lo / ys) * ys; p <= hi; p += ys) {
        const y = line(yOf(p));
        ctx.moveTo(0, y); ctx.lineTo(P(plotW), y);
      }
      ctx.stroke();
      for (let p = Math.ceil(lo / ys) * ys; p <= hi; p += ys) ctx.fillText(fmtPx(p), P(plotW + 6), Math.round(yOf(p) * d));
      // 轴线
      ctx.strokeStyle = C.axis;
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      ctx.moveTo(line(plotW), 0); ctx.lineTo(line(plotW), P(H));
      ctx.moveTo(0, line(H - this.axisH)); ctx.lineTo(P(plotW), line(H - this.axisH));
      ctx.stroke();
      ctx.globalAlpha = 1;

      // 时间轴：每隔 k 根标一个（按时间对齐，滚动时标签不跳）
      const k = Math.max(1, Math.ceil(84 / step));
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'center';
      ctx.strokeStyle = C.grid;
      ctx.beginPath();
      const labels = [];
      let prevDay = '';
      for (let i = left; i <= right; i++) {
        const c = this.candles[i];
        const dk = dayKey(c.t * 1000);
        const newDay = prevDay && dk !== prevDay;
        prevDay = dk;
        if (!newDay && Math.round(c.t / this.tfSec) % k !== 0) continue;
        const x = xOf(i);
        if (x < 20 || x > plotW - 20) continue;
        ctx.moveTo(line(x), P(plotTop)); ctx.lineTo(line(x), P(plotBot + this.padBottom));
        labels.push([x, newDay ? fMD.format(new Date(c.t * 1000)) : hm(c.t * 1000), newDay]);
      }
      ctx.stroke();
      let lastLabelX = -999;
      for (const [x, txt, strong] of labels) {
        if (x - lastLabelX < 52) continue;
        ctx.fillStyle = strong ? C.gold : C.axis;
        ctx.fillText(txt, P(x), P(H - 6));
        lastLabelX = x;
      }
      ctx.textAlign = 'left';

      // 买卖价之间的点差带
      if (this.offset === 0 && q && q.bid > 0 && q.ask > 0) {
        const ya = yOf(q.ask), yb = yOf(q.bid);
        ctx.fillStyle = C.gold;
        ctx.globalAlpha = 0.13;
        ctx.fillRect(0, P(ya), P(plotW), Math.max(1, P(yb) - P(ya)));
        ctx.globalAlpha = 1;
      }

      // 休市水印
      if (!S.open) {
        ctx.save();
        ctx.globalAlpha = 0.07;
        ctx.fillStyle = C.text;
        ctx.font = `900 ${Math.round(Math.min(96, plotW / 5) * d)}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('休市', P(plotW / 2), P(plotTop + plotH / 2));
        ctx.restore();
      }

      // 蜡烛
      const bw = Math.max(1, Math.round(step * 0.68 * d) | 1);
      const ww = Math.max(1, Math.round(d));
      for (let i = left; i <= right; i++) {
        const c = this.candles[i];
        const x = Math.round(xOf(i) * d);
        const upC = c.c >= c.o;
        ctx.fillStyle = upC ? C.up : C.down;
        const yH = Math.round(yOf(c.h) * d), yL = Math.round(yOf(c.l) * d);
        ctx.fillRect(x - (ww >> 1), yH, ww, Math.max(1, yL - yH));
        const yO = Math.round(yOf(c.o) * d), yC = Math.round(yOf(c.c) * d);
        const top = Math.min(yO, yC), hgt = Math.max(Math.round(d), Math.abs(yO - yC));
        ctx.fillRect(x - (bw >> 1), top, bw, hgt);
      }

      // 新闻标记（K 线底部的小方块）
      const tf = this.tfSec;
      const firstT = this.candles[left].t, lastT = this.candles[right].t + tf;
      const kindColor = { official: '#4aa3ff', report: '#ffcf3f', rumor: '#c08cff', overnight: '#7f8cff' };
      const kindChar = { official: '官', report: '报', rumor: '传', overnight: '夜' };
      let ci = left;
      const marks = S.news.filter((it) => (it.instruments || []).includes(S.cur)).map((it) => [Math.floor(it.tMs / 1000), it.kind]).filter(([t]) => t >= firstT && t < lastT).sort((a, b) => a[0] - b[0]);
      ctx.font = font(9, 800);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const [t, kind] of marks) {
        while (ci < right && this.candles[ci + 1].t <= t) ci++;
        const x = xOf(ci), y = plotBot + this.padBottom / 2 - 1;
        const s = 11;
        ctx.fillStyle = '#000';
        ctx.fillRect(P(x - s / 2 - 1), P(y - s / 2 - 1), P(s + 2), P(s + 2));
        ctx.fillStyle = kindColor[kind] || '#888';
        ctx.fillRect(P(x - s / 2), P(y - s / 2), P(s), P(s));
        ctx.fillStyle = '#111';
        ctx.fillText(kindChar[kind] || '', P(x), P(y + 0.5));
      }
      ctx.textAlign = 'left';

      // 持仓线：开仓价 / 止损 / 止盈 / 爆仓价
      const posLines = [];
      for (const p of S.positions) {
        if (p.inst !== S.cur) continue;
        const sideTxt = p.side === 'long' ? '多' : '空';
        posLines.push({ p: p.entry, c: p.side === 'long' ? C.up : C.down, t: `${sideTxt}×${p.lev} 开仓`, dash: [6, 4] });
        if (p.sl) posLines.push({ p: p.sl, c: C.down, t: '止损', dash: [2, 3] });
        if (p.tp) posLines.push({ p: p.tp, c: C.up, t: '止盈', dash: [2, 3] });
        if (p.liq) posLines.push({ p: p.liq, c: '#ff3b30', t: '爆仓', dash: [1, 2] });
      }
      ctx.font = font(10, 700);
      ctx.textBaseline = 'middle';
      for (const l of posLines) {
        if (!(l.p > lo && l.p < hi)) continue;
        const y = line(yOf(l.p));
        ctx.strokeStyle = l.c;
        ctx.setLineDash(l.dash.map((v) => v * d));
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(P(plotW), y); ctx.stroke();
        ctx.setLineDash([]);
        const tw = ctx.measureText(l.t).width + P(8);
        ctx.fillStyle = l.c;
        ctx.fillRect(P(4), Math.round(y - 7 * d), tw, P(14));
        ctx.fillStyle = '#000';
        ctx.fillText(l.t, P(8), Math.round(y));
      }

      // 最新价线
      const last = this.candles[n - 1];
      const lastPx = q && q.mid > 0 ? q.mid : last.c;
      const prev = n > 1 ? this.candles[n - 2].c : last.o;
      const lastCol = lastPx >= (last.o || prev) ? C.up : C.down;
      if (lastPx > lo && lastPx < hi) {
        const y = line(yOf(lastPx));
        ctx.strokeStyle = lastCol;
        ctx.setLineDash([4 * d, 3 * d]);
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(P(plotW), y); ctx.stroke();
        ctx.setLineDash([]);
        this.axisTag(lastPx, y, lastCol, '#000');
      }

      // 十字光标
      let hc = null;
      if (this.hover && this.hover.x >= 0 && this.hover.x <= plotW && this.hover.y >= plotTop - 10 && this.hover.y <= plotBot + this.padBottom) {
        const i = clamp(Math.round(right - (plotW - 6 - step / 2 - this.hover.x) / step), left, right);
        hc = this.candles[i];
        const x = line(xOf(i)), y = line(clamp(this.hover.y, plotTop, plotBot));
        ctx.strokeStyle = C.cross;
        ctx.setLineDash([3 * d, 3 * d]);
        ctx.beginPath(); ctx.moveTo(x, P(plotTop - 10)); ctx.lineTo(x, P(H - this.axisH)); ctx.moveTo(0, y); ctx.lineTo(P(plotW), y); ctx.stroke();
        ctx.setLineDash([]);
        this.axisTag(pOf(clamp(this.hover.y, plotTop, plotBot)), y, this.colors.text, this.colors.panel);
        const tl = (this.tfSec >= 86400 ? fMD.format(new Date(hc.t * 1000)) + ' ' : '') + when(hc.t * 1000);
        ctx.font = font(11, 700);
        const tw = ctx.measureText(tl).width + P(10);
        const tx = clamp(x - tw / 2, 0, P(plotW) - tw);
        ctx.fillStyle = this.colors.text;   // 十字线标签用中性色（紫色在这页表示「可能是假的」）
        ctx.fillRect(tx, P(H - this.axisH + 1), tw, P(this.axisH - 2));
        ctx.fillStyle = this.colors.panel;
        ctx.textBaseline = 'middle';
        ctx.fillText(tl, tx + P(5), P(H - this.axisH / 2));
      }
      this.box.classList.toggle('hovering', !!hc);
      this.renderLegend(hc || last, !hc);
    },
    axisTag(price, y, bg, fg) {
      const ctx = this.ctx, d = this.dpr;
      const x = Math.round((this.w - this.axisW) * d);
      const h = Math.round(16 * d);
      ctx.fillStyle = bg;
      ctx.fillRect(x, Math.round(y - h / 2), Math.round(this.axisW * d), h);
      ctx.fillStyle = fg;
      ctx.font = `800 ${Math.round(11 * d)}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
      ctx.textBaseline = 'middle';
      ctx.fillText(fmtPx(price), x + Math.round(5 * d), Math.round(y));
    },
    renderLegend(c, isLast) {
      if (!c) { this.legend.innerHTML = ''; return; }
      const chg = c.o ? (c.c / c.o - 1) * 100 : 0;
      const narrow = this.w < 600;
      this.legend.innerHTML = `<span>${isLast ? '最新' : esc(when(c.t * 1000))}</span>${narrow ? '' : `<span>开 <b>${fmtPx(c.o)}</b></span>`}<span>高 <b>${fmtPx(c.h)}</b></span><span>低 <b>${fmtPx(c.l)}</b></span><span>收 <b>${fmtPx(c.c)}</b></span><span class="${sgnCls(chg)}">${fmtPct(chg)}</span>`;
    },
  };

  /* ------------------------------------------------------------------
     状态 / 顶栏 / 倒计时
     ------------------------------------------------------------------ */
  async function loadStatus() {
    let st;
    try {
      st = await api('/status');
    } catch (err) {
      if (err.code === 'beta') { showGate('beta'); return false; }
      if (err.status === 401) { st = { open: false, me: { logged_in: false } }; }
      else throw err;
    }
    netOk();
    S.status = st || {};
    const now = toMs(S.status.now);
    if (Number.isFinite(now)) S.offset = now - Date.now();
    const wasOpen = S.open;
    S.open = !!S.status.open;
    S.me = S.status.me || {};
    S.loggedIn = !!S.me.logged_in;
    const cd = num(S.me.chat_cooldown_s);
    if (cd > 0) S.chatCooldownUntil = Math.max(S.chatCooldownUntil, Date.now() + cd * 1000);
    const betaOn = S.status.beta === true || S.status.beta === 'admins' || S.status.beta === 'on';
    if (S.loggedIn && S.me.allowed === false) { showGate('beta'); return false; }
    if (!S.loggedIn && betaOn && S.me.allowed === false) { showGate('beta'); return false; }
    if (S.gate) hideGate();
    renderMe();
    renderMarket();
    renderOrder();
    renderChatForm();
    if (wasOpen !== S.open && S.chatReady) { Chart.schedule(); }
    checkReady();
    return true;
  }

  // 顶栏左边：登录账号的头像 + 名称（账号名就是游戏名，不再每天随机）
  function renderWho() {
    const me = S.me || {};
    const chip = $('#whoChip'), av = $('#whoAv'), nm = $('#whoName');
    if (!chip) return;
    const show = !!(S.loggedIn && me.name);
    chip.hidden = !show;
    if (!chip.dataset.key && !show) return;
    if (!show) { av.innerHTML = ''; nm.textContent = ''; chip.dataset.key = ''; return; }
    const sig = `${me.name}|${me.avatar || ''}|${me.avatar_url || ''}`;
    if (chip.dataset.key === sig) return;
    chip.dataset.key = sig;
    av.innerHTML = playerAvatar(me.avatar, me.name, me.avatar_url);
    nm.textContent = me.name;
    nm.title = '登录账号：' + me.name;
  }

  function renderMe() {
    const me = S.me || {};
    $('#meChip').hidden = !S.loggedIn;
    $('#logoutBtn').hidden = !S.loggedIn;
    $('#adminLink').hidden = !(S.loggedIn && me.is_admin);
    renderWho();
    if (S.loggedIn) {
      $('#mePoints').textContent = fmtPts(me.free_points);
      const t = num(me.realized_today);
      const el = $('#meToday');
      el.textContent = fmtSigned(t);
      el.className = t > 0 ? 'up' : t < 0 ? 'down' : '';
    }
    renderSlots();
  }
  // 下单标题右边一行：持仓 1/3 · 可用 12,687（原来按钮下面那行 #orderNote 并到这里，节点留着）
  function renderSlots() {
    const me = S.me || {};
    const openCount = me.open_count != null ? num(me.open_count) : S.positions.length;
    const txt = S.loggedIn ? `持仓 ${openCount}/${MAX_OPEN} · 可用 ${fmtPts(me.free_points)}` : '';
    $('#orderSlots').textContent = txt;
    $('#orderSlots').title = S.loggedIn ? '可用的是免费积分，付费积分不会被扣' : '';
    const note = $('#orderNote');
    if (note) { note.className = 'ex-order-note'; note.textContent = S.loggedIn ? `持仓 ${openCount}/${MAX_OPEN} · 可用免费积分 ${fmtPts(me.free_points)}` : ''; }
  }

  function marketTarget() {
    const st = S.status || {};
    return toMs(S.open ? st.next_close : st.next_open);
  }
  function renderMarket() {
    const chip = $('#marketChip');
    chip.dataset.state = S.status ? (S.open ? 'open' : 'closed') : 'loading';
    $('#marketLabel').textContent = !S.status ? '正在连接' : S.open ? (S.status.paused ? '行情暂停 · 距收盘' : '交易中 · 距收盘') : '休市 · 距开盘';
    clockTick();
  }
  let refreshingStatus = false;
  function clockTick() {
    if (!S.status) return;
    const now = nowMs();
    const target = marketTarget();
    const left = target - now;
    $('#marketCountdown').textContent = Number.isFinite(left) ? hms(left) : '--:--:--';
    if (Number.isFinite(left) && left <= 0 && !refreshingStatus) {
      refreshingStatus = true;
      // 同一个开盘 / 收盘时刻只重拉一次（服务端时间没跟上时不会每秒重拉）
      if (S.reloadedFor !== target) {
        S.reloadedFor = target;
        setTimeout(() => { Promise.resolve(refresh('status')).then(() => reloadAll()).finally(() => { refreshingStatus = false; }); }, 1500);
      } else refreshingStatus = false;
    }
    // 20:30 村民就业报告：只在 20:00–20:32 显示在状态栏；其他时间新闻标题旁边一行小字
    const rep = bjAt(now, 20, 30);
    const rc = $('#reportChip');
    const inWin = now >= rep - 120000 && now <= rep + 120000;
    if (S.gate) {
      rc.hidden = true;
    } else if (S.open && now >= rep - 30 * 60000 && now < rep - 120000) {
      rc.hidden = false; rc.classList.remove('live');
      rc.firstElementChild.textContent = '20:30 就业报告';
      $('#reportCountdown').textContent = hms(rep - now);
    } else if (S.open && inWin) {
      rc.hidden = false; rc.classList.add('live');
      rc.firstElementChild.textContent = now < rep ? '就业报告马上发布 · 点差加宽' : '就业报告刚发布 · 点差加宽';
      $('#reportCountdown').textContent = now < rep ? hms(rep - now) : '';
    } else {
      rc.hidden = true;
    }
    const nr = $('#newsReport');
    if (nr) nr.hidden = !rc.hidden;
    renderAlert(now, left, inWin);
    updateChatCooldown();
  }
  function renderAlert(now, left, reportWin) {
    const el = $('#exAlert');
    let text = '', cls = '';
    if (S.gate || !S.status) { el.hidden = true; return; }
    if (!S.open) {
      text = '休市中：显示的是收盘时的价格。夜里出的新闻会在明早 09:00 开盘时一起反映到价格上（直接跳过去）。休市时不能下单，聊天只能看。';
      cls = 'closed';
    } else if (Number.isFinite(left) && left <= 5 * 60000) {
      text = '收盘前 5 分钟：点差变大；22:00 所有持仓会按收盘价自动平仓。';
      cls = 'danger';
    } else if (reportWin) {
      text = '20:30 村民就业报告前后 2 分钟点差变大，价格会猛动，小心杠杆。';
    } else if (S.loggedIn && S.me && S.me.daily_cap_hit) {
      text = '你今天已经赚到 20,000 上限，今天只能平仓，明天再来开新仓。';
    }
    el.hidden = !text;
    if (text && el.textContent !== text) el.textContent = text;
    el.className = 'ex-alert' + (cls ? ' ' + cls : '');
  }

  /* ------------------------------------------------------------------
     即将开放 / 需要登录 大卡
     ------------------------------------------------------------------ */
  function showGate(kind) {
    if (S.gate === kind) return;
    S.gate = kind;
    document.body.classList.remove('ex-booting');
    $('#exApp').hidden = true;
    $('#tabbar').hidden = true;
    $('#exAlert').hidden = true;
    $('#envPop').hidden = true;
    $('#marketChip').hidden = kind === 'beta';
    $('#reportChip').hidden = true;
    $('#mailButton').hidden = true;
    $('#tourButton').hidden = true;
    $('#colorSwap').hidden = true;
    const g = $('#exGate');
    const icons = INSTS.map((id) => instIcon(id)).join('');
    if (kind === 'beta') {
      g.innerHTML = `<div class="ex-gate-card">
        <div class="icons">${icons}</div>
        <span class="soon">即将开放</span>
        <h2>久留美模拟器</h2>
        <p>用免费积分玩的模拟交易小游戏，正在内测，很快对所有人开放。开放的时候活动页会通知。</p>
        <ul>
          <li><b>四种方块货币</b>绿宝石、金锭、钻石、下界合金，波动一个比一个猛</li>
          <li><b>做多做空 + 杠杆</b>1 到 20 倍，最多亏掉保证金，不会倒扣</li>
          <li><b>新闻和小道消息</b>官方公告、20:30 就业报告、命中率公开的消息源</li>
          <li><b>好兄弟的密信</b>「这事我只跟你一个人说了」——信不信由你</li>
        </ul>
        <p>价格是服务器随机生成的，不是真实行情；只用免费积分，纯属游戏。</p>
        <div class="row"><a class="ex-btn gold" href="/activity.html#games">先去玩别的小游戏</a><button type="button" class="ex-btn ghost" data-rules>看看规则</button><button type="button" class="ex-btn ghost" data-disclaimer>免责声明</button>${S.loggedIn ? '' : '<button type="button" class="ex-btn ghost" data-login>有内测资格？登录</button>'}</div>
      </div>`;
    } else if (kind === 'login') {
      g.innerHTML = `<div class="ex-gate-card">
        <div class="icons">${icons}</div>
        <h2>登录后开始玩</h2>
        <p>登录后才能玩。这个游戏只用免费积分。</p>
        <div class="wechat-login" id="gateWechatLogin" style="max-width:420px;width:100%"></div>
        <div class="row"><button type="button" class="ex-btn ghost" data-rules>看看规则</button><button type="button" class="ex-btn ghost" data-disclaimer>免责声明</button></div>
      </div>`;
      mountLogin($('#gateWechatLogin'));
    }
    g.hidden = false;
  }
  function hideGate() {
    S.gate = '';
    $('#exGate').hidden = true;
    $('#exGate').innerHTML = '';
    $('#exApp').hidden = false;
    $('#tabbar').hidden = false;
    $('#marketChip').hidden = false;
    $('#mailButton').hidden = false;
    $('#tourButton').hidden = false;
    $('#colorSwap').hidden = false;
  }

  /* ------------------------------------------------------------------
     登录（站点的登录组件 wechat-auth.js：window.BlockForgeWechatLogin.mount；演示版见 demo_host/static/wechat-auth.js）
     ------------------------------------------------------------------ */
  let loginCtl = null;
  function mountLogin(host) {
    if (!host) return;
    if (!window.BlockForgeWechatLogin) {
      host.innerHTML = '<p class="ex-foot">登录组件没加载出来，请刷新页面再试。</p>';
      return;
    }
    if (loginCtl && loginCtl.destroy) loginCtl.destroy();
    loginCtl = window.BlockForgeWechatLogin.mount(host, {
      onSuccess(r) {
        if (r && r.token) { try { TOKEN_KEYS.slice(0, 2).forEach((k) => localStorage.setItem(k, r.token)); } catch (_) { /* noop */ } }
        try { setTimeout(() => { void ckMaybePopup(); }, 600); } catch (_) { /* noop */ }   // 登录后立刻看今天签没签
        if (loginCtl && loginCtl.destroy) loginCtl.destroy();
        location.reload();
      },
    });
  }
  function openLogin() {
    const dlg = $('#loginDlg');
    openDialog(dlg);
    mountLogin($('#exWechatLogin'));
  }

  /* ------------------------------------------------------------------
     品种 + 报价
     ------------------------------------------------------------------ */
  function renderTabs() {
    const host = $('#instTabs');
    host.innerHTML = INSTS.map((id) => {
      const m = META[id];
      return `<button type="button" class="ex-tab${id === S.cur ? ' on' : ''}" data-inst="${id}" style="--inst-color:${m.color}" aria-pressed="${id === S.cur}" title="${esc(instName(id))} · ${m.vol}">
        ${instIcon(id)}<span class="ex-tab-name">${esc(instName(id))}<small class="ex-tab-vol">${m.vol}</small></span>
        <span class="ex-tab-px num">--</span><span class="ex-tab-chg flat">--</span><em class="ex-tab-hold" hidden title="你有这个品种的持仓">持</em></button>`;
    }).join('');
    INSTS.forEach((id) => updateTab(id));
    markHolds();
  }
  // 持有某品种时，品种卡上加一个小「持」字块，颜色跟着这个品种持仓的浮动盈亏走
  function markHolds(sums) {
    if (!sums) {
      sums = {};
      for (const p of S.loggedIn ? S.positions : []) sums[p.inst] = (sums[p.inst] || 0) + livePnl(p).pnl;
    }
    for (const id of INSTS) {
      const el = $(`.ex-tab[data-inst="${id}"] .ex-tab-hold`);
      if (!el) continue;
      const has = Object.prototype.hasOwnProperty.call(sums, id);
      el.hidden = !has;
      if (has) {
        const v = Math.round(sums[id]);
        el.className = 'ex-tab-hold ' + sgnCls(v);
        el.title = `你有${instName(id)}的持仓，浮动 ${fmtSigned(v)} 积分`;
      }
    }
  }
  function updateTab(id, dir) {
    const tab = $(`.ex-tab[data-inst="${id}"]`);
    if (!tab) return;
    const q = S.quotes[id];
    const px = tab.querySelector('.ex-tab-px');
    const chg = tab.querySelector('.ex-tab-chg');
    px.textContent = q ? fmtPx(q.mid) : '--';
    const c = changePct(id);
    chg.textContent = c == null ? '--' : fmtPct(c);
    chg.className = 'ex-tab-chg ' + (c == null ? 'flat' : sgnCls(c));
    if (dir) {
      px.classList.remove('flash-up', 'flash-down');
      void px.offsetWidth;
      px.classList.add(dir > 0 ? 'flash-up' : 'flash-down');
      clearTimeout(px._t);
      px._t = setTimeout(() => px.classList.remove('flash-up', 'flash-down'), 700);
    }
  }
  function changePct(id) {
    const q = S.quotes[id], o = S.dayOpen[id];
    if (q && o > 0) return (q.mid / o - 1) * 100;
    if (q && q.chg != null) return q.chg;
    return null;
  }
  function renderQuote() {
    const id = S.cur, q = S.quotes[id];
    const icon = $('#quoteIcon');
    if (icon.dataset.shown !== id) {
      icon.dataset.shown = id;
      icon.dataset.inst = id;
      icon.style.backgroundImage = artLoaded.has('inst_' + id) ? 'none' : pixUrl(id);
      icon.innerHTML = art('inst_' + id);
    }
    $('#quoteName').textContent = instName(id);
    $('#orderInstName').textContent = instName(id);
    $('#newsCurName').textContent = instName(id);
    $('#quoteMid').textContent = q ? fmtPx(q.mid) : '--';
    const c = changePct(id);
    const ce = $('#quoteChg');
    ce.textContent = c == null ? '' : fmtPct(c);
    ce.className = c == null ? '' : sgnCls(c);
    $('#bidPx').textContent = q ? fmtPx(q.bid) : '--';
    $('#askPx').textContent = q ? fmtPx(q.ask) : '--';
    // 点差：藏起来的那一行照写；显示在做多 / 做空两个按钮中间的小块上（必须有数字）
    if (q && q.ask > 0 && q.bid > 0) {
      const sp = q.ask - q.bid;
      const pct = (sp / q.mid * 100).toFixed(sp / q.mid < 0.001 ? 3 : 2) + '%';
      $('#spreadPx').textContent = `${fmtPx(sp)}（${pct}）`;
      $('#sideSpreadPx').textContent = fmtPx(sp);
      $('#sideSpreadPct').textContent = pct;
    } else {
      $('#spreadPx').textContent = '--';
      $('#sideSpreadPx').textContent = '--';
      $('#sideSpreadPct').textContent = '';
    }
    $('#sideLongPx').textContent = q ? '按买入价 ' + fmtPx(q.ask) : '按买入价 --';
    $('#sideShortPx').textContent = q ? '按卖出价 ' + fmtPx(q.bid) : '按卖出价 --';
  }

  async function loadInstruments() {
    const list = await api('/instruments');
    netOk();
    const arr = Array.isArray(list) ? list : (list && Array.isArray(list.instruments) ? list.instruments : []);
    for (const it of arr) {
      const id = it.id || it.instrument;
      if (!id) continue;
      if (it.name) S.instMeta[id] = { name: it.name };
      const mid = num(it.mid), bid = num(it.bid) || mid, ask = num(it.ask) || mid;
      const chg = numOrNull(it.change_pct_today);
      if (mid > 0) {
        const prevT = S.quotes[id] ? S.quotes[id].t : 0;
        S.quotes[id] = { mid, bid, ask, t: Math.max(prevT || 0, toMs(it.t) || 0), chg };
        if (chg != null) S.dayOpen[id] = mid / (1 + chg / 100);
      }
    }
    INSTS.forEach((id) => updateTab(id));
    renderQuote();
    renderOrderPreview();
  }

  async function loadCandles() {
    const inst = S.cur, tf = S.tf;
    const list = await api(`/candles?instrument=${encodeURIComponent(inst)}&tf=${tf}&limit=300`);
    if (inst !== S.cur || tf !== S.tf) return;
    Chart.setData(Array.isArray(list) ? list : (list && list.candles) || [], TF_SEC[tf]);
    const q = S.quotes[inst];
    if (S.open && q && q.mid > 0) Chart.pushTick(Math.floor(nowMs() / 1000), q.mid);
  }

  function normTicks(data) {
    const out = [];
    const push = (t, inst) => { if (!t) return; const id = t.instrument || t.id || t.i || inst; if (id) out.push({ id, t: toMs(t.t), mid: num(t.mid), bid: num(t.bid), ask: num(t.ask) }); };
    if (Array.isArray(data)) data.forEach((t) => push(t));
    else if (data && Array.isArray(data.ticks)) data.ticks.forEach((t) => push(t));
    else if (data && typeof data === 'object') {
      for (const id of INSTS) { const v = data[id]; if (Array.isArray(v)) v.forEach((t) => push(t, id)); else if (v) push(v, id); }
    }
    return out.filter((t) => t.mid > 0 && Number.isFinite(t.t)).sort((a, b) => a.t - b.t);
  }
  async function loadTicks() {
    if (!S.tickSince) S.tickSince = Math.floor(nowMs() / 1000) - 6;
    const data = await api(`/ticks?since=${S.tickSince}`);
    netOk();
    const ticks = normTicks(data);
    let touchedCur = false;
    const dirs = {};
    for (const t of ticks) {
      if (t.t <= (S.lastTick[t.id] || 0)) continue;
      S.lastTick[t.id] = t.t;
      const prev = S.quotes[t.id];
      const chg = prev ? prev.chg : null;
      S.quotes[t.id] = { mid: t.mid, bid: t.bid || t.mid, ask: t.ask || t.mid, t: t.t, chg };
      if (prev && prev.mid !== t.mid) dirs[t.id] = t.mid > prev.mid ? 1 : -1;
      if (t.id === S.cur) { Chart.pushTick(Math.floor(t.t / 1000), t.mid); touchedCur = true; }
      S.tickSince = Math.max(S.tickSince, Math.floor(t.t) / 1000);
    }
    if (!ticks.length) return;
    INSTS.forEach((id) => updateTab(id, dirs[id]));
    if (touchedCur) { renderQuote(); renderOrderPreview(); }
    updatePositionsLive();
  }

  function selectInst(id) {
    if (!INSTS.includes(id) || id === S.cur) return;
    S.cur = id;
    try { sessionStorage.setItem('exch.cur', id); } catch (_) { /* noop */ }
    $$('.ex-tab').forEach((b) => { const on = b.dataset.inst === id; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    $('#slInput').value = ''; $('#tpInput').value = '';
    renderQuote();
    renderOrderPreview();
    renderMiniRatio();
    if (S.newsFilter === 'cur') renderNews();
    Chart.setData([], TF_SEC[S.tf]);
    $('#chartEmpty').hidden = false;
    $('#chartEmpty').textContent = '正在读取行情…';
    loadCandles().catch(handlePollError);
  }
  function selectTf(tf) {
    if (!TF_SEC[tf] || tf === S.tf) return;
    S.tf = tf;
    store.set('exch.tf', tf);
    $$('#tfSwitch button').forEach((b) => b.classList.toggle('on', b.dataset.tf === tf));
    loadCandles().catch(handlePollError);
  }

  /* ------------------------------------------------------------------
     下单
     ------------------------------------------------------------------ */
  const liqPrice = (side, entry, lev) => (entry > 0 && lev > 0 ? (side === 'long' ? entry * (1 - LIQ_LOSS / lev) : entry * (1 + LIQ_LOSS / lev)) : null);
  function maxMargin() {
    const free = Math.floor(num(S.me && S.me.free_points));
    return S.loggedIn ? Math.max(0, Math.min(MARGIN_MAX, free)) : MARGIN_MAX;
  }
  function setMargin(v, from) {
    const mx = maxMargin();
    let m = Math.round(num(v));
    if (from !== 'input') m = clamp(m, MARGIN_MIN, Math.max(MARGIN_MIN, mx));
    S.margin = m;
    store.set('exch.margin', clamp(m, MARGIN_MIN, MARGIN_MAX));
    if (from !== 'input') $('#marginInput').value = m;
    const r = $('#marginRange');
    r.max = String(Math.max(MARGIN_MIN, mx));
    r.value = String(clamp(m, MARGIN_MIN, Math.max(MARGIN_MIN, mx)));
    const fill = (num(r.value) - MARGIN_MIN) / Math.max(1, num(r.max) - MARGIN_MIN) * 100;
    r.style.setProperty('--fill', fill.toFixed(1) + '%');
    renderOrderPreview();
  }
  function orderBlocker() {
    const me = S.me || {};
    const q = S.quotes[S.cur];
    if (!S.status) return '正在连接…';
    if (!S.open) {
      const t = toMs(S.status.next_open);
      return Number.isFinite(t) ? `休市中 · ${when(t)} 开盘` : '休市中';
    }
    if (S.status.paused) return '行情暂停，稍等几秒';
    if (me.daily_cap_hit) return '今天赚满 20,000 了，明天再开新仓';
    const openCount = me.open_count != null ? num(me.open_count) : S.positions.length;
    if (openCount >= MAX_OPEN) return '已经有 3 单了，先平掉一个';
    const free = num(me.free_points);
    if (free < MARGIN_MIN) return '免费积分不够 50';
    if (!q || !(q.ask > 0)) return '等报价…';
    if (!(S.margin >= MARGIN_MIN && S.margin <= MARGIN_MAX)) return '保证金要在 50–5000 之间';
    if (S.margin > free) return '免费积分不够这么多';
    if (me.can_open === false) return '现在不能开仓';
    return '';
  }
  function sltpCheck(openPx, closeNow) {
    const sl = numOrNull($('#slInput').value), tp = numOrNull($('#tpInput').value);
    const long = S.side === 'long';
    if (sl != null) {
      if (sl <= 0) return { bad: '止损价要大于 0' };
      if (long && !(sl < closeNow)) return { bad: '做多的止损价要低于现在的卖出价 ' + fmtPx(closeNow) };
      if (!long && !(sl > closeNow)) return { bad: '做空的止损价要高于现在的买入价 ' + fmtPx(closeNow) };
    }
    if (tp != null) {
      if (tp <= 0) return { bad: '止盈价要大于 0' };
      if (long && !(tp > openPx)) return { bad: '做多的止盈价要高于开仓价 ' + fmtPx(openPx) };
      if (!long && !(tp < openPx)) return { bad: '做空的止盈价要低于开仓价 ' + fmtPx(openPx) };
    }
    return { sl, tp };
  }
  // 费用预览：常驻 3 行（最多亏多少 / 点差成本 / 爆仓价），其余进「明细」（HTML 写死的 <details>，展开状态不会被重画冲掉）
  let previewWarned = false;
  let foldBusy = false; // 程序自己展开明细时不记进 exch.fold
  function renderOrderPreview() {
    const box = $('#previewMain');
    const detail = $('#previewDetail');
    const q = S.quotes[S.cur];
    const long = S.side === 'long';
    const btn = $('#submitOrder');
    btn.className = 'ex-btn big ' + (long ? 'long' : 'short');
    renderSlots();
    if (!q || !(q.ask > 0)) {
      box.innerHTML = '<dt>报价</dt><dd>等行情…</dd>';
      detail.innerHTML = '';
      btn.disabled = true;
      btn.textContent = long ? '做多' : '做空';
      return;
    }
    const openPx = long ? q.ask : q.bid;
    const closeNow = long ? q.bid : q.ask;
    const m = clamp(num(S.margin), 0, MARGIN_MAX), lev = S.lev;
    const notional = m * lev;
    const qty = openPx > 0 ? notional / openPx : 0;
    const spreadCost = qty * (q.ask - q.bid);
    const liq = liqPrice(S.side, openPx, lev);
    const liqMove = liq ? (liq / openPx - 1) * 100 : 0;
    const chk = sltpCheck(openPx, closeNow);
    let slLine = '', tpLine = '', warn = false;
    if (!chk.bad) {
      const dir = long ? 1 : -1;
      if (chk.sl != null) { const v = Math.max(-m, qty * (chk.sl - openPx) * dir); slLine = `<dt>碰到止损约</dt><dd class="${sgnCls(v)}">${fmtSigned(v)}</dd>`; }
      if (chk.tp != null) { const v = Math.max(-m, qty * (chk.tp - openPx) * dir); tpLine = `<dt>碰到止盈约</dt><dd class="${sgnCls(v)}">${fmtSigned(v)}</dd>`; }
      if (chk.sl != null && liq && ((long && chk.sl <= liq) || (!long && chk.sl >= liq))) { slLine += '<dt></dt><dd class="warn">止损设在爆仓价外面，会先爆仓</dd>'; warn = true; }
    }
    const hint = $('#sltpHint');
    hint.textContent = chk.bad || '跳空时按跳过去的价格成交，可能比设的价位差一点。';
    hint.classList.toggle('bad', !!chk.bad);
    const mvTxt = `${long ? '跌' : '涨'} ${Math.abs(liqMove).toFixed(liqMove && Math.abs(liqMove) < 1 ? 2 : 1)}% 就爆`;
    box.innerHTML = `
      <dt>最多亏多少</dt><dd class="max">${fmtPts(m)} 积分<small>就是保证金，不会倒扣</small></dd>
      <dt>点差成本</dt><dd class="warn">约 ${fmtPts(spreadCost) === '0' ? '<1' : fmtPts(spreadCost)} 积分<small>一开仓先亏这么多</small></dd>
      <dt>爆仓价</dt><dd class="max">${fmtPx(liq)}<small>${mvTxt} · 每动 1% ±${fmtPts(notional / 100)}</small></dd>`;
    detail.innerHTML = `
      <dt>${long ? '买入价（开仓）' : '卖出价（开仓）'}</dt><dd>${fmtPx(openPx)}</dd>
      <dt>${long ? '卖出价（平仓）' : '买入价（平仓）'}</dt><dd>${fmtPx(closeNow)}<small>现在平就是这个价</small></dd>
      <dt>价格每动 1%</dt><dd>盈亏约 ±${fmtPts(notional / 100)}</dd>
      ${slLine}${tpLine}`;
    // 有止损警告时自动把明细打开（只在警告刚出现时开一次，用户还能自己收起）
    if (warn && !previewWarned) { const d = $('#previewMore'); if (d && !d.open) { foldBusy = true; d.open = true; setTimeout(() => { foldBusy = false; }, 0); } }
    previewWarned = warn;
    const blocker = S.loggedIn ? orderBlocker() : '';
    if (blocker) {
      btn.disabled = true;
      btn.textContent = blocker;
    } else {
      btn.disabled = !!chk.bad;
      btn.textContent = `${long ? '做多' : '做空'} ${instName(S.cur)} ×${lev} · ${fmtPts(m)} 积分`;
    }
    const me = S.me || {};
    $('#marginInput').classList.toggle('bad', S.loggedIn && (m < MARGIN_MIN || m > MARGIN_MAX || m > num(me.free_points)));
  }
  // 杠杆说明跟着倍数变：×5：反着走约 16% 就爆仓
  function renderLevHint() {
    const pct = LIQ_LOSS / S.lev * 100;
    $('#levHint').textContent = `×${S.lev}：反着走约 ${pct >= 10 ? Math.round(pct) : pct.toFixed(0)}% 就爆仓`;
  }
  function renderOrder() {
    $('#orderForm').hidden = !S.loggedIn;
    $('#orderLogin').hidden = S.loggedIn;
    $$('#levChips button').forEach((b) => b.classList.toggle('on', Number(b.dataset.lev) === S.lev));
    renderLevHint();
    $$('.ex-side').forEach((b) => { const on = b.dataset.side === S.side; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
    const mx = maxMargin();
    $('#marginRange').disabled = S.loggedIn && mx < MARGIN_MIN;
    if (S.loggedIn && S.margin > mx && mx >= MARGIN_MIN && document.activeElement !== $('#marginInput')) setMargin(mx);
    else setMargin(S.margin, document.activeElement === $('#marginInput') ? 'input' : undefined);
  }
  let ordering = false;
  async function submitOrder() {
    if (ordering) return;
    const q = S.quotes[S.cur];
    if (!q) return;
    const openPx = S.side === 'long' ? q.ask : q.bid, closeNow = S.side === 'long' ? q.bid : q.ask;
    const chk = sltpCheck(openPx, closeNow);
    if (chk.bad) { toast(chk.bad, 'bad'); return; }
    const body = { instrument: S.cur, side: S.side, leverage: S.lev, margin: Math.round(S.margin),
      client_key: 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) };
    if (chk.sl != null) body.sl = round2(chk.sl);
    if (chk.tp != null) body.tp = round2(chk.tp);
    ordering = true;
    const btn = $('#submitOrder');
    btn.disabled = true;
    btn.textContent = '下单中…';
    try {
      const res = await api('/orders', { method: 'POST', body });
      const p = normPos((res && res.position) || res || {});
      toast(`开仓成功：${instName(body.instrument)} ${body.side === 'long' ? '做多' : '做空'} ×${body.leverage}，开仓价 ${fmtPx(p.entry)}`, 'good');
      $('#slInput').value = ''; $('#tpInput').value = '';
      S.posTab = 'open';
      S.wantToday = true;
      if (p.id != null) S.flashId = p.id;
      await Promise.allSettled([refresh('status'), refresh('positions')]);
      // 下单成功：滚到新持仓并闪一下（手机上新持仓在下单区下面；电脑上看不全才滚）
      if (p.id != null) {
        const row = $(`.ex-pos[data-id="${CSS.escape(String(p.id))}"]`);
        if (row) {
          if (!row.classList.contains('flash')) { row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash'); }
          row.scrollIntoView({ behavior: 'smooth', block: isPhone() ? 'center' : 'nearest' });
        }
        S.flashId = null;
      }
      try { document.dispatchEvent(new CustomEvent('exch:opened', { detail: { id: p.id != null ? p.id : null } })); } catch (e) { console.warn('[exchange] exch:opened', e); }
    } catch (err) {
      toast(err.message || '下单失败', 'bad');
      if (err.code === 'beta') showGate('beta');
      if (err.code === 'not_logged_in') { S.loggedIn = false; renderOrder(); }
      refresh('status');
    } finally {
      ordering = false;
      renderOrderPreview();
    }
  }

  /* ------------------------------------------------------------------
     持仓
     ------------------------------------------------------------------ */
  function normPos(p) {
    const side = String(p.side || 'long').toLowerCase() === 'short' ? 'short' : 'long';
    const lev = num(p.leverage != null ? p.leverage : p.lev) || 1;
    const margin = num(p.margin);
    const entry = num(p.entry_price != null ? p.entry_price : p.entry != null ? p.entry : p.open_price != null ? p.open_price : p.price);
    const qty = num(p.qty != null ? p.qty : p.quantity != null ? p.quantity : p.size) || (entry > 0 ? margin * lev / entry : 0);
    let status = String(p.status || 'open').toLowerCase();
    const reason = String(p.close_reason || p.reason || '').toLowerCase();
    if (status !== 'open' && (status === 'liquidated' || reason === 'liquidation' || reason === 'liquidated' || reason === 'liq')) status = 'liquidated';
    else if (status !== 'open') status = 'closed';
    const payout = numOrNull(p.payout);
    let pnl = numOrNull(p.pnl != null ? p.pnl : p.realized);
    if (pnl == null && status !== 'open' && payout != null) pnl = payout - margin;
    return {
      id: p.id, inst: p.instrument || p.inst, side, lev, margin, entry, qty,
      sl: numOrNull(p.sl), tp: numOrNull(p.tp), status, reason,
      openedAt: toMs(p.opened_at != null ? p.opened_at : p.created_at != null ? p.created_at : p.t),
      closedAt: toMs(p.closed_at),
      closePx: numOrNull(p.close_price != null ? p.close_price : p.exit_price),
      payout, pnl, equity: numOrNull(p.equity),
      liq: numOrNull(p.liq_price) != null ? numOrNull(p.liq_price) : liqPrice(side, entry, lev),
    };
  }
  function livePnl(p) {
    const q = S.quotes[p.inst];
    if (q && q.bid > 0 && p.qty > 0) {
      const px = p.side === 'long' ? q.bid : q.ask;
      const pnl = Math.max(-p.margin, p.qty * (px - p.entry) * (p.side === 'long' ? 1 : -1));
      return { px, pnl, equity: p.margin + pnl };
    }
    const pnl = p.pnl != null ? p.pnl : 0;
    return { px: null, pnl, equity: p.equity != null ? p.equity : p.margin + pnl };
  }
  let posLoadedOnce = false;
  async function loadPositions(withToday) {
    if (!S.loggedIn) return;
    const prevOpen = new Map(S.positions.map((p) => [String(p.id), p]));
    const openRes = await api('/positions?status=open');
    netOk();
    const openList = (Array.isArray(openRes) ? openRes : (openRes && openRes.positions) || []).map(normPos).filter((p) => p.status === 'open');
    const goneIds = posLoadedOnce ? [...prevOpen.keys()].filter((id) => !openList.some((p) => String(p.id) === id)) : [];
    S.positions = openList;
    if (withToday || goneIds.length || !posLoadedOnce) {
      S.todayAt = Date.now();
      S.wantToday = false;
      const todayRes = await api('/positions?status=today');
      S.today = (Array.isArray(todayRes) ? todayRes : (todayRes && todayRes.positions) || []).map(normPos).filter((p) => p.status !== 'open')
        .sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
    }
    for (const id of goneIds) {
      const done = S.today.find((p) => String(p.id) === id);
      const old = prevOpen.get(id);
      if (!done || !old) continue;
      const what = `${instName(done.inst)} ${done.side === 'long' ? '做多' : '做空'} ×${done.lev}`;
      if (done.status === 'liquidated') toast(`${what} 爆仓了，保证金 ${fmtPts(done.margin)} 没了`, 'bad');
      else {
        const why = CLOSE_REASONS[done.reason] || '已平仓';
        if (why !== '手动平仓') toast(`${what} ${why}：${fmtSigned(done.pnl)} 积分`, num(done.pnl) >= 0 ? 'good' : 'bad');
      }
      S.flashId = id;
    }
    if (goneIds.length) refresh('status');
    posLoadedOnce = true;
    // 已经不在的持仓 / 新闻：展开记录一起清掉
    const live = new Set([...S.positions, ...S.today].map((p) => String(p.id)));
    for (const k of Object.keys(S.posOpen)) if (!live.has(k)) delete S.posOpen[k];
    renderPositions();
    renderOrderPreview();
    Chart.schedule();
    checkReady();
  }
  function posSignature() {
    const list = S.posTab === 'open' ? S.positions : S.today;
    return S.posTab + '|' + S.loggedIn + '|' + list.map((p) => [p.id, p.status, p.sl, p.tp, S.posUi[p.id] || '', S.posOpen[p.id] ? 1 : 0].join(',')).join(';');
  }
  let lastPosSig = '';
  function renderPositions() {
    $('#posOpenCount').textContent = S.positions.length;
    $('#posTodayCount').textContent = S.today.length;
    $$('#posTabs button').forEach((b) => b.classList.toggle('on', b.dataset.ptab === S.posTab));
    const host = $('#posList');
    if (!S.loggedIn) {
      host.innerHTML = '<div class="ex-empty">登录后能看到自己的持仓。<br><button type="button" class="ex-btn gold small" data-login>登录</button></div>';
      lastPosSig = '';
      updatePositionsLive();
      return;
    }
    const sig = posSignature();
    if (sig === lastPosSig) { updatePositionsLive(); return; }
    // 正在改止损止盈的输入框：重画前记下来，重画后放回去
    const keep = {};
    $$('.ex-edit input', host).forEach((inp) => { keep[inp.closest('.ex-pos').dataset.id + ':' + inp.dataset.f] = inp.value; });
    lastPosSig = sig;
    const list = S.posTab === 'open' ? S.positions : S.today;
    if (!list.length) {
      host.innerHTML = S.posTab === 'open'
        ? '<div class="ex-empty">还没有持仓。选好方向、杠杆和保证金就能开仓。<br>最多同时 3 单。</div>'
        : '<div class="ex-empty">今天还没有平掉的单。</div>';
      updatePositionsLive();
      return;
    }
    host.innerHTML = list.map((p) => (p.status === 'open' ? openCard(p) : doneCard(p))).join('');
    for (const k in keep) {
      const [id, f] = k.split(':');
      const inp = host.querySelector(`.ex-pos[data-id="${CSS.escape(id)}"] .ex-edit input[data-f="${f}"]`);
      if (inp) inp.value = keep[k];
    }
    if (S.flashId) {
      const el = host.querySelector(`.ex-pos[data-id="${CSS.escape(String(S.flashId))}"]`);
      if (el) el.classList.add('flash');
      S.flashId = null;
    }
    updatePositionsLive();
  }
  // 持仓紧凑行：钻石 做多×5 | +33（+6.7%）| 离爆仓血条 再跌 17% 爆仓 | [改止损/止盈] [平仓] ▾
  // 点 ▾ 或行本身展开成完整卡（开仓价 / 现价 / 净值 / 爆仓价 / 止损 / 止盈）；同一张卡里同一个 data-f 只出现一次
  function posTag(p) { return `<span class="ex-tag ${p.side}">${p.side === 'long' ? '做多' : '做空'}×${p.lev}</span>`; }
  function posToggle(open) { return `<button type="button" class="ex-pos-tg" data-act="toggle" aria-expanded="${open}" title="${open ? '收起明细' : '看明细'}" aria-label="${open ? '收起明细' : '看明细'}">▾</button>`; }
  function openCard(p) {
    const ui = S.posUi[p.id] || '';
    const open = !!S.posOpen[p.id];
    const closeLabel = p.side === 'long' ? '卖出价' : '买入价';
    let extra = '';
    if (ui === 'confirm') {
      extra = `<div class="ex-confirm"><p>按现在的${closeLabel} <b data-f="cpx">--</b> 平仓，盈亏大约 <b data-f="cpnl">--</b>，拿回大约 <b data-f="cback">--</b> 积分。价格一直在动，以成交为准。</p>
        <div><button type="button" class="ex-btn ghost small" data-act="cancel">再想想</button><button type="button" class="ex-btn danger small" data-act="confirm-close">确认平仓</button></div></div>`;
    } else if (ui === 'edit') {
      extra = `<div class="ex-edit"><label>止损</label><input data-f="sl" type="number" inputmode="decimal" step="0.01" placeholder="不设" value="${p.sl != null ? p.sl : ''}" />
        <label>止盈</label><input data-f="tp" type="number" inputmode="decimal" step="0.01" placeholder="不设" value="${p.tp != null ? p.tp : ''}" />
        <div class="row"><small>留空就是不设。${p.side === 'long' ? '做多：止损低于现价，止盈高于现价' : '做空：止损高于现价，止盈低于现价'}</small>
        <button type="button" class="ex-btn ghost small" data-act="cancel">取消</button><button type="button" class="ex-btn gold small" data-act="save">保存</button></div></div>`;
    }
    const detail = open ? `<div class="ex-pos-detail">
        <div class="ex-pos-nums">
          <span><small>开仓价</small><b>${fmtPx(p.entry)}</b></span>
          <span><small>现价（${closeLabel}）</small><b data-f="px">--</b></span>
          <span><small>净值</small><b data-f="eq">--</b></span>
          <span><small>保证金</small><b>${fmtPts(p.margin)}</b></span>
        </div>
        <div class="ex-pos-meta"><span class="liq">爆仓价 <b>${fmtPx(p.liq)}</b></span><span>止损 <b>${p.sl != null ? fmtPx(p.sl) : '不设'}</b></span><span>止盈 <b>${p.tp != null ? fmtPx(p.tp) : '不设'}</b></span>${hm(p.openedAt) ? `<span>${esc(hm(p.openedAt))} 开仓</span>` : ''}</div>
      </div>` : '';
    return `<article class="ex-pos ${p.side}${open ? ' open' : ''}" data-id="${esc(p.id)}">
      <div class="ex-pos-row" data-act="toggle">
        ${instIcon(p.inst)}<b class="nm">${esc(instName(p.inst))}</b>${posTag(p)}
        <span class="pnl" title="浮动盈亏（按现在的${closeLabel}算）"><b data-f="pnl">--</b><em data-f="pct"></em></span>
        <span class="ex-health" title="离爆仓还有多远：血条见底就爆仓"><span class="ex-health-bar"><i data-f="hp" style="width:100%"></i></span><span class="hpt" data-f="hpt"></span></span>
        <span class="acts">${ui ? '' : '<button type="button" class="ex-btn ghost small" data-act="edit">改止损/止盈</button><button type="button" class="ex-btn danger small" data-act="close">平仓</button>'}${posToggle(open)}</span>
      </div>
      ${detail}${extra}
    </article>`;
  }
  function doneCard(p) {
    const open = !!S.posOpen[p.id];
    const liq = p.status === 'liquidated';
    const why = liq ? '爆仓' : (CLOSE_REASONS[p.reason] || '已平仓');
    const res = p.pnl != null ? p.pnl : (p.payout != null ? p.payout - p.margin : 0);
    const t = `${hm(p.openedAt) || '--'} – ${hm(p.closedAt) || '--'}`;
    const detail = open ? `<div class="ex-pos-detail">
        <div class="ex-pos-result"><span class="why">${esc(why)}${p.closePx != null ? ' · 平仓价 ' + fmtPx(p.closePx) : ''} · 开仓价 ${fmtPx(p.entry)} · 保证金 ${fmtPts(p.margin)}<br>${esc(t)}</span>${liq ? stampHtml('liquidated') : ''}</div>
      </div>` : '';
    return `<article class="ex-pos done ${p.side}${liq ? ' liquidated' : ''}${open ? ' open' : ''}" data-id="${esc(p.id)}">
      <div class="ex-pos-row" data-act="toggle">
        ${instIcon(p.inst)}<b class="nm">${esc(instName(p.inst))}</b>${posTag(p)}
        <span class="why">${liq ? '<span class="ex-mstamp liq">爆仓</span>' : esc(why)}<time>${esc(t)}</time></span>
        <b class="res ${sgnCls(res)}">${fmtSigned(res)}</b>
        ${posToggle(open)}
      </div>
      ${detail}
    </article>`;
  }
  function updatePositionsLive() {
    const list = S.loggedIn ? S.positions : [];
    const sums = {};
    let tot = 0;
    for (const p of list) {
      const L = livePnl(p);
      sums[p.inst] = (sums[p.inst] || 0) + L.pnl;
      tot += L.pnl;
      if (S.posTab !== 'open') continue;
      const el = document.querySelector(`.ex-pos[data-id="${CSS.escape(String(p.id))}"]`);
      if (!el) continue;
      const set = (f, txt, cls) => { const n = el.querySelector(`[data-f="${f}"]`); if (n) { n.textContent = txt; if (cls !== undefined) n.className = cls; } };
      set('px', L.px != null ? fmtPx(L.px) : '--');
      set('eq', fmtPts(L.equity));
      set('pnl', fmtSigned(L.pnl), sgnCls(Math.round(L.pnl)));
      set('pct', p.margin ? fmtPct(L.pnl / p.margin * 100, 1) : '', sgnCls(Math.round(L.pnl)));
      const ratio = p.margin ? L.equity / p.margin : 1;
      const hp = clamp((ratio - (1 - LIQ_LOSS)) / LIQ_LOSS, 0, 1);
      const bar = el.querySelector('[data-f="hp"]');
      if (bar) { bar.style.width = (hp * 100).toFixed(1) + '%'; bar.className = hp < 0.25 ? 'danger' : hp < 0.5 ? 'warn' : ''; }
      if (L.px && p.liq) {
        const mv = Math.abs((p.liq / L.px - 1) * 100);
        set('hpt', `再${p.liq < L.px ? '跌' : '涨'} ${mv.toFixed(mv < 1 ? 2 : mv < 10 ? 1 : 0)}% 爆仓`);
      }
      set('cpx', L.px != null ? fmtPx(L.px) : '--');
      set('cpnl', fmtSigned(L.pnl), sgnCls(Math.round(L.pnl)));
      set('cback', fmtPts(Math.max(0, L.equity)));
    }
    markHolds(sums);
    // 手机：K 线下面一行「持仓 2 单 · 浮动 +45 ›」，点了滚到持仓
    const sum = $('#posSummary');
    if (sum) {
      sum.hidden = !list.length;
      if (list.length) {
        $('#posSumN').textContent = list.length;
        const v = Math.round(tot);
        const b = $('#posSumPnl');
        b.textContent = fmtSigned(v);
        b.className = sgnCls(v);
      }
    }
  }
  async function onPosAction(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const card = btn.closest('.ex-pos');
    if (!card) return;
    const id = card.dataset.id;
    const act = btn.dataset.act;
    const p = S.positions.find((x) => String(x.id) === id);
    if (act === 'toggle') { if (S.posOpen[id]) delete S.posOpen[id]; else S.posOpen[id] = true; renderPositions(); return; }
    if (act === 'close') { S.posUi = { [id]: 'confirm' }; renderPositions(); return; }
    if (act === 'edit') { S.posUi = { [id]: 'edit' }; renderPositions(); const inp = card.parentElement && $(`.ex-pos[data-id="${CSS.escape(id)}"] input`); if (inp) inp.focus(); return; }
    if (act === 'cancel') { delete S.posUi[id]; renderPositions(); return; }
    if (act === 'confirm-close') {
      btn.disabled = true; btn.textContent = '平仓中…';
      try {
        const res = await api(`/positions/${encodeURIComponent(id)}/close`, { method: 'POST' });
        const done = normPos((res && res.position) || res || {});
        delete S.posUi[id];
        const r = done.pnl != null ? done.pnl : (done.payout != null ? done.payout - done.margin : null);
        toast(r != null ? `已平仓：${fmtSigned(r)} 积分` : '已平仓', r != null && r < 0 ? 'bad' : 'good');
        S.wantToday = true;
        refresh('positions');
        refresh('status');
      } catch (err) {
        toast(err.message || '平仓失败', 'bad');
        btn.disabled = false; btn.textContent = '确认平仓';
        S.wantToday = true;
        refresh('positions');
      }
      return;
    }
    if (act === 'save' && p) {
      const sl = numOrNull(card.querySelector('input[data-f="sl"]').value);
      const tp = numOrNull(card.querySelector('input[data-f="tp"]').value);
      const L = livePnl(p);
      const cur = L.px || p.entry;
      const long = p.side === 'long';
      if (sl != null && (long ? sl >= cur : sl <= cur)) { toast(long ? '做多的止损要低于现价' : '做空的止损要高于现价', 'bad'); return; }
      if (tp != null && (long ? tp <= cur : tp >= cur)) { toast(long ? '做多的止盈要高于现价' : '做空的止盈要低于现价', 'bad'); return; }
      btn.disabled = true;
      try {
        await api(`/positions/${encodeURIComponent(id)}`, { method: 'PATCH', body: { sl: sl != null ? round2(sl) : null, tp: tp != null ? round2(tp) : null } });
        delete S.posUi[id];
        toast('止损 / 止盈已更新', 'good');
        await refresh('positions');
      } catch (err) {
        toast(err.message || '保存失败', 'bad');
        btn.disabled = false;
      }
    }
  }

  /* ------------------------------------------------------------------
     新闻
     ------------------------------------------------------------------ */
  function normNews(it) {
    const kind = KINDS[it.kind] ? it.kind : 'official';
    let status = it.status == null ? null : String(it.status).toLowerCase();
    if (status === 'true' || status === 'confirm') status = 'confirmed';
    if (status === 'false' || status === 'deny' || status === 'refuted') status = 'denied';
    const src = it.source && typeof it.source === 'object' ? it.source : null;
    return {
      id: String(it.id), kind, tMs: toMs(it.t != null ? it.t : it.publish_at),
      instruments: Array.isArray(it.instruments) ? it.instruments : (it.instrument ? [it.instrument] : []),
      direction: num(it.direction), title: it.title || '', body: it.body || '',
      source: src, status, resolvedAt: toMs(it.resolved_at), move: numOrNull(it.move_pct),
    };
  }
  // 新闻卡平时两行：① 类型 · 时间 · 品种 · 方向 · 发布时 ±% · 小印章 ② 标题；小道消息再加一行「消息源 · 命中 52%（25 条）」。
  // 点卡片展开正文、消息源头像、大印章（展开状态在 S.newsOpen 里，轮询重画不丢）。星级去掉了（52% 显示 3 星会误导）。
  const MINI_STAMP = { confirmed: ['ok', '证实'], denied: ['bad', '辟谣'], pending: ['pending', '待证实'] };
  function newsHtml(n) {
    const k = KINDS[n.kind];
    const open = !!S.newsOpen[n.id];
    const dir = n.direction > 0 ? '<span class="ex-dir up">▲ 看涨</span>' : n.direction < 0 ? '<span class="ex-dir down">▼ 看跌</span>' : '';
    const insts = n.instruments.map((id) => esc(instName(id))).join('、');
    const mv = n.move != null && n.move !== 0 ? `<em class="ex-mv ${sgnCls(n.move)}" title="消息出来那一刻价格跳了多少">发布时 ${fmtPct(n.move)}</em>` : '';
    let st = '';
    if (n.kind === 'rumor' || n.status) st = n.status === 'confirmed' ? 'confirmed' : n.status === 'denied' ? 'denied' : 'pending';
    const ms = st ? `<span class="ex-mstamp ${MINI_STAMP[st][0]}${n._slam ? ' slam' : ''}">${MINI_STAMP[st][1]}</span>` : '';
    let src = '';
    if (n.source) {
      let hr = numOrNull(n.source.hit_rate);
      if (hr != null && hr <= 1) hr *= 100;
      const rn = num(n.source.resolved_n);
      const avKey = n.source.avatar || (n.source.id ? 'src_' + n.source.id : '');
      src = `<div class="ex-src">${open ? avatar(avKey, n.source.name) : ''}<b>${esc(n.source.name || '匿名')}</b>
        <span>${rn > 0 && hr != null ? `命中 ${Math.round(hr)}%（${rn} 条）` : '还没有判定记录'}</span></div>`;
    }
    const badge = art(k.badge);
    const title = n.title || n.body;
    const more = open ? `<div class="ex-news-more">${n.title && n.body ? `<p>${esc(n.body)}</p>` : ''}${st ? `<div class="ex-stamp-big">${stampHtml(st, n._slam ? 'slam' : '')}</div>` : ''}</div>` : '';
    return `<article class="ex-news ${k.cls}${n._fresh ? ' fresh' : ''}${open ? ' open' : ''}" data-id="${esc(n.id)}" tabindex="0" role="button" aria-expanded="${open}">
      <div class="ex-news-top"><span class="ex-kind">${badge ? `<span class="ex-ico">${badge}</span>` : ''}${k.label}</span>
        <time>${esc(when(n.tMs))}</time>${insts ? `<span class="ex-insts-txt">${insts}</span>` : ''}${dir}${mv}${ms}</div>
      ${title ? `<h4>${esc(title)}</h4>` : ''}
      ${src}${more}
    </article>`;
  }
  /* ------------------------------------------------------------------
     小道消息上锁：没关注作者看不到市场消息
     - B站 Toy 内用 SDK 的 getAuthorRelation 判定；普通浏览器没有关注概念，直接可看
     - 进页面先判定一次：已关注就直接解锁，不闪锁页
     ------------------------------------------------------------------ */
  const AUTHOR_MID = String(window.JSMS_AUTHOR_MID || '3493075773033124');
  const LOCK_REASON = { not_logged_in: '请先在 B站 登录账号再来哦', unsupported: '当前环境不支持关注检测', http_error: '关注状态读取失败，稍后再试' };
  function lockHint(msg) { const el = $('#newsLockHint'); if (el) el.textContent = msg || ''; }
  async function toyRelationAble() {
    const t = window.toy;
    if (!t || typeof t.getAuthorRelation !== 'function') return false;
    if (typeof t.isSupport !== 'function') return true;
    try { return !!(await t.isSupport('getAuthorRelation')); } catch (_) { return false; }
  }
  function applyNewsLock() {
    const locked = S.newsLocked !== false;
    const lock = $('#newsLock'), list = $('#newsList'), filt = $('#newsFilter');
    if (lock) lock.hidden = !locked;
    if (list) list.hidden = locked;
    if (filt) filt.hidden = locked;
    if (locked) {
      if (list) list.innerHTML = '';
      const tb = $('#tbNews'); if (tb) tb.hidden = true;
      const jump = $('#newsJump'); if (jump) jump.hidden = true;
    }
    document.body.classList.toggle('ex-news-locked', locked);
    if (!locked) renderNews();
  }
  // 头像地址归一化：去掉 CDN 尺寸后缀（@48w_48h.webp 之类）和 query，只要基础 URL
  function normAv(u) {
    return String(u || '').replace(/^\/\//, 'https://').replace(/@[^/]*$/, '').replace(/\?.*$/, '').trim();
  }
  // 作者本人赦免：B站 不让关注自己，getAuthorRelation 永远返回未关注。
  // 识别：当前用户头像与作者头像一致（最可靠），或落在 JSMS_AUTHOR_OPEN_IDS / JSMS_AUTHOR_NAMES 白名单。
  async function authorBypass() {
    const t = window.toy;
    if (!t) return false;
    let me = null;
    try { if (typeof t.getUserProfile === 'function') me = await t.getUserProfile(); } catch (_) { me = null; }
    const ids = (window.JSMS_AUTHOR_OPEN_IDS || []).map(String).filter(Boolean);
    const names = (window.JSMS_AUTHOR_NAMES || []).map(String).filter(Boolean);
    if (me && me.toyOpenId && ids.includes(String(me.toyOpenId))) return true;
    if (me && me.nickname && names.includes(String(me.nickname))) return true;
    let au = null;
    try {
      if (typeof t.getAuthorProfile === 'function') {
        const p = await t.getAuthorProfile();
        au = p && p.status === 'ok' ? p.data : ((p && p.data) || null);
      }
    } catch (_) { au = null; }
    if (au && me) {
      // ① B站 昵称唯一（视觉同名也会带特殊符号区分），名字对得上就是作者本人
      const n1 = String(au.nickname || au.name || '').trim();
      const n2 = String(me.nickname || '').trim();
      if (n1 && n2 && n1 === n2) return true;
      // ② 昵称判定不到时再看头像（去掉 CDN 尺寸后缀再比）
      const a1 = normAv(au.avatar || au.face || '');
      const a2 = normAv(me.avatar || '');
      if (a1 && a2 && a1 === a2) return true;
    }
    return false;
  }
  async function checkNewsFollow(reload) {
    let locked = true;
    if (!(await toyRelationAble())) {
      locked = false;                      // 普通浏览器（Pages）没有 B站 关注概念
    } else {
      try {
        const r = await window.toy.getAuthorRelation();
        locked = !(r && r.status === 'ok' && r.data && r.data.isFollowing === true);
        if (locked && await authorBypass()) locked = false;   // 作者本人没法关注自己，走赦免
        lockHint(locked ? (LOCK_REASON[r && r.status] || '') : '');
      } catch (err) {
        const code = String((err && (err.code || err.message)) || '');
        lockHint(LOCK_REASON[code] || '关注状态读取失败，稍后再试');
        locked = true;
      }
    }
    S.newsLocked = locked;
    applyNewsLock();
    if (!locked && reload && !S.news.length) loadNews(true).catch(() => {});
    return !locked;
  }
  async function goAuthorSpace() {
    lockHint('');
    const t = window.toy;
    if (t && typeof t.navigate === 'function') {
      try { await t.navigate({ type: 'space', id: AUTHOR_MID }); return; } catch (err) { /* 兜底走浏览器打开 */ }
    }
    try { window.open('https://space.bilibili.com/' + AUTHOR_MID, '_blank'); } catch (_) { /* noop */ }
  }
  async function onNewsCheck(btn) {
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = '正在检查…';
    const ok = await checkNewsFollow(true);
    btn.disabled = false; btn.textContent = label;
    if (ok) toast('已解锁市场消息');
    else { const h = $('#newsLockHint'); if (h && !h.textContent) lockHint('还没检测到关注，关注后再点一次试试～'); }
  }
  function renderNews() {
    const host = $('#newsList');
    if (S.newsLocked !== false) { host.innerHTML = ''; return; }
    const list = S.newsFilter === 'cur' ? S.news.filter((n) => n.instruments.includes(S.cur)) : S.news;
    if (!list.length) {
      host.innerHTML = `<div class="ex-empty">${S.newsFilter === 'cur' ? '这个品种今天还没有新闻。' : '还没有新闻。'}<br>官方公告、就业报告和小道消息会出现在这里。</div>`;
      return;
    }
    host.innerHTML = list.slice(0, 80).map(newsHtml).join('');
    for (const n of S.news) { n._slam = false; }
  }
  function toggleNews(card) {
    const id = card.dataset.id;
    if (S.newsOpen[id]) delete S.newsOpen[id]; else S.newsOpen[id] = true;
    const n = S.news.find((x) => x.id === id);
    if (!n) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = newsHtml(n).trim();
    const fresh = tmp.firstElementChild;
    const hadFocus = document.activeElement === card;
    card.replaceWith(fresh);
    if (hadFocus) fresh.focus({ preventScroll: true });
  }
  async function loadNews(full) {
    if (S.newsLocked !== false) return;   // 没关注就不去拉市场消息
    full = full || !S.newsMaxT;
    if (full) { S.newsFullAt = Date.now(); S.wantFullNews = false; }
    const path = full ? '/news?limit=50' : `/news?since=${Math.floor(S.newsMaxT / 1000)}&limit=50`;
    const data = await api(path);
    netOk();
    const arr = (Array.isArray(data) ? data : (data && data.news) || []).map(normNews).filter((n) => n.id && Number.isFinite(n.tMs));
    let added = 0, changed = 0;
    const byId = new Map(S.news.map((n) => [n.id, n]));
    const freshOnes = [];
    for (const n of arr) {
      const old = byId.get(n.id);
      if (!old) {
        if (S.newsReady) { n._fresh = true; added += 1; freshOnes.push(n); }
        byId.set(n.id, n);
        S.news.push(n);
      } else if (old.status !== n.status || old.move !== n.move || old.title !== n.title) {
        if (S.newsReady && old.status === 'pending' && n.status && n.status !== 'pending') n._slam = true;
        n._fresh = old._fresh;
        Object.assign(old, n);
        changed += 1;
      }
    }
    for (const n of arr) if (n.tMs > S.newsMaxT) S.newsMaxT = n.tMs;
    S.news.sort((a, b) => b.tMs - a.tMs);
    if (S.news.length > 120) {
      S.news.length = 120;
      const keep = new Set(S.news.map((n) => n.id));
      for (const id of Object.keys(S.newsOpen)) if (!keep.has(id)) delete S.newsOpen[id];
    }
    if (added || changed || !S.newsReady) {
      const host = $('#newsList');
      const scrolled = host.scrollTop > 40;
      renderNews();
      if (added && scrolled) $('#newsJump').hidden = false;
      if (added) {
        bumpBadge('news', added);
        Chart.schedule();
        const big = freshOnes.find((n) => n.kind === 'official' || n.kind === 'report');
        if (big) toast(`${KINDS[big.kind].label}：${big.title || big.body.slice(0, 24)}`);
        setTimeout(() => { freshOnes.forEach((n) => { n._fresh = false; }); $$('.ex-news.fresh').forEach((el) => el.classList.remove('fresh')); }, 8000);
      }
    }
    S.newsReady = true;
  }

  /* ------------------------------------------------------------------
     聊天（agent C 的接口）：每条最多 20 字、一分钟一条，发出去先给 AI 审。
     - 公开的 id 是「发布号」：AI 通过时才分配，只增不减；since_id = 见过的最大非空 id。
     - 每条都有 ref（"c<n>"）。自己还没发布的消息每次轮询都附在最后，id 为 null，
       status pending / rejected / busy，message 是要显示的那句话；通过以后同一个 ref 以公开身份回来，
       页面按 ref 把「审核中」那条换掉。
     - 每 60 秒拿一次完整列表，把后来被举报 / 隐藏的消息去掉。
     ------------------------------------------------------------------ */
  const reportedKey = () => 'exch.reported.' + dayKey(nowMs());
  function normMsg(raw) {
    const name = String(raw.name || '');
    let status = String(raw.status || 'ok').toLowerCase();
    if (['ok', 'approved', 'published', 'delivered'].includes(status)) status = 'approved';
    else if (['pending', 'review', 'reviewing', 'checking'].includes(status)) status = 'reviewing';
    else if (['rejected', 'blocked', 'denied', 'hidden'].includes(status)) status = 'rejected';
    else if (status !== 'busy') status = 'approved';
    const id = raw.id == null || raw.id === '' ? null : raw.id;
    return {
      id, ref: raw.ref != null ? String(raw.ref) : null, key: raw.ref != null ? String(raw.ref) : 'id' + id,
      t: raw.t, name, text: String(raw.text || ''), pnl: numOrNull(raw.pnl_today), avatar: raw.avatar || '',
      status: id == null && status === 'approved' ? 'reviewing' : status, reason: raw.reason || '', message: raw.message || '',
      mine: raw.mine === true || !!(S.loggedIn && S.me && S.me.name && name === S.me.name),
    };
  }
  // 已发布的按发布号排；自己还没发布的排在最后（按时间）
  function chatOrder(a, b) {
    const an = a.id == null, bn = b.id == null;
    if (an !== bn) return an ? 1 : -1;
    if (!an) return Number(a.id) - Number(b.id);
    return toMs(a.t) - toMs(b.t);
  }
  const OWN_NOTE = {
    reviewing: '审核中',
    rejected: '没通过审核',
    busy: '审核繁忙，这条没发出去，稍后再试',
  };
  function ownNote(m) {
    if (m.message) return m.message;
    if (m.status === 'rejected') return '没通过审核：' + (m.reason || '内容不合适');
    return OWN_NOTE[m.status] || '';
  }
  function msgHtml(m) {
    const st = m.mine ? m.status : 'approved';
    const pub = m.id != null;
    const reported = pub && (store.get(reportedKey(), []) || []).includes(String(m.id));
    const pnl = m.pnl;
    const av = playerAvatar(m.avatar, m.name);
    const tag = st === 'reviewing' ? '<em class="tag rv" title="AI 审核通过后别人才能看到">审核中</em>'
      : st === 'rejected' ? '<em class="tag bad">没通过</em>' : st === 'busy' ? '<em class="tag bad">没发出去</em>' : '';
    const canWrite = !m.mine && pub;
    const write = canWrite ? ` data-write="${esc(m.key)}" title="给 TA 写密信"` : '';
    return `<div class="ex-msg${m.mine ? ' me' : ''}${st !== 'approved' ? ' st-' + st : ''}" data-id="${esc(m.key)}" style="--h:${hashHue(m.name)}">
      ${canWrite ? `<button type="button" class="av"${write} aria-label="给 ${esc(m.name)} 写密信">${av}</button>` : `<span class="av">${av}</span>`}
      <div class="mb">
        <div class="l1">${canWrite ? `<button type="button" class="who"${write}>${esc(m.name)}</button>` : `<span class="who">${esc(m.name)}</span>`}<time>${esc(hm(toMs(m.t)))}</time>${tag}
          <span class="pnl ${pnl == null ? 'flat' : sgnCls(Math.round(pnl))}" title="今天在交易所的盈亏（系统算的）">${pnl == null ? '' : fmtSigned(pnl)}</span></div>
        <div class="text">${esc(m.text)}</div>
        ${st === 'rejected' || st === 'busy' ? `<div class="why">${esc(ownNote(m))}（只有你自己看得到）</div>` : ''}
      </div>
      ${!m.mine && pub ? `<button type="button" class="rep" data-rep="${esc(m.id)}"${reported ? ' disabled' : ''}>${reported ? '已举报' : '举报'}</button>` : ''}
    </div>`;
  }
  function chatNearBottom() { if (!CHAT_ON) return true; const el = $('#chatList'); return el.scrollHeight - el.scrollTop - el.clientHeight < 60; }
  function chatToBottom() { if (!CHAT_ON) return; const el = $('#chatList'); el.scrollTop = el.scrollHeight; $('#chatJump').hidden = true; }
  const chatEmptyHtml = '<div class="ex-msg sys">今天还没人说话。今天下过单的人才能发言。</div>';
  async function loadChat(full) { if (!CHAT_ON) return;
    let last = -Infinity;
    for (const m of S.chat) if (m.id != null && Number(m.id) > last) last = Number(m.id);
    const whole = full || !S.chatReady || !Number.isFinite(last);
    if (whole) { S.chatFullAt = Date.now(); S.wantFullChat = false; }
    const data = await api(whole ? '/chat' : `/chat?since_id=${last}`);
    netOk();
    const arr = (Array.isArray(data) ? data : (data && data.messages) || [])
      .filter((m) => m && (m.id != null || m.ref != null)).map(normMsg).filter((m) => m.id != null || m.mine);
    applyChat(arr, whole);
  }
  function applyChat(arr, whole) { if (!CHAT_ON) return;
    const host = $('#chatList');
    const byKey = new Map(S.chat.map((m) => [m.key, m]));
    const before = S.chat.map((m) => m.key);
    let rerender = !S.chatReady;
    const added = [], changed = [];
    for (const m of arr) {
      const old = byKey.get(m.key);
      if (!old) {
        byKey.set(m.key, m);
        added.push(m);
      } else if (old.id !== m.id || old.status !== m.status || old.reason !== m.reason || old.message !== m.message || old.text !== m.text || old.avatar !== m.avatar || old.pnl !== m.pnl || old.mine !== m.mine) {
        if (S.chatReady && old.mine && old.status === 'reviewing' && (m.status === 'rejected' || m.status === 'busy')) toast(`你那句「${m.text}」${ownNote(m)}`, 'bad');
        if (old.id !== m.id) rerender = true; // 审核通过：排到发布号的位置上
        Object.assign(old, m);
        changed.push(old);
      }
    }
    // 完整列表里没有了的已发布消息（被举报 / 管理员隐藏）从页面上去掉；自己的消息留着
    if (whole && S.chatReady) {
      const pubIds = arr.filter((m) => m.id != null).map((m) => Number(m.id));
      const minId = pubIds.length ? Math.min(...pubIds) : Infinity;
      const present = new Set(arr.map((m) => m.key));
      for (const [k, m] of byKey) if (m.id != null && Number(m.id) >= minId && !present.has(k) && !m.mine) { byKey.delete(k); rerender = true; }
    }
    S.chat = [...byKey.values()].sort(chatOrder);
    if (S.chat.length > 200) { S.chat = S.chat.slice(-200); rerender = true; }
    // 新消息如果不是全排在原来那些后面（比如插到了自己「审核中」那条前面），整段重画
    if (!rerender && added.length) {
      const now = S.chat.map((m) => m.key);
      for (let i = 0; i < before.length; i++) if (now[i] !== before[i]) { rerender = true; break; }
    }
    const stick = !S.chatReady || chatNearBottom();
    if (rerender) {
      host.innerHTML = S.chat.length ? S.chat.map(msgHtml).join('') : chatEmptyHtml;
    } else {
      if (added.length) {
        if (!host.querySelector('.ex-msg:not(.sys)')) host.innerHTML = '';
        added.sort(chatOrder);
        host.insertAdjacentHTML('beforeend', added.map(msgHtml).join(''));
      }
      for (const m of changed) {
        const el = host.querySelector(`.ex-msg[data-id="${CSS.escape(m.key)}"]`);
        if (el && !el.querySelector('.rep.arm')) el.outerHTML = msgHtml(m);
      }
    }
    const othersNew = added.filter((m) => !m.mine).length;
    if (!S.chatReady) { S.chatReady = true; requestAnimationFrame(chatToBottom); return; }
    if (added.length || rerender) {
      if (stick || added.some((m) => m.mine)) chatToBottom();
      else if (othersNew) $('#chatJump').hidden = false;
    }
    if (othersNew) bumpBadge('chat', othersNew);
  }
  function renderChatForm() { if (!CHAT_ON) return;
    const me = S.me || {};
    const input = $('#chatInput'), hint = $('#chatHint');
    let why = '';
    let showLogin = false;
    const block = me.chat_block || null;
    if (!S.status) why = '';
    else if (!S.open || block === 'closed') why = '休市中，聊天只能看。明早 09:00 开盘后再聊。';
    else if (!S.loggedIn || block === 'not_logged_in') { why = '登录后，今天下过单才能发言。'; showLogin = true; }
    else if (block === 'muted') {
      const until = toMs(me.muted_until);
      why = Number.isFinite(until) ? `你被禁言了，${when(until)} 解除。` : '你被禁言了。';
    } else if (block === 'not_trader' || me.can_chat === false) why = '今天下过单才能发言（开一单就行，平掉了也算）。';
    hint.hidden = !why;
    hint.innerHTML = esc(why) + (showLogin ? ' <button type="button" class="ex-btn gold small" data-login>登录</button>' : '');
    const locked = !!why;
    input.disabled = locked;
    input.placeholder = locked ? (S.open ? '现在还不能发言' : '休市中，只能看') : `一分钟一句，最多 ${CHAT_MAX} 字`;
    updateChatCooldown(locked);
  }
  function updateChatCooldown(locked) { if (!CHAT_ON) return;
    const send = $('#chatSend');
    if (locked === undefined) locked = $('#chatInput').disabled;
    const left = Math.ceil((S.chatCooldownUntil - Date.now()) / 1000);
    // 冷却中按钮不 disabled（disabled 的话回车 / 点击什么反应都没有），只是看起来灰，点了会提示还要等几秒
    if (left > 0) { send.disabled = locked; send.classList.add('cool'); send.setAttribute('aria-disabled', 'true'); send.textContent = left + ' 秒'; send.title = '一分钟只能发一条'; }
    else { send.classList.remove('cool'); send.removeAttribute('aria-disabled'); send.disabled = locked || !$('#chatInput').value.trim(); send.textContent = '发送'; send.title = ''; }
  }
  function updateChatCount() { if (!CHAT_ON) return;
    const v = $('#chatInput').value;
    const n = [...v].length;
    const c = $('#chatCount');
    c.textContent = `${n}/${CHAT_MAX}`;
    c.classList.toggle('full', n >= CHAT_MAX);
    updateChatCooldown();
  }
  let sendingChat = false;
  async function sendChat(e) { if (!CHAT_ON) return;
    e.preventDefault();
    if (sendingChat) return;
    const input = $('#chatInput');
    const text = input.value.trim();
    if (!text) return;
    if ([...text].length > CHAT_MAX) { toast(`每条最多 ${CHAT_MAX} 个字`, 'bad'); return; }
    if (Date.now() < S.chatCooldownUntil) { toast(`一分钟只能发一条，${Math.ceil((S.chatCooldownUntil - Date.now()) / 1000)} 秒后再说`); return; }
    sendingChat = true;
    $('#chatSend').disabled = true;
    try {
      const res = await api('/chat', { method: 'POST', body: { text } });
      input.value = '';
      updateChatCount();
      S.chatCooldownUntil = Date.now() + CHAT_COOLDOWN * 1000;
      if (res && (res.ref != null || res.id != null)) applyChat([normMsg(Object.assign({ mine: true, status: 'pending' }, res))], false);
      else await refresh('chat');
      chatToBottom();
    } catch (err) {
      if (err.code === 'cooldown' || err.code === 'too_fast') {
        const m = /(\d+)\s*秒/.exec(err.message || '');
        S.chatCooldownUntil = Date.now() + (m ? Number(m[1]) : CHAT_COOLDOWN) * 1000;
      }
      toast(err.message || '发送失败', 'bad');
      if (['cannot_chat', 'not_trader', 'muted', 'closed'].includes(err.code)) refresh('status');
    } finally {
      sendingChat = false;
      updateChatCooldown();
    }
  }

  /* ------------------------------------------------------------------
     给 TA 写密信（玩家之间，最多 100 字，AI 审核后送达）+ 我寄出的信
     ------------------------------------------------------------------ */
  const PLETTER_MAX = 100;
  let composeTo = null;
  let composing = false;
  function openCompose(key) {
    const m = S.chat.find((x) => x.key === String(key));
    if (!m || m.mine || m.id == null) return;
    if (!S.loggedIn) { openLogin(); return; }
    composeTo = m;
    $('#composeTo').innerHTML = `${playerAvatar(m.avatar, m.name)}<b>${esc(m.name)}</b>`;
    const myName = S.me && S.me.name;
    $('#composeSign').textContent = myName ? '好兄弟 ' + myName : '好兄弟';
    $('#composeText').value = '';
    updateComposeCount();
    composeMsg('', '');
    $('#composeSend').disabled = false;
    $('#composeSend').textContent = '寄出';
    const paper = $('#composePaper');
    probe('letter_paper').then((ok) => {
      paper.classList.toggle('paper-img', ok);
      if (ok) paper.style.setProperty('--paper-img', `url(${ASSET}letter_paper.png)`);
    });
    openDialog($('#composeDlg'));
    setTimeout(() => $('#composeText').focus(), 60);
  }
  function composeMsg(text, kind) {
    const el = $('#composeMsg');
    el.hidden = !text;
    el.textContent = text;
    el.className = 'c-msg' + (kind ? ' ' + kind : '');
  }
  function updateComposeCount() {
    const n = [...$('#composeText').value].length;
    const c = $('#composeCount');
    c.textContent = `${n}/${PLETTER_MAX}`;
    c.classList.toggle('full', n >= PLETTER_MAX);
  }
  async function sendCompose() {
    if (composing || !composeTo) return;
    const text = $('#composeText').value.trim();
    if (!text) { composeMsg('写点什么再寄出', 'bad'); return; }
    if ([...text].length > PLETTER_MAX) { composeMsg(`最多 ${PLETTER_MAX} 个字`, 'bad'); return; }
    composing = true;
    const btn = $('#composeSend');
    btn.disabled = true;
    btn.textContent = '寄出中…';
    try {
      await api('/pletters', { method: 'POST', body: { to_msg_id: composeTo.id, text } });
      composeMsg('寄出了。AI 审核通过后就会送到 TA 的信箱，结果在信箱的「我寄出的」里看。', 'ok');
      btn.textContent = '已寄出';
      S.mailTab = 'sent';
      renderLetters();
      refresh('sent');
      // 写完玩家密信：社区面板切到信箱「我寄出的」（手机切到信箱页）
      openCommunity('mail');
      setTimeout(() => { if ($('#composeDlg').open) closeDialog($('#composeDlg')); }, 2200);
    } catch (err) {
      composeMsg(err.message || '没寄出去，稍后再试', 'bad');
      btn.disabled = false;
      btn.textContent = '寄出';
    } finally {
      composing = false;
    }
  }
  function sentStatus(s) {
    const v = String(s == null ? '' : s).toLowerCase();
    if (['delivered', 'approved', 'sent', 'ok', 'done', 'passed'].includes(v)) return 'ok';
    if (['rejected', 'blocked', 'denied', 'failed', 'refused'].includes(v)) return 'bad';
    if (v === 'busy') return 'busy';
    return 'rv';
  }
  function normSent(x) {
    const to = x.to && typeof x.to === 'object' ? x.to : { name: x.to_name || (typeof x.to === 'string' ? x.to : ''), avatar: x.to_avatar || '' };
    const status = sentStatus(x.status);
    const note = x.message || (status === 'bad' ? '没通过审核：' + (x.reason || '内容不合适') : status === 'busy' ? '审核繁忙，这封没寄出去，稍后再试' : '');
    return { id: String(x.id), tMs: toMs(x.t != null ? x.t : x.created_at), to: { name: to.name || 'TA', avatar: to.avatar || '' }, text: x.text || '', status, reason: x.reason || '', note };
  }
  async function loadSent() {
    if (!S.loggedIn || S.sentMissing) return;
    let data;
    try { data = await api('/pletters/sent'); }
    catch (err) { if (err.status === 404 && err.code !== 'not_logged_in') { S.sentMissing = true; renderLetters(); return; } throw err; }
    const list = (Array.isArray(data) ? data : (data && (data.letters || data.sent)) || []).map(normSent).sort((a, b) => b.tMs - a.tMs);
    if (S.sentReady) {
      const old = new Map(S.sent.map((x) => [x.id, x]));
      for (const x of list) {
        const o = old.get(x.id);
        if (o && o.status === 'rv' && x.status === 'ok') toast(`给 ${x.to.name} 的密信已送达`, 'good');
        if (o && o.status === 'rv' && (x.status === 'bad' || x.status === 'busy')) toast(`给 ${x.to.name} 的密信：${x.note}`, 'bad');
      }
    }
    S.sent = list;
    S.sentReady = true;
    renderLetters();
  }
  async function onReport(btn) {
    const id = btn.dataset.rep;
    if (!S.loggedIn) { openLogin(); return; }
    if (!btn.classList.contains('arm')) {
      btn.classList.add('arm');
      btn.textContent = '确认举报？';
      clearTimeout(btn._t);
      btn._t = setTimeout(() => { btn.classList.remove('arm'); btn.textContent = '举报'; }, 3000);
      return;
    }
    clearTimeout(btn._t);
    btn.disabled = true;
    try {
      await api(`/chat/${encodeURIComponent(id)}/report`, { method: 'POST' });
      const list = store.get(reportedKey(), []) || [];
      list.push(String(id));
      store.set(reportedKey(), list.slice(-300));
      btn.classList.remove('arm');
      btn.textContent = '已举报';
      toast('已举报，管理员会看', 'good');
    } catch (err) {
      btn.disabled = false;
      btn.classList.remove('arm');
      btn.textContent = '举报';
      toast(err.message || '举报失败', 'bad');
    }
  }

  /* ------------------------------------------------------------------
     多空比
     ------------------------------------------------------------------ */
  const votesKey = () => 'exch.vote.' + dayKey(nowMs());
  function voteCounts(id) { const v = S.votes[id] || {}; return { long: num(v.long), short: num(v.short), mine: v.mine || v.my || null }; }
  function renderVotes() {
    const mine = store.get(votesKey(), {}) || {};
    $('#votesList').innerHTML = INSTS.map((id) => {
      const c = voteCounts(id);
      const tot = c.long + c.short;
      const lp = tot ? Math.round(c.long / tot * 100) : 50;
      const my = c.mine || mine[id] || '';
      return `<div class="ex-vote" data-inst="${id}">${instIcon(id)}
        <div class="ex-vote-head"><b>${esc(instName(id))}</b><span>${tot ? `${fmtPts(tot)} 人投了` : '还没人投'}</span></div>
        <div><div class="ex-vote-row">
          <button type="button" class="v-long${my === 'long' ? ' mine' : ''}" data-vote="long" title="投票：觉得${esc(instName(id))}会涨（不花积分，不影响价格）">投：会涨</button>
          <div class="ex-ratio-bar"><i style="width:${lp}%"></i></div>
          <button type="button" class="v-short${my === 'short' ? ' mine' : ''}" data-vote="short" title="投票：觉得${esc(instName(id))}会跌（不花积分，不影响价格）">投：会跌</button>
        </div><div class="pct"><span class="up">看多 ${tot ? lp + '%' : '--'}</span><span class="down">${tot ? 100 - lp + '%' : '--'} 看空</span></div></div>
      </div>`;
    }).join('');
    renderMiniRatio();
  }
  function renderMiniRatio() {
    const c = voteCounts(S.cur);
    const tot = c.long + c.short;
    const lp = tot ? Math.round(c.long / tot * 100) : 50;
    const el = $('#miniRatio');
    el.querySelector('.ex-mr-l b').textContent = tot ? lp + '%' : '--';
    el.querySelector('.ex-mr-r b').textContent = tot ? (100 - lp) + '%' : '--';
    el.querySelector('.ex-ratio-bar i').style.width = lp + '%';
  }
  async function loadVotes() {
    const data = await api('/votes');
    netOk();
    S.votes = data && typeof data === 'object' ? (data.votes || data) : {};
    renderVotes();
  }
  async function vote(id, side) {
    if (!S.loggedIn) { openLogin(); return; }
    const mine = store.get(votesKey(), {}) || {};
    if (mine[id] === side) { toast('今天已经投过这一边了'); return; }
    try {
      const res = await api('/votes', { method: 'POST', body: { instrument: id, side } });
      mine[id] = side;
      store.set(votesKey(), mine);
      if (res && typeof res === 'object' && (res[id] || res.votes)) S.votes = res.votes || res;
      else { await refresh('votes'); return; }
      renderVotes();
      toast(`${instName(id)}：你投了${side === 'long' ? '会涨' : '会跌'}（不花积分，不影响价格）`, 'good');
    } catch (err) {
      toast(err.message || '投票失败', 'bad');
    }
  }

  /* ------------------------------------------------------------------
     排行榜（B站 Toy SDK）
     board 1 = 今日榜（period day，平台每天刷新）
     board 2 = 永久榜（period all，不刷新）
     SDK 只保留每人在该榜位的最高分，所以是「最高战绩」口径
     ------------------------------------------------------------------ */
  const BOARD_DAY = 1, BOARD_ALL = 2;
  const SCORE_MIN = -16777216, SCORE_MAX = 16777215;
  const SYNC_MS = 180000;                    // 每 3 分钟自动提交一次

  function toyRank() {                       // 有榜能力的 SDK 才算数
    const t = window.toy;
    if (!t) return null;
    const need = ['getRankList', 'getMyRank', 'submitScore'];
    for (let i = 0; i < need.length; i++) if (typeof t[need[i]] !== 'function') return null;
    return t;
  }
  const clampScore = (v) => Math.max(SCORE_MIN, Math.min(SCORE_MAX, Math.round(num(v))));
  const boardPeriod = () => (S.boardPeriod === 'all' ? 'all' : 'day');
  const boardErrText = (e) => {           // 浏览器里 SDK 会报 handshake 之类的技术错误，换成人话
    const v = String(e || '');
    if (/handshake|unsupported|parent|timeout/i.test(v)) return '在 B站 App 的 Toy 里打开才能看到榜单';
    return v || '还没有人上榜，先去赚一笔';
  };

  // 永久榜口径：累计已实现盈亏。后端给了 realized_total 就用它，没有就本机累加兜底
  const PNL_KEY = 'exch.pnlBase';
  function totalPnl(dayPnl) {
    const rt = S.me ? S.me.realized_total : null;
    if (rt !== null && rt !== undefined && rt !== '') return num(rt);
    const today = dayKey(nowMs());
    const raw = store.get(PNL_KEY, null);
    let base = raw && typeof raw === 'object' ? { day: raw.day, sum: num(raw.sum), last: num(raw.last) } : { day: today, sum: 0, last: 0 };
    if (base.day !== today) { base.sum = base.sum + base.last; base.day = today; }
    base.last = dayPnl;
    store.set(PNL_KEY, base);
    return base.sum + dayPnl;
  }

  // 提交成绩 + 拉榜单：每 3 分钟一次，用户点「同步我的成绩」也走这里
  async function syncBoard(manual) {
    const t = toyRank();
    if (S.loggedIn) { try { await refresh('status'); } catch (_) { /* 拿最新当日盈亏，失败就用旧值 */ } }
    const dayPnl = num(S.me && S.me.realized_today);
    const cumPnl = totalPnl(dayPnl);
    if (t && S.loggedIn) {
      let ok = 0;
      try { await t.submitScore({ board: BOARD_DAY, score: clampScore(dayPnl) }); ok++; } catch (_) { /* 单榜失败不影响另一个 */ }
      try { await t.submitScore({ board: BOARD_ALL, score: clampScore(cumPnl) }); ok++; } catch (_) { }
      if (ok) { S.boardSyncAt = Date.now(); S.boardSyncFail = 0; } else { S.boardSyncFail = (S.boardSyncFail || 0) + 1; }
    }
    await loadBoard();
    if (manual) {
      if (!t) toast('在 B站 App 的 Toy 里打开才能同步成绩', 'bad');
      else if (!S.loggedIn) toast('先登录，登录后才会上榜', 'bad');
      else if (S.boardSyncFail) toast('成绩没提交上，稍后再点一次试试', 'bad');
      else if (S.inToy === false || (S.board && S.board.error && /handshake|unsupported|parent|timeout/i.test(String(S.board.error)))) toast('在 B站 App 的 Toy 里打开才能同步成绩', 'bad');
      else toast(`已同步 · 今日 ${fmtSigned(dayPnl)} / 累计 ${fmtSigned(cumPnl)}`, 'good');
    }
  }

  async function loadBoard() {
    const t = toyRank();
    const period = boardPeriod();
    if (!t) { S.board = { period, list: [], mine: null, noSdk: true }; renderBoard(); return; }
    const board = period === 'all' ? BOARD_ALL : BOARD_DAY;
    let list = [], mine = null, error = '';
    try { list = await t.getRankList({ board, period, limit: 100 }); netOk(); }
    catch (err) { error = (err && err.message) || '榜单读取失败'; }
    if (S.loggedIn) { try { mine = await t.getMyRank({ board, period }); } catch (_) { mine = null; } }
    S.board = { period, list: Array.isArray(list) ? list : [], mine, error };
    renderBoard();
  }

  function renderBoard() {
    const b = S.board || {};
    const period = boardPeriod();
    const periodTxt = period === 'all' ? '永久榜' : '今日榜';
    $$('#boardTab button').forEach((x) => { x.classList.toggle('on', x.dataset.period === period); });
    const wc = $('#boardMe');
    if (wc) {
      const mine = b.mine;
      if (b.noSdk || S.inToy === false) {
        wc.className = 'ex-warrior ex-board-me empty';
        wc.title = '';
        wc.innerHTML = '<span class="wl">在 B站 App 的 Toy 里打开才能上榜，浏览器里只能围观</span>';
      } else if (mine && mine.ranked) {
        wc.className = 'ex-warrior ex-board-me';
        wc.title = `${periodTxt}里我的名次`;
        wc.innerHTML = `<span class="medal" aria-hidden="true">我</span><span class="wl">${periodTxt}第 <b>${NF0.format(num(mine.rank))}</b> 名</span><em class="${sgnCls(num(mine.score))}">${fmtSigned(mine.score)}</em>`;
      } else {
        wc.className = 'ex-warrior ex-board-me empty';
        wc.title = '';
        wc.textContent = `${periodTxt}还没我的名次，赚了钱再来`;
      }
    }
    $('#boardCap').textContent = period === 'all' ? '累计盈亏' : '今日盈亏';
    const tip = $('#boardSyncTip');
    if (tip) tip.textContent = S.boardSyncAt ? `上次同步 ${hm(S.boardSyncAt)} · 每 3 分钟自动一次` : '每 3 分钟自动同步一次';
    const host = $('#boardList');
    const rows = Array.isArray(b.list) ? b.list : [];
    const lim = S.boardAll ? 100 : 5;
    const myRank = b.mine && b.mine.ranked ? num(b.mine.rank) : 0;
    host.innerHTML = rows.length
      ? rows.slice(0, lim).map((r) => `<li class="${myRank && num(r.rank) === myRank ? 'me' : ''}"><span class="rk">${NF0.format(num(r.rank))}</span>${playerAvatar(r.avatar, r.nickname)}<span class="nm">${esc(r.nickname || '匿名玩家')}</span><b class="${sgnCls(num(r.score))}">${fmtSigned(r.score)}</b></li>`).join('')
      : `<li><span class="rk">-</span><span class="nm">${esc(S.inToy === false || b.noSdk ? '在 B站 App 的 Toy 里打开才能看到榜单' : (b.error ? boardErrText(b.error) : '还没有人上榜，先去赚一笔'))}</span><b></b></li>`;
    const more = $('#boardMore');
    more.hidden = rows.length <= 5;
    more.textContent = S.boardAll ? '收起，只看前 5' : `看全部（${rows.length}）`;
    more.setAttribute('aria-expanded', String(S.boardAll));
  }

  /* ------------------------------------------------------------------
     信箱 + 右下角信封 + 信纸
     ------------------------------------------------------------------ */
  const signName = (n) => (/^好兄弟/.test(n) ? n : '好兄弟 ' + n);
  function letterStatus(s) {
    const v = String(s == null ? '' : s).toLowerCase();
    if (['hit', 'confirmed', 'true', 'correct', 'right', 'win', '应验'].includes(v)) return 'hit';
    if (['miss', 'denied', 'false', 'wrong', 'lose', '打脸'].includes(v)) return 'miss';
    return 'waiting';
  }
  function normLetter(l) {
    // 玩家写的信：{id:"p-…", kind:"player", from:{name, avatar}}；没有结果印章
    const isPlayer = l.kind === 'player' || /^p-/.test(String(l.id));
    const who = isPlayer ? (l.from && typeof l.from === 'object' ? l.from : { name: l.from_name || l.from, avatar: l.from_avatar })
      : (l.npc && typeof l.npc === 'object' ? l.npc : { id: l.npc_id, name: l.npc_name });
    const name = who.name || (isPlayer ? '一位玩家' : '好兄弟');
    return {
      id: String(l.id), isPlayer, tMs: toMs(l.t != null ? l.t : l.created_at),
      npc: { id: who.id, name, avatar: who.avatar || (!isPlayer && who.id ? 'npc_' + who.id : '') },
      sign: who.signature || signName(name),
      rec: !isPlayer && who.resolved_n != null ? { n: num(who.resolved_n), hits: numOrNull(who.confirmed_n), rate: numOrNull(who.hit_rate) } : null,
      text: l.text || l.body || '', instruments: Array.isArray(l.instruments) ? l.instruments : [], direction: num(l.direction),
      status: isPlayer ? 'player' : letterStatus(l.status != null ? l.status : l.outcome), read: !!(l.read || l.read_at),
    };
  }
  const letterAvatar = (l) => (l.isPlayer ? playerAvatar(l.npc.avatar, l.npc.name) : avatar(l.npc.avatar, l.npc.name));
  const letterStamp = (l, big) => (l.isPlayer ? `<span class="ex-stamp pending judge">真假自己判断</span>` : stampHtml(l.status));
  async function loadLetters() {
    if (!S.loggedIn) return;
    const data = await api('/letters');
    netOk();
    const list = (Array.isArray(data) ? data : (data && data.letters) || []).map(normLetter).sort((a, b) => b.tMs - a.tMs);
    if (S.lettersReady) {
      const old = new Map(S.letters.map((l) => [l.id, l]));
      for (const l of list) {
        const o = old.get(l.id);
        if (o && !l.isPlayer && o.status === 'waiting' && l.status !== 'waiting') toast(`${l.sign} 的密信揭晓了：${l.status === 'hit' ? '应验' : '打脸'}`, l.status === 'hit' ? 'good' : 'bad');
      }
    }
    S.letters = list;
    S.lettersReady = true;
    renderLetters();
    maybePopEnvelope();
  }
  function renderLetters() {
    const host = $('#mailList');
    const unread = S.loggedIn ? S.letters.filter((l) => !l.read).length : 0;
    const badge = (el) => { el.hidden = !unread; el.textContent = unread; };
    badge($('#mailBadge'));
    badge($('#tbMail'));
    badge($('#commMailBadge'));
    const rv = S.sent.filter((x) => x.status === 'rv').length;
    $('#mailTabs').hidden = !S.loggedIn;
    $$('#mailTabs button').forEach((b) => b.classList.toggle('on', b.dataset.mtab === S.mailTab));
    $('#mailInCount').textContent = S.letters.length ? S.letters.length : '';
    $('#mailOutCount').textContent = S.sent.length ? S.sent.length : '';
    $('#mailOutCount').title = rv ? `${rv} 封审核中` : '';
    if (!S.loggedIn) { host.innerHTML = '<div class="ex-empty">登录后，好兄弟会偷偷给你写信。<br><button type="button" class="ex-btn gold small" data-login>登录</button></div>'; return; }
    if (S.mailTab === 'sent') {
      if (S.sentMissing) { host.innerHTML = '<div class="ex-empty">寄出的信暂时看不到，稍后再来。</div>'; return; }
      if (!S.sent.length) { host.innerHTML = '<div class="ex-empty">还没寄过信。<br>在交易大厅点别人的头像或名字，就能给 TA 写一封密信（最多 100 字）。</div>'; return; }
      const lab = { rv: '审核中', ok: '已送达', bad: '没通过', busy: '没寄出' };
      host.innerHTML = S.sent.map((x) => `<div class="ex-mail sent st-${x.status}">
        ${playerAvatar(x.to.avatar, x.to.name)}<span class="from">寄给 ${esc(x.to.name)}<time>${esc(when(x.tMs))}</time></span>
        <span class="snip">${esc(x.text)}</span><span class="ex-ptag ${x.status}">${lab[x.status]}</span>
        ${x.status === 'bad' || x.status === 'busy' ? `<span class="why">${esc(x.note)}</span>` : ''}</div>`).join('');
      return;
    }
    if (!S.letters.length) { host.innerHTML = '<div class="ex-empty">信箱是空的。<br>今天下过单，好兄弟才可能给你写信；其他玩家也可能给你写。</div>'; return; }
    host.innerHTML = S.letters.map((l) => `<button type="button" class="ex-mail${l.read ? '' : ' unread'}${l.isPlayer ? ' player' : ''}" data-letter="${esc(l.id)}">
      ${letterAvatar(l)}<span class="from">${esc(l.sign)}${l.isPlayer ? '<em class="who-tag">玩家</em>' : ''}<time>${esc(when(l.tMs))}</time></span>
      <span class="snip">${esc(l.text)}</span>${letterStamp(l)}</button>`).join('');
  }
  // 好兄弟来信：不再盖住 K 线 / 价格 / 下单 / 持仓。
  // 电脑：从状态栏「信箱」按钮下方弹出一张小卡；手机：贴在底栏「信箱」上方。10 秒没点就收进信箱角标。
  // 教学进行中（holdEnvelope(true)）不弹，结束后补弹。
  const poppedKey = 'exch.popped';
  const ENV_STAY = 10000;
  let envLetter = null;
  let envHold = false;
  let envTimer = 0;
  function placeEnvelope() {
    const pop = $('#envPop');
    if (isPhone()) { pop.style.top = ''; pop.style.right = ''; return; }
    const b = $('#mailButton').getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    if (b.width && b.bottom > 0 && b.top < window.innerHeight) {
      // 贴着「信箱」下面，落在诚实小字那一行的右边空白处（诚实小字靠左，不会被盖住）
      pop.style.top = Math.round(b.bottom + 3) + 'px';
      pop.style.right = Math.max(8, Math.round(vw - b.right)) + 'px';
    } else {
      pop.style.top = '12px';
      pop.style.right = '12px';
    }
  }
  function maybePopEnvelope() {
    if (S.gate || envHold) return;
    const popped = store.get(poppedKey, []) || [];
    const fresh = S.letters.find((l) => !l.read && !popped.includes(l.id));
    if (!fresh || (envLetter && envLetter.id === fresh.id)) return;
    envLetter = fresh;
    popped.push(fresh.id);
    store.set(poppedKey, popped.slice(-50));
    const env = $('#envOpen');
    env.classList.remove('opening');
    $('#envTip').innerHTML = `<span class="who">${esc(fresh.sign)}</span> 来信`;
    $('#envPop').title = `${fresh.sign} 给你写了一封密信`;
    const seal = $('.ex-env-seal', env);
    probe('wax_seal').then((ok) => { if (ok && !seal.querySelector('img')) { seal.classList.add('has-img'); seal.innerHTML = art('wax_seal'); } });
    probe('envelope').then((ok) => { if (ok && !env.querySelector('.ex-env-img')) { env.classList.add('has-img'); env.insertAdjacentHTML('beforeend', `<img class="ex-env-img" src="${ASSET}envelope.png" alt="" draggable="false" />`); } });
    const pop = $('#envPop');
    placeEnvelope();
    pop.hidden = false;
    pop.style.animation = 'none'; void pop.offsetWidth; pop.style.animation = '';
    armEnvelope(ENV_STAY);
  }
  function armEnvelope(ms) { clearTimeout(envTimer); envTimer = setTimeout(() => hideEnvelope(true), ms); }
  // 收起来：信还在信箱里（未读角标），只是不再弹
  function hideEnvelope(toBadge) {
    clearTimeout(envTimer);
    const env = $('#envOpen');
    if (env.classList.contains('opening')) return;
    $('#envPop').hidden = true;
    envLetter = null;
    if (toBadge) {
      for (const id of ['#mailBadge', '#tbMail', '#commMailBadge']) {
        const b = $(id);
        if (b && !b.hidden) { b.classList.remove('bump'); void b.offsetWidth; b.classList.add('bump'); }
      }
    }
  }
  function holdEnvelope(on) {
    envHold = !!on;
    if (envHold) {
      // 正在弹着的那封先收回去，记录也撤掉，教学结束后再弹
      if (envLetter && !$('#envOpen').classList.contains('opening')) {
        const id = envLetter.id;
        hideEnvelope(false);
        const popped = (store.get(poppedKey, []) || []).filter((x) => x !== id);
        store.set(poppedKey, popped);
      }
    } else {
      maybePopEnvelope();
    }
  }
  function openEnvelope() {
    const env = $('#envOpen');
    if (!envLetter || env.classList.contains('opening')) return;
    clearTimeout(envTimer);
    env.classList.add('opening');
    const l = envLetter;
    // 社区面板切到「信箱」标签，读完信关掉就能看到信箱
    openCommunity('mail', { quiet: true });
    setTimeout(() => { $('#envPop').hidden = true; env.classList.remove('opening'); envLetter = null; openLetter(l.id); }, 750);
  }
  async function openLetter(id) {
    const l = S.letters.find((x) => x.id === String(id));
    if (!l) return;
    const paper = $('#letterPaper');
    const ok = await probe('letter_paper');
    paper.classList.toggle('has-paper', ok);
    if (ok) paper.style.setProperty('--paper-img', `url(${ASSET}letter_paper.png)`);
    const insts = l.instruments.map((x) => instName(x)).join('、');
    const dirTxt = l.direction > 0 ? '会涨' : l.direction < 0 ? '会跌' : '';
    paper.innerHTML = `
      <div class="l-head"><b>密 信</b><time>${esc(when(l.tMs))}</time></div>
      <div class="l-stamp">${letterStamp(l)}</div>
      <div class="l-body">${esc(l.text)}</div>
      ${!l.isPlayer && insts && dirTxt ? `<div class="l-tip">信里说：${esc(insts)} ${dirTxt}</div>` : ''}
      <div class="l-sign"><span>${esc(l.sign)}</span>${letterAvatar(l)}</div>
      <div class="l-foot">${l.isPlayer
        ? '这封信是今天交易大厅里的一位玩家写的，可能是真心话，也可能是骗你的，真假自己判断。'
        : `密信是游戏里的角色写的，可能是假的；准不准只看是哪个好兄弟写的，跟你是谁没关系。事后会在信箱盖章「应验」或「打脸」。${l.rec && l.rec.n > 0 ? `<br>${esc(l.npc.name)} 的往绩：已揭晓 ${fmtPts(l.rec.n)} 封${l.rec.hits != null ? `，应验 ${fmtPts(l.rec.hits)} 封` : ''}${l.rec.rate != null ? `（${Math.round(l.rec.rate <= 1 ? l.rec.rate * 100 : l.rec.rate)}%）` : ''}。` : ''}`}</div>`;
    openDialog($('#letterDlg'));
    if (!l.read) {
      l.read = true;
      renderLetters();
      api(`/letters/${encodeURIComponent(l.id)}/read`, { method: 'POST' }).catch(() => {});
    }
  }

  /* ------------------------------------------------------------------
     弹窗 / 主题 / 涨跌色 / 手机分页
     ------------------------------------------------------------------ */
  function openDialog(dlg) {
    if (!dlg) return;
    if (typeof dlg.showModal === 'function') { if (!dlg.open) dlg.showModal(); }
    else dlg.setAttribute('open', '');
    // showModal 会把焦点给第一个按钮，有时顺带把长弹窗滚到中间；总是从顶上开始看
    dlg.scrollTop = 0;
    requestAnimationFrame(() => { dlg.scrollTop = 0; });
  }
  function closeDialog(dlg) {
    if (!dlg) return;
    if (typeof dlg.close === 'function') dlg.close(); else dlg.removeAttribute('open');
    if (dlg.id === 'loginDlg' && loginCtl && loginCtl.destroy) loginCtl.destroy();
  }
  /* ------------------------------------------------------------------
     每日签到：服务器记，新的一天第一次上线弹一次，领 5000 积分
     ------------------------------------------------------------------ */
const CK = { loaded: false, state: null, busy: false, uid: '' };
  // 弹不弹只靠服务器：GET /checkin 的 claimed 决定。本地只记「这个账号今天已经弹过」避免反复打扰。
  function ckMe() { return (S.me && (S.me.id || S.me.name)) || ''; }
  function ckKey(day) { return 'exch.ck.seen.' + (CK.uid || ckMe()) + '.' + day; }
  function ckSeen(day) { try { return store.get(ckKey(day), 0) === 1; } catch (_) { return false; } }
  function ckMarkSeen(day) { try { store.set(ckKey(day), 1); } catch (_) { /* noop */ } }
  function ckRender(st) {
    const pts = num(st && st.points) || 0;
    $('#ckPoints').textContent = String(pts);
    $('#ckAmount').textContent = '+' + String(pts);
    $('#ckDay').textContent = (st && st.day) || '';
    const streak = num(st && st.streak) || 0;
    const total = num(st && st.total_days) || 0;
    $('#ckStreak').textContent = '连续签到 ' + streak + ' 天';
    $('#ckTotal').textContent = '累计 ' + total + ' 天';
    const who = (S.me && S.me.name) || '';
    $('#ckWho').textContent = who ? who + '，今天也来交易所看看？' : '今天也来交易所看看？';
    const claimed = !!(st && st.claimed);
    const btn = $('#ckClaim');
    btn.textContent = claimed ? '今天已经领过啦' : '领取签到奖励';
    btn.disabled = claimed;
    btn.classList.toggle('ghost', claimed);
    btn.classList.toggle('gold', !claimed);
    const msg = $('#ckMsg');
    msg.hidden = claimed ? false : true;
    if (claimed) { msg.className = 'ex-checkin-msg ok'; msg.textContent = '已领取 +' + pts + ' 积分（' + (st.day || '') + '）'; }
  }
  async function ckLoad() {
    if (!S.loggedIn) return null;
    try { CK.state = await api('/checkin'); CK.loaded = true; } catch (err) { handlePollError(err); return null; }
    CK.uid = (CK.state && CK.state.user_id) || ckMe();   // 服务器认出来的账号，切号后自动隔离
    return CK.state;
  }
  async function ckMaybePopup(force) {
    if (!S.loggedIn) return;
    const who = ckMe();
    if (CK.uid && who && CK.uid !== who) CK.loaded = false;   // 换账号了，重新问服务器
    const st = await ckLoad();
    if (!st) return;
    if (st.claimed) { ckMarkSeen(st.day); return; }           // 服务器说领过了：不弹
    if (!force && ckSeen(st.day)) return;                     // 这个账号今天已经弹过（关了也算）
    if ($('#loginDlg').open) return;                          // 登录框开着不抢焦点
    ckMarkSeen(st.day);
    CK.state = st;
    ckRender(st);
    openDialog($('#checkinDlg'));
  }
  async function ckClaim() {
    if (CK.busy) return;
    const btn = $('#ckClaim');
    const was = btn.textContent;
    CK.busy = true; btn.disabled = true; btn.textContent = '领取中…';
    const msg = $('#ckMsg');
    try {
      const st = await api('/checkin', { method: 'POST' });
      CK.state = st; CK.loaded = true; ckMarkSeen(st.day || '');
      ckRender(st);
      const pts = num(st.points) || 0;
      msg.hidden = false; msg.className = 'ex-checkin-msg ok';
      msg.textContent = st.claimed ? '已到账 +' + pts + ' 积分' : '今天已经领过啦';
      // 余额在 /status 里，重新拉一次让顶栏和下单面板同步
      loadStatus().catch(() => {});
      toast('签到成功，+' + pts + ' 积分', 'good');
    } catch (err) {
      msg.hidden = false; msg.className = 'ex-checkin-msg';
      msg.textContent = (err && err.message) || '领取失败，稍后再试';
      btn.disabled = false; btn.textContent = was;
      handlePollError(err);
    } finally {
      CK.busy = false;
    }
  }

  function applyUpDown(mode) {
    document.documentElement.dataset.updown = mode === 'red' ? 'red' : 'green';
    $('#colorSwap').textContent = mode === 'red' ? '红涨绿跌' : '绿涨红跌';
    $('#colorSwap').title = '点一下换成' + (mode === 'red' ? '绿涨红跌' : '红涨绿跌');
    Chart.readColors();
  }
  function bumpBadge(view, n) {
    if (view === 'news' && S.newsLocked !== false) return;
    // 电脑上聊天收起时，标题上显示「3 条新消息」
    if (view === 'chat' && !isPhone()) { if (fold.chat) { S.chatUnseen += n; renderChatFold(); } return; }
    if (!isPhone() || S.view === view) return;
    S.badges[view] = (S.badges[view] || 0) + n;
    const el = view === 'news' ? $('#tbNews') : view === 'chat' ? $('#tbChat') : null;
    if (el) { el.hidden = false; el.textContent = S.badges[view] > 99 ? '99+' : S.badges[view]; }
  }
  const phoneMq = window.matchMedia('(max-width: 820px)');
  const isPhone = () => phoneMq.matches;
  function setView(v) {
    S.view = v;
    document.body.dataset.view = v;
    try { sessionStorage.setItem('exch.view', v); } catch (_) { /* noop */ }
    $$('#tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.goto === v));
    S.badges[v] = 0;
    if (v === 'news') $('#tbNews').hidden = true;
    if (v === 'chat') { const tb = $('#tbChat'); if (tb) tb.hidden = true; }
    if (isPhone()) {
      window.scrollTo(0, 0);
      requestAnimationFrame(() => {
        fitPhonePanels();
        if (v === 'chat') chatToBottom();
        if (v === 'trade') Chart.resize();
      });
    }
  }
  function fitPhonePanels() {
    if (!isPhone()) { document.body.style.removeProperty('--ex-fill-h'); return; }
    const main = $('.ex-main');
    const top = main.getBoundingClientRect().top + window.scrollY;
    const tab = $('#tabbar').offsetHeight || 64;
    const h = Math.max(360, Math.floor((window.visualViewport ? window.visualViewport.height : window.innerHeight) - top - tab - 10));
    document.body.style.setProperty('--ex-fill-h', h + 'px');
  }

  /* ------------------------------------------------------------------
     社区面板（电脑：中栏下单区下面，榜单 / 多空比 / 信箱 三个标签；手机：外壳不占位，跟底栏切页）
     入口改道：状态栏「信箱」、K 线下小多空条、信封、写完玩家密信 → 都来这里
     ------------------------------------------------------------------ */
  const COMM_ALIAS = { board: 'board', rank: 'board', leaderboard: 'board', votes: 'votes', vote: 'votes', ratio: 'votes', mail: 'mail', letters: 'mail', inbox: 'mail' };
  function setCommTab(tab) {
    fold.comm = tab;
    saveFold();
    const box = $('#community');
    box.dataset.tab = tab;
    $$('#commTabs [data-ctab]').forEach((b) => { const on = b.dataset.ctab === tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
  }
  function openCommunity(tab, opts) {
    tab = COMM_ALIAS[tab] || 'board';
    const quiet = opts && opts.quiet;
    setCommTab(tab);
    if (isPhone()) {
      if (quiet) return;
      setView(tab === 'mail' ? 'mail' : 'board');
      if (tab === 'votes') requestAnimationFrame(() => requestAnimationFrame(() => { const v = $('.ex-votes-panel'); if (v) v.scrollIntoView({ block: 'start' }); }));
      return;
    }
    if (quiet) return;
    const box = $('#community');
    // 整块进得了屏幕就让它整个露出来，进不了就把标签那一行放到上面
    const r = box.getBoundingClientRect();
    if (r.top < 0 || r.bottom > window.innerHeight) box.scrollIntoView({ behavior: 'smooth', block: r.height < window.innerHeight - 24 ? 'nearest' : 'start' });
  }

  /* ------------------------------------------------------------------
     交易大厅：电脑上可以收成一行（标题显示「3 条新消息」）；第一次看聊天时一行灰色提示
     ------------------------------------------------------------------ */
  function renderChatFold() { if (!CHAT_ON) return;
    const panel = $('#chatPanel');
    panel.classList.toggle('folded', fold.chat);
    const b = $('#chatFold');
    b.textContent = fold.chat ? '展开' : '收起';
    b.setAttribute('aria-expanded', String(!fold.chat));
    b.title = fold.chat ? '展开聊天' : '收起聊天';
    const nw = $('#chatNew');
    nw.hidden = !(fold.chat && S.chatUnseen > 0);
    nw.textContent = (S.chatUnseen > 99 ? '99+' : S.chatUnseen) + ' 条新消息';
  }
  function setChatFold(folded) { if (!CHAT_ON) return;
    fold.chat = !!folded;
    saveFold();
    if (!fold.chat) S.chatUnseen = 0;
    renderChatFold();
    if (!fold.chat) requestAnimationFrame(chatToBottom);
  }
  function renderChatTip() { if (!CHAT_ON) return;
    $('#chatTip').hidden = !!store.get('exch.chatHint', 0);
  }

  /* ------------------------------------------------------------------
     手机：点了做多 / 做空，自动滚到下单键露出来
     ------------------------------------------------------------------ */
  function scrollToSubmit() {
    const btn = $('#submitOrder');
    if (!btn || $('#orderForm').hidden) return;
    if (isPhone() && S.view !== 'trade') setView('trade');
    const r = btn.getBoundingClientRect();
    const tab = isPhone() ? ($('#tabbar').offsetHeight || 64) : 0;
    const bottomLimit = window.innerHeight - tab - 10;
    if (r.top >= 8 && r.bottom <= bottomLimit) return;
    window.scrollBy({ top: r.bottom - bottomLimit, behavior: 'smooth' });
  }

  /* ------------------------------------------------------------------
     给新手教学（tour.js）用的接口；tour.js 不存在时页面照常工作
     ------------------------------------------------------------------ */
  function startTour() {
    if (window.ExchangeTour && typeof window.ExchangeTour.start === 'function') { window.ExchangeTour.start(); return true; }
    return false;
  }
  function readyDetail() {
    const me = S.me || {};
    return {
      loggedIn: !!S.loggedIn,
      allowed: !S.gate && me.allowed !== false,
      open: !!S.open,
      openCount: S.loggedIn ? S.positions.length : 0,
      // 只看是否真的下过单 / 有持仓（不再看名字，否则登录就恒为真、教学永远不弹）
      tradedToday: !!(S.loggedIn && (S.today.length > 0 || S.positions.length > 0)),
    };
  }
  // 页面数据第一次就绪（状态 + 持仓都读到；没登录 / 内测挡住时状态读到就算）后派发一次 exch:ready
  function checkReady(force) {
    if (S.readyFired) return;
    if (!force && !(S.status && (!S.loggedIn || posLoadedOnce))) return;
    S.readyFired = true;
    S.readyDetail = readyDetail();
    window.ExchangeUI.readyDetail = S.readyDetail;
    try { document.dispatchEvent(new CustomEvent('exch:ready', { detail: S.readyDetail })); } catch (e) { console.warn('[exchange] exch:ready', e); }
  }
  window.ExchangeUI = {
    isPhone: () => isPhone(),
    setView: (v) => { if (['trade', 'news', 'chat', 'board', 'mail'].includes(v)) setView(v); },
    openCommunity: (tab) => openCommunity(tab),
    scrollToSubmit: () => scrollToSubmit(),
    holdEnvelope: (on) => holdEnvelope(on),
    toast: (msg) => toast(String(msg == null ? '' : msg)),
    openRules: () => openDialog($('#rulesDlg')),
    openDisclaimer: () => openDialog($('#disclaimerDlg')),
    readyDetail: null,
  };
  // 教学结束（tour.js 派发）：万一没调 holdEnvelope(false)，这里也把教学期间到的信补弹出来
  document.addEventListener('exch:tour-end', () => { if (envHold) holdEnvelope(false); });

  /* ------------------------------------------------------------------
     轮询调度：每个接口一个 poller，单飞（上一个请求没回来就不发下一个），全页只有一个 500ms 定时器。
     切到后台全部暂停；回来时到点的照常发，离开超过 20 秒就整页重拉一次。
     页面上的操作（下单、平仓、发言…）之后用 run(true) 立刻刷新：正好有请求在路上就等它回来再补一次，
     不会两个同时飞。
       ticks 3 秒（休市 30 秒）· chat 5 秒（每 60 秒拿一次完整列表）· news 10 秒（每 30 秒完整列表）
       positions 有持仓 5 秒、没有 15 秒（今日已平 30 秒）· status 30 秒 · letters / 寄出的信 30 秒
       instruments / votes / leaderboard 60 秒
     ------------------------------------------------------------------ */
  const P = {};
  function poller(name, interval, fn) {
    const p = { name, last: 0, inflight: null, again: false };
    p.due = () => {
      const ms = typeof interval === 'function' ? interval() : interval;
      return !!ms && Date.now() - p.last >= ms;
    };
    p.run = (force) => {
      if (p.inflight) { if (force) p.again = true; return p.inflight; }
      if (!force && !p.due()) return null;
      p.last = Date.now();
      p.inflight = Promise.resolve().then(fn).catch((err) => { handlePollError(err); return undefined; }).finally(() => {
        p.inflight = null;
        if (p.again) { p.again = false; p.run(true); }
      });
      return p.inflight;
    };
    P[name] = p;
    return p;
  }
  poller('status', 30000, () => loadStatus());
  poller('ticks', () => (S.open ? 3000 : 30000), () => loadTicks());
  poller('instruments', 60000, () => loadInstruments());
  poller('news', 10000, () => loadNews(S.wantFullNews || Date.now() - S.newsFullAt >= 30000));
  poller('chat', 5000, () => loadChat(S.wantFullChat || Date.now() - S.chatFullAt >= 60000));
  poller('positions', () => (S.loggedIn ? (S.positions.length ? 5000 : 15000) : 0), () => loadPositions(S.wantToday || Date.now() - S.todayAt >= 30000));
  poller('letters', () => (S.loggedIn ? 30000 : 0), () => loadLetters());
  poller('sent', () => (S.loggedIn && !S.sentMissing ? 30000 : 0), () => loadSent());
  poller('votes', 60000, () => loadVotes());
  poller('board', SYNC_MS, () => syncBoard(false));
  const refresh = (name) => (P[name] ? P[name].run(true) : null);
  let schedTimer = 0;
  function startScheduler() {
    if (schedTimer) return;
    schedTimer = setInterval(() => {
      if (document.hidden || S.gate) return;
      for (const k in P) P[k].run(false);
    }, 500);
  }

  function reloadAll(skipInst) {
    S.tickSince = 0;
    S.lastTick = {};
    S.wantFullNews = true;
    S.wantFullChat = true;
    S.wantToday = true;
    return Promise.allSettled([
      (skipInst ? Promise.resolve() : refresh('instruments')).then(() => loadCandles()).catch(handlePollError),
      refresh('news'), refresh('chat'), refresh('votes'), refresh('board'),
      S.loggedIn ? refresh('positions') : null,
      S.loggedIn ? refresh('letters') : null,
      S.loggedIn ? refresh('sent') : null,
    ]);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { S.hiddenAt = Date.now(); return; }
    const away = S.hiddenAt ? Date.now() - S.hiddenAt : 0;
    S.hiddenAt = 0;
    if (S.gate) return;
    // 离开不久：调度器会把到点的接口补上；离开很久：状态 + 全部重拉
    if (away > 20000) Promise.resolve(refresh('status')).then((ok) => { if (ok) reloadAll(); });
  });

  /* ------------------------------------------------------------------
     事件绑定
     ------------------------------------------------------------------ */
  function bind() {
    $('#instTabs').addEventListener('click', (e) => { const b = e.target.closest('.ex-tab'); if (b) selectInst(b.dataset.inst); });
    $('#tfSwitch').addEventListener('click', (e) => { const b = e.target.closest('[data-tf]'); if (b) selectTf(b.dataset.tf); });
    $$('#tfSwitch button').forEach((b) => b.classList.toggle('on', b.dataset.tf === S.tf));
    $$('.ex-side').forEach((b) => {
      b.onclick = () => {
        if (S.side !== b.dataset.side) { S.side = b.dataset.side; $('#slInput').value = ''; $('#tpInput').value = ''; renderOrder(); }
        // 手机：点了方向自动滚到下单键露出来（做多 / 做空不是下单键）
        if (isPhone()) requestAnimationFrame(scrollToSubmit);
      };
    });
    $('#levChips').addEventListener('click', (e) => { const b = e.target.closest('[data-lev]'); if (!b) return; S.lev = Number(b.dataset.lev); store.set('exch.lev', S.lev); renderOrder(); });
    // 止损 / 止盈、费用明细：记住上次展开 / 收起
    $('#sltpBox').open = fold.sltp;
    $('#sltpBox').addEventListener('toggle', () => { fold.sltp = $('#sltpBox').open; saveFold(); });
    $('#previewMore').open = fold.more;
    $('#previewMore').addEventListener('toggle', () => { if (foldBusy) return; fold.more = $('#previewMore').open; saveFold(); });
    $('#marginInput').addEventListener('input', (e) => setMargin(e.target.value, 'input'));
    $('#marginInput').addEventListener('change', (e) => setMargin(e.target.value));
    $('#marginInput').addEventListener('blur', (e) => setMargin(e.target.value));
    $('#marginRange').addEventListener('input', (e) => setMargin(e.target.value, 'range'));
    $('#marginQuick').addEventListener('click', (e) => { const b = e.target.closest('[data-m]'); if (!b) return; setMargin(b.dataset.m === 'max' ? maxMargin() : Number(b.dataset.m)); });
    $('#slInput').addEventListener('input', renderOrderPreview);
    $('#tpInput').addEventListener('input', renderOrderPreview);
    $('#sltpBox').addEventListener('click', (e) => {
      const b = e.target.closest('[data-sl],[data-tp]');
      if (!b) return;
      const q = S.quotes[S.cur];
      if (!q) return;
      const long = S.side === 'long', openPx = long ? q.ask : q.bid, lev = S.lev;
      if (b.dataset.sl) { const f = Number(b.dataset.sl) / lev; $('#slInput').value = round2(long ? openPx * (1 - f) : openPx * (1 + f)).toFixed(2); }
      if (b.dataset.tp) { const g = Number(b.dataset.tp) / lev; $('#tpInput').value = round2(long ? openPx * (1 + g) : Math.max(0.01, openPx * (1 - g))).toFixed(2); }
      renderOrderPreview();
    });
    $('#submitOrder').onclick = submitOrder;
    $('#posTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-ptab]'); if (!b) return; S.posTab = b.dataset.ptab; renderPositions(); });
    $('#posList').addEventListener('click', onPosAction);
    $('#posList').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !e.target.closest('.ex-edit')) return;
      const save = e.target.closest('.ex-pos').querySelector('[data-act="save"]');
      if (save) save.click();
    });
    // 小道消息锁页：前去关注 / 已关注？点击解锁
    const followBtn = $('#newsFollowBtn');
    if (followBtn) followBtn.addEventListener('click', () => { goAuthorSpace(); });
    const checkBtn = $('#newsCheckBtn');
    if (checkBtn) checkBtn.addEventListener('click', () => onNewsCheck(checkBtn));
    $('#newsFilter').addEventListener('click', (e) => { const b = e.target.closest('[data-nf]'); if (!b) return; S.newsFilter = b.dataset.nf; $$('#newsFilter button').forEach((x) => x.classList.toggle('on', x === b)); renderNews(); });
    // 点新闻卡展开 / 收起（正文、消息源头像、大印章）
    $('#newsList').addEventListener('click', (e) => {
      if (e.target.closest('a, button')) return;
      const card = e.target.closest('.ex-news');
      if (card) toggleNews(card);
    });
    $('#newsList').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('.ex-news');
      if (!card || e.target !== card) return;
      e.preventDefault();
      toggleNews(card);
    });
    $('#newsJump').onclick = () => { $('#newsList').scrollTop = 0; $('#newsJump').hidden = true; };
    $('#newsList').addEventListener('scroll', (e) => { if (e.target.scrollTop < 20) $('#newsJump').hidden = true; }, { passive: true });
    if (CHAT_ON) {
    $('#chatJump').onclick = chatToBottom;
    $('#chatList').addEventListener('scroll', () => { if (chatNearBottom()) $('#chatJump').hidden = true; }, { passive: true });
    $('#chatList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-rep]');
      if (b && !b.disabled) { onReport(b); return; }
      const w = e.target.closest('[data-write]');
      if (w) openCompose(w.dataset.write);
    });
    }
    $('#composeText').addEventListener('input', () => { updateComposeCount(); if (!$('#composeMsg').classList.contains('ok')) composeMsg('', ''); });
    $('#composeSend').onclick = sendCompose;
    $('#mailTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-mtab]'); if (!b) return; S.mailTab = b.dataset.mtab; renderLetters(); if (S.mailTab === 'sent') refresh('sent'); });
    if (CHAT_ON) {
    $('#chatForm').addEventListener('submit', sendChat);
    // 回车自己处理：按钮在冷却 / 空输入时浏览器不会触发表单提交；拼音输入法选词的回车不算
    $('#chatInput').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      sendChat(e);
    });
    $('#chatInput').addEventListener('input', updateChatCount);
    $('#chatInput').addEventListener('focus', () => { if (isPhone()) document.body.classList.add('ex-kb'); });
    $('#chatInput').addEventListener('blur', () => document.body.classList.remove('ex-kb'));
    }
    $('#votesList').addEventListener('click', (e) => { const b = e.target.closest('[data-vote]'); if (!b) return; vote(b.closest('.ex-vote').dataset.inst, b.dataset.vote); });
    $('#boardTab').addEventListener('click', (e) => {
      const b = e.target.closest('[data-period]');
      if (!b || b.dataset.period === boardPeriod()) return;
      S.boardPeriod = b.dataset.period === 'all' ? 'all' : 'day';
      S.boardAll = false;
      renderBoard();
      loadBoard().catch(() => { });
    });
    if ($('#boardSync')) $('#boardSync').onclick = () => { syncBoard(true); };
    $('#boardMore').onclick = () => { S.boardAll = !S.boardAll; renderBoard(); };
    $('#mailList').addEventListener('click', (e) => { const b = e.target.closest('[data-letter]'); if (b) openLetter(b.dataset.letter); });
    // 社区面板标签 + 入口改道
    $('#commTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-ctab]'); if (b) setCommTab(b.dataset.ctab); });
    $('#mailButton').onclick = () => openCommunity('mail');
    $('#miniRatio').onclick = () => openCommunity('votes');
    $('#posSummary').onclick = () => {
      if (S.posTab !== 'open') { S.posTab = 'open'; renderPositions(); }
      $('.ex-pos-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    $('#envOpen').onclick = openEnvelope;
    $('#envOpenBtn').onclick = openEnvelope;
    $('#envClose').onclick = () => hideEnvelope(true);
    $('#envPop').addEventListener('pointerenter', () => clearTimeout(envTimer));
    $('#envPop').addEventListener('pointerleave', () => { if (envLetter) armEnvelope(4000); });
    // 「完整规则›」带 data-rules，由下面全局的 [data-rules] 点击处理打开规则弹窗（tour.js 的「看完整规则」也点它）
    // 「教学」按钮和规则弹窗里的「从头看新手教学」：tour.js 没加载出来时退回到规则弹窗
    $('#tourButton').onclick = () => { if (!startTour()) { openDialog($('#rulesDlg')); toast('新手教学还没加载出来，先看看规则'); } };
    $('#rulesTour').onclick = () => {
      closeDialog($('#rulesDlg'));
      if (!startTour()) toast('新手教学还没加载出来，刷新页面再试');
    };
    if (CHAT_ON) {
    // 聊天：电脑上可以收起；第一次看聊天的提示，关了不再出
    $('#chatFold').onclick = () => setChatFold(!fold.chat);
    $('#chatTipX').onclick = () => { store.set('exch.chatHint', 1); renderChatTip(); };
    }
    $('#tabbar').addEventListener('click', (e) => { const b = e.target.closest('[data-goto]'); if (b) setView(b.dataset.goto); });
    $('#themeToggle').onclick = () => {
      const n = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = n;
      try { localStorage.setItem('blockforge.theme', n); } catch (_) { /* noop */ }
      Chart.readColors();
    };
    // 登出：清掉本地令牌（三个键在 localStorage / sessionStorage 都清一遍），再重载页面回到未登录态
    $('#logoutBtn').onclick = () => {
      if (!confirm('确定要登出吗？')) return;
      // 顺手吊销服务端会话：密码模式走 /api/auth/logout 真删 auth_sessions 那一行；
      // demo 模式这个接口不存在，请求失败也无所谓，不阻塞登出。
      let t = '';
      try {
        for (const k of TOKEN_KEYS) {
          const raw = localStorage.getItem(k) || sessionStorage.getItem(k);
          if (!raw) continue;
          t = raw.replace(/^"|"$/g, '');
          break;
        }
      } catch (_) { /* noop */ }
      if (t) {
        try { fetch(ORIGIN + '/api/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + t }, keepalive: true }).catch(() => {}); } catch (_) { /* noop */ }
      }
      TOKEN_KEYS.forEach((k) => {
        try { localStorage.removeItem(k); sessionStorage.removeItem(k); } catch (_) { /* noop */ }
      });
      S.loggedIn = false;
      location.reload();
    };
    // 管理后台入口：只有 is_admin 的账号在顶栏能看到这个按钮（后端 /status 的 me.is_admin）
    $('#adminLink').onclick = () => { location.href = '/exchange/admin.html'; };
    $('#ckClaim').onclick = () => { ckClaim(); };
    // 点顶栏头像/名字：随时手动打开签到（领过就显示“今天已经领过啦”）
    const ckOpen = document.getElementById('ckEntry');
    if (ckOpen) ckOpen.onclick = () => { ckMaybePopup(true); };
    window.addEventListener('blockforge:skin', () => Chart.readColors());
    $('#colorSwap').onclick = () => { const m = document.documentElement.dataset.updown === 'red' ? 'green' : 'red'; store.set('exch.updown', m); applyUpDown(m); };
    document.addEventListener('click', (e) => {
      const close = e.target.closest('[data-close]');
      if (close) { closeDialog(close.closest('dialog')); return; }
      if (e.target.closest('[data-login]')) { openLogin(); return; }
      // 规则 / 免责声明可以互相跳：先关掉当前这个弹窗再开另一个，不叠两层
      const swap = (sel) => { const cur = e.target.closest('dialog'); if (cur && cur.id !== sel.slice(1)) closeDialog(cur); openDialog($(sel)); };
      if (e.target.closest('[data-rules]')) { swap('#rulesDlg'); return; }
      if (e.target.closest('[data-disclaimer]')) { swap('#disclaimerDlg'); return; }
      // 点弹窗外面的遮罩关掉
      if (e.target.tagName === 'DIALOG' && e.target.open) {
        const r = e.target.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeDialog(e.target);
      }
    });
    $('#rulesDlg').addEventListener('close', () => store.set('exch.rulesSeen', 1));
    window.addEventListener('resize', () => { if (isPhone()) fitPhonePanels(); if (envLetter && !$('#envPop').hidden) placeEnvelope(); }, { passive: true });
    if (phoneMq.addEventListener) phoneMq.addEventListener('change', () => { fitPhonePanels(); Chart.resize(); });
  }

  /* ------------------------------------------------------------------
     启动
     ------------------------------------------------------------------ */
  let booted = false;
  async function boot() {
    if (booted) return;
    booted = true;
    $('#tabbar').querySelectorAll('i').forEach((i) => { const k = 'tb_' + i.className.replace('tb-', ''); i.style.backgroundImage = pixUrl(k); });
    applyUpDown(store.get('exch.updown', 'green'));
    renderTabs();
    renderQuote();
    Chart.init();
    bind();
    await checkNewsFollow();          // 小道消息：进页面先判定关注状态
    if (toyRank() && typeof window.toy.getContainerState === 'function') {
      try { await window.toy.getContainerState(); S.inToy = true; }
      catch (_) { S.inToy = false; }    // 浏览器里会报 unsupported on web
    }
    syncBoard(false);                  // 排行榜：首屏提交一次成绩（失败不影响页面）
    try {                              // 关闭页面时兜底提交一次（onPageClose 不保证送达）
      if (toyRank() && typeof window.toy.onPageClose === 'function') window.toy.onPageClose(() => { syncBoard(false); });
    } catch (_) { /* 不支持就靠 3 分钟定时 */ }
    let v = 'trade';
    try { v = sessionStorage.getItem('exch.view') || 'trade'; } catch (_) { /* noop */ }
  if (!['trade', 'news', 'chat', 'board', 'mail'].includes(v)) v = 'trade';
    setView(['trade', 'news', 'chat', 'board', 'mail'].includes(v) ? v : 'trade');
    setCommTab(fold.comm);
    renderChatFold();
    renderChatTip();
    setMargin(S.margin);
    renderOrder();
    renderPositions();
    renderLetters();
    renderVotes();
    renderBoard();
    setInterval(clockTick, 1000);

    let ok = false;
    try { ok = await loadStatus(); }
    catch (err) {
      handlePollError(err);
      $('#marketLabel').textContent = '连不上交易所';
      toast(err.message || '连不上交易所，稍后刷新试试', 'bad');
    }
    document.body.classList.remove('ex-booting');
    if (S.gate === 'beta') { checkReady(true); return; }
    // 不登录连行情都不给看的话（接口 401），换成整页登录卡
    try {
      await loadInstruments();
    } catch (err) {
      if (err.status === 401) { showGate('login'); checkReady(true); return; }
      handlePollError(err);
    }
    P.status.last = Date.now();
    P.instruments.last = Date.now();
    await reloadAll(true);
    // 规则不再第一次打开就自动弹（新手教学 tour.js 自己决定要不要出现）；「完整规则›」和「教学」随时能看
    checkReady();
    startScheduler();
    void ckMaybePopup();          // 新的一天第一次上线：弹签到（领过/今天弹过就不弹）
    void ok;
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
