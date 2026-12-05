// electron/main.cjs
// 主进程：密钥、API、缓存、本地库。渲染层永远拿不到 Secret。
const { app, BrowserWindow, ipcMain, session, protocol } = require('electron');
const path = require('path');
const fs = require('fs');

// ---------- 自定义协议：让打包版以 http 风格的源加载 dist ----------
// dist/index.html 是 <script type="module">，Chromium 在 file:// 下会以
// CORS（origin 'null'）拒绝加载 ES module，直接用 loadFile 会导致安装包白屏。
// 注册 app:// 协议并映射到 dist，等价于一个本地静态站点。
// registerSchemesAsPrivileged 必须在 app ready 之前调用，所以放模块顶层。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

// ---------- 读 .env（极简解析，不引依赖） ----------
function parseEnv(text) {
  // /\r?\n/ 兼容 CRLF；(.*?)\s*$ 吃掉行尾空白，避免密钥带上 \r 或空格
  String(text).split(/\r?\n/).forEach((line) => {
    if (/^\s*(#|$)/.test(line)) return;
    const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*?)\s*$/);
    if (!m) return;
    const v = m[2].trim().replace(/^["']|["']$/g, '').trim();
    // 进程环境变量优先，不被文件覆盖
    if (v && !process.env[m[1]]) process.env[m[1]] = v;
  });
}

function loadEnv() {
  // 按顺序从下列位置找密钥，找到第一个就停。
  // 分发包可通过 build.extraResources 把 .env 放进 resources/ 做到装完即用。
  // 兼容 Windows 资源管理器把 ".env" 存成 ".env.txt" 的常见情况。
  const dirs = [
    path.join(__dirname, '..'),                      // 开发：项目根
    app.getPath('userData'),                          // 打包版：用户数据目录
    process.resourcesPath || '',                      // 打包版：resources
    path.dirname(app.getPath('exe')),                 // 打包版：exe 同级
  ];
  const names = ['.env', '.env.txt', 'env.txt', 'secret.txt'];
  for (const d of dirs) {
    if (!d) continue;
    for (const n of names) {
      const p = path.join(d, n);
      try {
        if (fs.existsSync(p)) { parseEnv(fs.readFileSync(p, 'utf-8')); return p; }
      } catch (e) { console.error('load env failed', p, e); }
    }
  }
  return null;
}

/** 应用内保存的密钥：%APPDATA%\ZhihuCompanion\secret.json
 *  不要求用户手动放文件，避免扩展名/隐藏文件/目录名出错。
 *  注意：loadEnv 写入的 process.env.ZHIHU_SECRET 优先级高于本文件。 */
function secretFile() {
  return path.join(app.getPath('userData'), 'secret.json');
}
function readSavedSecret() {
  try {
    const raw = fs.readFileSync(secretFile(), 'utf-8');
    const v = JSON.parse(raw);
    return typeof v?.secret === 'string' ? v.secret.trim() : '';
  } catch { return ''; }
}
function writeSavedSecret(s) {
  const dir = app.getPath('userData');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(secretFile(), JSON.stringify({ secret: String(s || '').trim() }), 'utf-8');
}

let SECRET = '';
const API = 'https://developer.zhihu.com';
const isDev = !app.isPackaged;

// ---------- 本地存储：JSON 文件 ----------
// 刻意不用 better-sqlite3：它是 native 模块，Electron 下要 rebuild，
// Windows 上经常卡在 node-gyp。6 天工期不值得冒这个险。
let DATA_DIR = '';
// id 来自渲染层 IPC，必须先清洗再拼路径，避免 ../ 穿越写到 cache 目录外
const cacheFile = (id) => {
  const safe = String(id ?? '').replace(/[^a-zA-Z0-9_%-]/g, '_').slice(0, 120);
  return path.join(DATA_DIR, 'cache', `${safe || 'empty'}.json`);
};
const HISTORY = () => path.join(DATA_DIR, 'history.json');
const LIKES = () => path.join(DATA_DIR, 'likes.json');

function ensureDirs() {
  DATA_DIR = path.join(app.getPath('userData'), 'data');
  fs.mkdirSync(path.join(DATA_DIR, 'cache'), { recursive: true });
}
function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return fallback; }
}
function writeJson(p, obj) {
  try { fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf-8'); } catch (e) { console.error(e); }
}

/** 内容页白名单：只看 path、忽略 query（?q= / ?zpf= / utm_* 都不影响判定）。
 *  与 electron/inject/probe.js、src/App.tsx、src/lib/ai.ts 的同名函数逐字一致。
 *  列表页（搜索/首页/热榜/登录页）不是「看过的文章」，不能进浏览历史。 */
function isContentUrl(u) {
  let m;
  try { m = new URL(String(u || '')); } catch (e) { return false; }
  if (!/(^|\.)zhihu\.com$/i.test(m.hostname)) return false;
  const p = m.pathname.replace(/\/+$/, '');
  return /^\/question\/\d+(\/answer\/\d+)?$/.test(p) ||
         /^\/(p|answer)\/\d+$/.test(p);
}

// ---------- app:// 静态资源 ----------
const DIST_DIR = path.join(__dirname, '..', 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

function registerAppProtocol() {
  protocol.handle('app', (request) => {
    try {
      const u = new URL(request.url);
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '') || 'index.html';
      const file = path.resolve(DIST_DIR, rel);
      // 只允许读 dist 目录内的文件，防 ../ 穿越
      if (file !== DIST_DIR && !file.startsWith(DIST_DIR + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        return new Response('Not Found', { status: 404 });
      }
      const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      return new Response(fs.readFileSync(file), { headers: { 'Content-Type': type } });
    } catch (e) {
      return new Response(String(e), { status: 500 });
    }
  });
}

// ---------- 窗口 ----------
function createWindow() {
  const win = new BrowserWindow({
    width: 1440, height: 920, title: '知乎阅读伴侣',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });

  // ---- 关键：拦截 <webview> 里的 target="_blank" 弹窗 ----
  // 知乎的回答/文章链接几乎都带 target="_blank"，默认会弹出独立窗口，
  // 导致悬浮球留在原窗口、上下文丢失。这里强制改为在同一 webview 内导航。
  win.webContents.on('did-attach-webview', (_e, wc) => {
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) wc.loadURL(url);
      return { action: 'deny' };
    });
  });

  if (isDev) {
    // vite 只监听 127.0.0.1（IPv4），写 localhost 在 Windows 上可能先解析到 ::1
    win.loadURL('http://127.0.0.1:5173');
    win.webContents.openDevTools();
  } else {
    // 不用 loadFile：file:// 下 ES module 会被 CORS 拦掉，导致安装包白屏
    win.loadURL('app://local/index.html');
  }
}

app.whenReady().then(() => {
  try { loadEnv(); } catch (e) { console.error('loadEnv failed', e); }
  // 优先级：环境变量 → 应用内保存的密钥 → 外部 .env 文件
  SECRET = process.env.ZHIHU_SECRET || readSavedSecret() || '';
  if (!SECRET) console.warn('[ZhihuCompanion] 未找到密钥，请在应用内「设置密钥」填写');
  ensureDirs();
  registerAppProtocol();
  const ses = session.fromPartition('persist:zhihu');
  ses.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  );
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ================= IPC =================

// 点赞轮询（4s）与导航写历史可能并发到达，同步 read-modify-write 会互相覆盖丢数据。
// 用一条 Promise 链把「读 → 改 → 写」串行化。
let ioChain = Promise.resolve();
function serializeWrite(fn) {
  const run = ioChain.then(fn, fn);
  ioChain = run.then(() => undefined, () => undefined);
  return run;
}

/** 密钥状态：只回传是否已配置与脱敏片段，绝不回传明文 */
ipcMain.handle('secret:status', async () => ({
  configured: !!SECRET,
  masked: SECRET ? SECRET.slice(0, 4) + '****' + SECRET.slice(-4) : '',
}));

/** 应用内保存密钥：写入 userData/secret.json 并立即生效，无需重启 */
ipcMain.handle('secret:set', async (_e, value) => {
  const v = String(value || '').trim();
  if (!v) return { ok: false, error: '密钥不能为空' };
  if (v.length < 16) return { ok: false, error: '密钥长度不足，请检查是否复制完整' };
  try {
    writeSavedSecret(v);
    SECRET = v;
    process.env.ZHIHU_SECRET = v;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: '保存失败：' + String(e) };
  }
});

/** 读注入脚本文本 */
ipcMain.handle('script:get', async (_e, name) => {
  const safe = String(name).replace(/[^a-z0-9_-]/gi, '');
  const p = path.join(__dirname, 'inject', `${safe}.js`);
  try { return fs.readFileSync(p, 'utf-8'); }
  catch { return `(function(){return JSON.stringify({error:'${safe}.js 不存在'})})()`; }
});

/** 额度受限提示（渲染层据此切换为「本地材料摘录」而不是一句英文报错） */
const QUOTA_MSG = '知乎开放平台「直答」当日调用额度已用尽（或触发频率限制）。额度按自然日重置，次日 0 点自动恢复；可在开放平台个人中心「用量统计」查看剩余次数。本次已切换为本地材料摘录，不消耗额度。';
const QUOTA_COOLDOWN_MS = 60 * 1000;
let quotaCooldownUntil = 0;

/** 把开放平台返回的英文/码值错误翻译成可操作的中文提示。
 *  30001 = 频率 / 并发 / 日额度受限（http-api.md），429 也可能只以 HTTP 状态返回。
 *  额度类错误单独标 code='QUOTA'，渲染层据此切换为「本地材料摘录」而非报错。 */
function normalizeChatError(status, d, raw) {
  const code = d?.error?.code ?? d?.Code ?? d?.code;
  const msg = String(d?.error?.message ?? d?.Message ?? d?.message ?? raw ?? '');
  const quotaHit = status === 429 || code === 30001 || code === '30001' ||
                   /quota|rate.?limit|额度|频率|限流|exceeded/i.test(msg);
  if (quotaHit) return { ok: false, code: 'QUOTA', error: QUOTA_MSG };
  const authHit = status === 401 || status === 403;
  return {
    ok: false,
    code: authHit ? 'AUTH' : 'ERROR',
    error: authHit
      ? '密钥无效或已过期，请在应用内「设置密钥」重新填写 Access Secret。'
      : (msg || '请求失败，请检查网络后重试'),
  };
}

/** 统一收口错误返回：命中额度限制后 60 秒内直接复用结果，
 *  避免用户连续提问时反复发起注定失败的网络请求（也避免 20s 超时等待）。 */
function failChat(status, d, raw) {
  const err = normalizeChatError(status, d, raw);
  if (err.code === 'QUOTA') quotaCooldownUntil = Date.now() + QUOTA_COOLDOWN_MS;
  return err;
}

/** 直答对话 */
ipcMain.handle('zhihu:chat', async (_e, { messages, model }) => {
  if (!SECRET) return { ok: false, error: 'NO_SECRET' };
  if (Date.now() < quotaCooldownUntil) return { ok: false, code: 'QUOTA', error: QUOTA_MSG };
  try {
    const r = await fetch(`${API}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SECRET}`,
        'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: model || 'zhida-fast-1p5', messages, stream: false }),
      signal: AbortSignal.timeout(20000),
    });
    let d = null;
    try { d = await r.json(); } catch { /* 非 JSON 响应，交给状态判断 */ }
    if (!r.ok) return failChat(r.status, d, r.statusText);
    if (d?.error) return failChat(r.status, d, '');
    if (d?.Code != null && Number(d.Code) !== 0) return failChat(r.status, d, '');
    const content = d?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      return { ok: false, code: 'ERROR', error: '接口返回格式异常，请稍后重试' };
    }
    return { ok: true, content };
  } catch (e) {
    return { ok: false, code: 'ERROR', error: e?.name === 'TimeoutError' ? '请求超时（20s），请检查网络后重试' : String(e) };
  }
});

/** 全网搜索：用于站外交叉验证（P4，可选） */
ipcMain.handle('zhihu:globalSearch', async (_e, { query, count }) => {
  if (!SECRET) return { ok: false, error: 'NO_SECRET' };
  try {
    const u = new URL(`${API}/api/v1/content/global_search`);
    u.searchParams.set('Query', query);
    u.searchParams.set('Count', String(count || 10));
    const r = await fetch(u, {
      headers: {
        'Authorization': `Bearer ${SECRET}`,
        'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(20000),
    });
    const d = await r.json();
    if (d.Code !== 0) return { ok: false, error: d.Message || '搜索失败' };
    return { ok: true, items: d.Data?.Items ?? [] };
  } catch (e) {
    return { ok: false, error: e?.name === 'TimeoutError' ? '请求超时（20s），请检查网络后重试' : String(e) };
  }
});

/** 缓存读写：同一篇内容不重复抓取、不重复调模型 */
ipcMain.handle('cache:get', async (_e, id) => readJson(cacheFile(id), null));
ipcMain.handle('cache:set', async (_e, { id, data }) => { writeJson(cacheFile(id), data); return true; });

/** 浏览历史 */
ipcMain.handle('history:add', async (_e, item) => serializeWrite(() => {
  if (!item || typeof item !== 'object') return false;
  // 防呆：早期版本会把搜索页 / 首页 / 热榜 / 登录页也写进历史，[h n] 点开
  // 就会跳到列表页而不是文章。非内容页一律拒收，渲染层已做过同样判定。
  if (!isContentUrl(String(item.url || ''))) return false;
  let list = readJson(HISTORY(), []);
  if (!Array.isArray(list)) list = [];
  // 按 url 去重：item.id 是缓存键（cacheId 会随当前选中的回答追加 _aN），
  // 同一篇文章切换回答就会得到不同 id，用它去重会让历史里堆满同一 URL 的
  // 重复条目，综合回答的 [h n] 编号被占满、点角标就会跳错文章。
  // url 才是「看过的文章」的稳定标识；无 url 时退回按 id 去重。
  const key = String(item.url || '');
  const i = key
    ? list.findIndex((x) => x && String(x.url || '') === key)
    : list.findIndex((x) => x && x.id === item.id);
  if (i >= 0) list.splice(i, 1);
  list.unshift({ ...item, ts: Date.now() });
  writeJson(HISTORY(), list.slice(0, 500));
  return true;
}));
ipcMain.handle('history:list', async () => {
  const list = readJson(HISTORY(), []);
  return Array.isArray(list) ? list : [];
});

/** 点赞偏好 */
ipcMain.handle('likes:add', async (_e, item) => serializeWrite(() => {
  if (!item || typeof item !== 'object') return false;
  let list = readJson(LIKES(), []);
  if (!Array.isArray(list)) list = [];
  list.unshift({ ...item, ts: Date.now() });
  writeJson(LIKES(), list.slice(0, 300));
  return true;
}));
ipcMain.handle('likes:list', async () => {
  const list = readJson(LIKES(), []);
  return Array.isArray(list) ? list : [];
});
