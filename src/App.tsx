import { useEffect, useRef, useState, useCallback } from 'react';
import './App.css';
import {
  askCombined, recommend, parseSegments,
  type PageData, type Segment, type Comment, type HistRef,
} from './lib/ai';

const HOME = 'https://www.zhihu.com/';
// @types/react 把 webview.allowpopups 声明成 boolean，但 React 运行时对 webview
// 这类非标准标签传布尔值会告警（"Received true for a non-boolean attribute"）。
// 该属性是「出现即启用」，传字符串即可生效，故用断言绕过不匹配的类型声明。
const ALLOWPOPUPS = 'true' as unknown as boolean;

/** 对话记录：只保留最近 MAX_TURNS 轮问答（跨页全局累计、仅会话内、不落盘）。
 *  以 user 提问为分界，从倒数第 4 个 user 处切起，其后的 ai / sys 提示
 *  同属一轮，不会留下「只有回答没有提问」的半轮。epoch 不参与裁剪。 */
const MAX_TURNS = 4;
function trimMsgs(list: Msg[]): Msg[] {
  let userSeen = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role === 'user') {
      userSeen += 1;
      if (userSeen === MAX_TURNS) return list.slice(i);
    }
  }
  return list;
}

interface Msg {
  id: number;                  // 稳定 key：裁剪会让数组下标重排，不能用 index 当 key
  epoch: number;               // 属于哪一页：换页后旧消息的评论角标据此置失效
  role: 'user' | 'ai' | 'sys';
  text: string;
  segments?: Segment[];        // 结构化回答（带三类引用）
  used?: Comment[];            // 本次送入模型的评论，供 [n] 回查
  histPool?: HistRef[];        // 本次送入的浏览历史，供 [h n] 打开原文
  candidates?: Comment[];      // 引用全部丢失时列出的候选来源，仍可点击跳回
  hits?: { n: number; title: string; url: string }[];  // 回忆结果：可点击跳回文章
  kind?: 'recommend';          // 「先看哪几条」的推荐清单，用统一卡片样式渲染
}

/** 推荐结果的文案清洗：去掉模型偶尔夹带的开场白、序号前缀、markdown 残留。 */
function cleanRecommendText(s: string): string {
  return s
    .replace(/^```(?:json)?\s*$|^```\s*$/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*+/g, '')                       // 残留的 ** 星号
    .replace(/^\s*(?:[-*•]|\d+\s*[.、)])\s+/, '')
    .replace(/^(?:推荐|建议|值得先看|以下是)[^：:\n]{0,12}[:：]\s*/, '')
    .replace(/^["'「『]+|["'」』]+$/g, '')
    .replace(/^\{|^"segments"\s*:|^```/, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function dedupeSegs(list: Segment[]): Segment[] {
  const seen = new Set<string>();
  return list.filter((s) => {
    const k = s.text.replace(/\s/g, '');
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 把「先看哪几条」的输出统一成「一句要点 + 一个编号」的整齐清单。
 *  结构化 JSON 复用 parseSegments（与问答同一套解析）；纯文本/markdown 列表
 *  则按行解析，跳过开场白、剥掉列表符号，保证每条都有可点击角标。 */
function normalizeRecommend(content: string, maxRef: number): Segment[] {
  const src = content || '';
  const lines: Segment[] = [];

  src.split(/\r?\n/).forEach((line) => {
    let t = line.trim();
    if (!t || /^```|^\{|^"segments"|^\}|^\]$|^\[\s*$/.test(t)) return;
    t = t
      .replace(/\*\*/g, '')
      .replace(/^\s*(?:[-*•]|\d+\s*[.、)])\s+/, '')
      .replace(/^\{?\s*"text"\s*:\s*"/, '')
      .replace(/^\s*["'「『]+|["'」』,}\]]+$/g, '')
      .trim();
    // 开场白 / 结语（不含编号）一律跳过，避免混进清单
    if (!/\[?\d+\]?/.test(t) && /^(?:好的|以下是|以上|推荐|建议|希望|总结|总之|希望)/.test(t)) return;
    const m = t.match(/^\[?(\d+)\]?\s*[:：.、\-]?\s*(.+)$/);
    if (!m) return;
    const n = Number(m[1]);
    const text = cleanRecommendText(m[2]);
    if (text) lines.push({ text, refs: n >= 1 && n <= maxRef ? [n] : [] });
  });

  let segs = dedupeSegs(lines).slice(0, 5);
  if (!segs.length) {
    // 结构化 JSON / 字段名变体 / 被截断的 JSON：复用问答的解析器
    const parsed = parseSegments(src, undefined);
    segs = dedupeSegs(parsed.segments
      .map((s) => ({
        text: cleanRecommendText(s.text),
        refs: Array.from(new Set(s.refs.filter((n) => n >= 1 && n <= maxRef))).slice(0, 2),
      }))
      .filter((s) => s.text)).slice(0, 5);
  }

  // 有带角标的条目时丢掉纯文本段，让清单里每条格式一致
  const withRef = segs.filter((s) => s.refs.length);
  return withRef.length ? withRef : segs;
}

interface AnswerBrief {
  idx: number;
  key?: string;             // 内容指纹，DOM 重建后用于回退定位
  author: string;
  vote: number;
  commentCount: number;
  summary: string;
}

/** 拖球命中的目标。rect 已换算成父窗口坐标，描边框可直接定位。
 *  mode:'answer' 是问题页多回答场景：只高亮并读取其中的某一个回答。 */
interface ProbeHit {
  url: string;                // 后台实际打开的 URL（回答模式下优先独立回答页）
  title: string;
  rect: { x: number; y: number; w: number; h: number };
  mode?: 'url' | 'answer';
  answerIdx?: number;         // 与 answers.js 枚举一致的下标，可能为 -1
  answerKey?: string;         // 内容指纹，后台页靠它重新定位（防 SPA 顺序漂移）
  answerCount?: number;
  permalink?: string;         // 该回答的独立页 /answer/<id>，可能为空
  pageUrl?: string;           // 当前问题页 URL（打开原文的兜底）
  questionTitle?: string;     // 诊断用
}

/** 后台读取时 expand.js 的总时长上限（14s）；用户主动「重新读取」仍用 45s。 */
const BG_EXPAND_MS = 14000;

/** 内容页白名单：只看 path、忽略 query（?q= / ?zpf= / utm_* 都不影响判定）。
 *  与 electron/inject/probe.js、electron/main.cjs、src/lib/ai.ts 的同名函数逐字一致。
 *  列表页的第一条结果卡片摘要会被 scrape.js 当成「正文」，既不能拿去提问，
 *  也不能写进浏览历史（否则 [h n] 点开会跳到搜索页 / 首页）。 */
function isContentUrl(u: string): boolean {
  let m: URL;
  try { m = new URL(String(u || '')); } catch { return false; }
  if (!/(^|\.)zhihu\.com$/i.test(m.hostname)) return false;
  const p = m.pathname.replace(/\/+$/, '');
  return /^\/question\/\d+(\/answer\/\d+)?$/.test(p) ||
         /^\/(p|answer)\/\d+$/.test(p);
}

export default function App() {
  const wvRef = useRef<any>(null);
  const ballRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  // 拖拽 effect 是空依赖，用 ref 持有最新的开面板 / 命中检测 / 后台读取，
  // 避免闭包锁死首渲染的 state（见下方 probeRef / readBgRef 赋值）
  const toggleRef = useRef<() => void>(() => {});
  const diagRef = useRef<() => void>(() => {});
  const navTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastNavRef = useRef<{ url: string; at: number }>({ url: '', at: 0 });
  // 当前锁定的回答序号：同一问题页的不同回答必须用不同缓存键，否则互相覆盖
  const targetRef = useRef<number | null>(null);
  const cacheId = (url: string) =>
    encodeURIComponent(url).slice(-80) +
    (targetRef.current != null ? `_a${targetRef.current}` : '');

  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<PageData | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [pageEpoch, setPageEpoch] = useState(0);   // 当前页代号：旧消息的评论角标据此置失效
  const [showJump, setShowJump] = useState(false); // 滚离底部时浮出「↓ 回到最新」
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('等待页面加载');
  const [answers, setAnswers] = useState<AnswerBrief[]>([]);
  const [picking, setPicking] = useState(false);     // 回答选择器是否展开
  const [poolSize, setPoolSize] = useState(0);       // 被动采集到的评论数
  const [dimmed, setDimmed] = useState(false);       // 空闲 1 秒后面板与输入条一起淡出，让位给阅读
  const [needSecret, setNeedSecret] = useState(false);  // 未配置密钥时弹出填写卡片
  const [secretInput, setSecretInput] = useState('');
  const [secretMsg, setSecretMsg] = useState('');

  // 启动时检查密钥是否已配置
  useEffect(() => {
    window.api.secretStatus?.()
      .then((s) => { if (s && !s.configured) setNeedSecret(true); })
      .catch(() => {});
  }, []);

  async function saveSecret() {
    const v = secretInput.trim();
    if (!v) { setSecretMsg('请先粘贴密钥'); return; }
    setSecretMsg('保存中…');
    const r = await window.api.secretSet(v);
    if (r.ok) {
      setSecretMsg('');
      setSecretInput('');
      setNeedSecret(false);
      setStatus('密钥已保存，可以开始提问了');
    } else {
      setSecretMsg(r.error || '保存失败');
    }
  }
  const idleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusRef = useRef(false);  // 输入框有焦点：只把阈值延长到 3 秒，绝不阻止淡出
  const hoverRef = useRef(0);      // 鼠标停在面板/输入条上的计数（两块交错 enter/leave）
  const idSeqRef = useRef(0);      // 消息稳定 id 自增
  const atBottomRef = useRef(true);// feed 是否原本贴底：只有贴底才跟随新消息滚动

  // ---- 后台静默读取：拖球命中文章卡片 → 隐藏 webview 后台读，主页面 URL 不动 ----
  const bgWvRef = useRef<any>(null);        // 隐藏 webview，与主 webview 共享 persist:zhihu
  const bgBusyRef = useRef(false);          // 严格单任务串行，防重入
  const bgModeRef = useRef(false);          // onNav 是空依赖闭包，用 ref 读最新值
  const hoverTargetRef = useRef<ProbeHit | null>(null);
  const probeRef = useRef<(x: number, y: number) => void>(() => {});
  const readBgRef = useRef<(h: ProbeHit) => void>(() => {});
  const lastProbeRef = useRef<ProbeHit | null>(null); // 最近一次命中，供诊断查看
  const missHintRef = useRef('');                     // 未命中提示（问题页空白区专用）

  const [bgMode, setBgMode] = useState(false);        // 后台读取模式
  const [bgStatus, setBgStatus] = useState<{
    url: string; title: string; answerUrl?: string;
  } | null>(null);
  const [hoverTarget, setHoverTarget] = useState<ProbeHit | null>(null); // 命中高亮

  /** 命中结果同时写 state（渲染描边框）与 ref（拖拽 effect 的空闭包能读到）。 */
  const setHit = useCallback((h: ProbeHit | null) => {
    hoverTargetRef.current = h;
    setHoverTarget(h);
    if (h) lastProbeRef.current = h;
  }, []);

  /** push 注入稳定 id 与所属页 epoch，并按 4 轮裁剪。
   *  epoch 取「调用 push 那次渲染」的值：send() 在 await 后仍用旧闭包，
   *  所以提问与它的回答一起被标记为提问时的页，换页后旧角标正确失效。 */
  const push = (m: Omit<Msg, 'id' | 'epoch'>) => {
    const full: Msg = { ...m, id: ++idSeqRef.current, epoch: pageEpoch };
    setMsgs((v) => trimMsgs([...v, full]));
  };

  // 「注意力感知」：面板与输入条共用同一个 dimmed 状态，淡出/恢复严格同步。
  //  - 鼠标停在任一块上 → 冻结：清掉计时器、保持清晰，不安排新计时
  //  - 鼠标离开两块     → 解冻：立刻重新安排 1 秒计时（关键：淡出链路永远封不死）
  //  - 输入框有焦点且不在悬停 → 阈值延长到 3 秒，避免打字停顿被打断
  // 关键：焦点绝不作为「永久不安排计时器」的条件。上一版把「鼠标在面板上 /
  // 输入框有焦点」直接 return，回车发送后焦点不释放、回答完 msgs 变化触发的
  // bumpActivity 被吃掉，之后没有任何事件再安排计时器 → 永远淡不出去。
  // 恢复完全由 JS 驱动，不写 CSS :hover 恢复（那会让两块各自为政、观感不同步）。
  const bumpActivity = useCallback(() => {
    if (idleRef.current) clearTimeout(idleRef.current);
    setDimmed((d) => (d ? false : d));   // 值未变时 React 跳过重渲染
    if (hoverRef.current > 0) return;    // 悬停冻结：不安排新计时器
    idleRef.current = setTimeout(
      () => setDimmed(true),
      focusRef.current ? 3000 : 1000
    );
  }, []);

  // 两块共用的进入/离开：用计数器，避免从面板移到输入条时 leave 先于 enter 误判
  const onDockEnter = useCallback(() => {
    hoverRef.current += 1;
    bumpActivity();
  }, [bumpActivity]);
  const onDockLeave = useCallback(() => {
    hoverRef.current = Math.max(0, hoverRef.current - 1);
    bumpActivity();   // 计数归零后这次会重新安排计时器 → 1 秒后照常淡出
  }, [bumpActivity]);

  useEffect(() => {
    if (open) bumpActivity();
    return () => { if (idleRef.current) clearTimeout(idleRef.current); };
  }, [open, msgs.length, bumpActivity]);

  // 面板开关时统一重置：关闭时清悬停/焦点标记与计时器（避免卸载时
  // mouseleave 不触发而残留）；feed 每次打开都重新挂载、滚动位置归零，
  // 故把「贴底」标记复位并立刻滚到最新，避免残留的 showJump 按钮。
  useEffect(() => {
    if (!open) {
      hoverRef.current = 0;
      focusRef.current = false;
      if (idleRef.current) clearTimeout(idleRef.current);
    }
    atBottomRef.current = true;
    setShowJump(false);
    if (open) feedRef.current?.scrollTo({ top: 1e9 });
  }, [open]);

  /** 记录 feed 是否贴底。往上滑回看时不再被强行拉到底部，浮出「↓ 回到最新」，
   *  由用户主动点才回到底。24px 容差避免亚像素误差导致误判。 */
  const onFeedScroll = useCallback(() => {
    const el = feedRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    atBottomRef.current = atBottom;
    setShowJump(!atBottom);   // 值未变时 React 自动跳过重渲染
  }, []);

  const jumpToLatest = useCallback(() => {
    atBottomRef.current = true;
    setShowJump(false);
    feedRef.current?.scrollTo({ top: 1e9, behavior: 'smooth' });
  }, []);

  // 新消息到达时，只有原本贴底才跟随滚动；回看中途不被打断
  useEffect(() => {
    if (atBottomRef.current) feedRef.current?.scrollTo({ top: 1e9, behavior: 'smooth' });
  }, [msgs, busy]);

  // ---------------- 抓取 ----------------
  /** 抓取参数化：主 webview 走 scrape() 包装；后台隐藏 webview 走
   *  scrapeFrom(bgWv, true, { cacheKey, addHistory: false, silentBusy: true })。
   *  正文/评论解析与 expand.js、scrape.js 完全复用，只是换了执行对象。 */
  const scrapeFrom = useCallback(async (
    wv: any,
    expand: boolean,
    opts?: { cacheKey?: string; addHistory?: boolean; silentBusy?: boolean }
  ) => {
    if (!wv) return null;
    const quiet = !!opts?.silentBusy;   // 后台读取由外层统一管 busy，避免提前收起转圈
    if (!quiet) setBusy(true);
    try {
      // 主 webview 抓取前先看当前 URL：列表页不解析、不写缓存、不写历史，
      // 也不跑 expand.js（避免在列表页误点「N 条评论」）。后台隐藏 webview
      // 传了 cacheKey，跳过此检查——目标 URL 由拖球命中保证是内容页。
      if (!opts?.cacheKey) {
        let cur = '';
        try { cur = String(await wv.getURL() || ''); } catch { /* ignore */ }
        if (!isContentUrl(cur)) {
          setPage(null);
          setStatus('当前是列表/非内容页，未记录；请点进文章或拖动小球后台读取');
          return null;
        }
      }
      // 先查缓存：同一篇内容不重复抓取，演示时断网也能用
      if (!expand) {
        let url = '';
        try { url = String(await wv.getURL() || ''); } catch { /* ignore */ }
        const cid = opts?.cacheKey ?? cacheId(url);
        const cached = await window.api.cacheGet(cid);
        if (cached && cached.commentCount > 0) {
          setPage(cached);
          const cs = cached.stats;
          setStatus(
            `缓存命中：${cached.commentCount} 条` +
            (cs ? `（作者 ${cs.withAuthor}、赞数 ${cs.withLike}、回复 ${cs.replies}）` : '')
          );
          return cached;
        }
      }
      if (expand) {
        setStatus('正在展开评论区…');
        // 「重新读取」从干净池子开始：若上次误点过回复入口，池子里会残留
        // 单条评论的回复，不清会混进本次结果（只清池子，保留 __zbTargetAnswer）。
        await wv.executeJavaScript(
          'window.__zbPool = Object.create(null); true', true
        ).catch(() => {});
        const ex = await window.api.getScript('expand');
        const exRaw = await wv.executeJavaScript(ex, true);
        try {
          const exObj = typeof exRaw === 'string' ? JSON.parse(exRaw) : exRaw;
          console.log('[EXPAND]', exObj);
          if (exObj.navigated) {
            setStatus(`页面意外跳转，已停止（收集 ${exObj.pooled} 条）。请返回原页重试。`);
          } else {
            setStatus(`已读取 ${exObj.pooled} 条评论`);
          }
        } catch { /* 忽略解析失败 */ }
      }
      setStatus('正在解析…');
      const sc = await window.api.getScript('scrape');
      const raw = await wv.executeJavaScript(sc, true);
      const data: PageData = typeof raw === 'string' ? JSON.parse(raw) : raw;

      console.log('[SCRAPE]', data);
      // 后台页可能重定向到登录页 / 错误页；列表页的「正文」其实是结果卡片摘要。
      // 两种情况都不能当正文、不能写缓存、更不能进浏览历史。
      if (!isContentUrl(data.url)) {
        setPage(null);
        setStatus('当前是列表/非内容页，未记录；请点进文章或拖动小球后台读取');
        return null;
      }
      setPage(data);

      if (data.error) { setStatus('解析出错：' + data.error); return null; }

      // 入库 + 缓存；后台读取用目标 URL 作缓存键且不计入浏览历史
      const id = opts?.cacheKey ?? cacheId(data.url);
      await window.api.cacheSet(id, data);
      if (opts?.addHistory !== false) {
        await window.api.historyAdd({
          id, url: data.url, title: data.title,
          summary: (data.content || '').slice(0, 150),
        });
      }

      if (data.pageType === 'search' || data.pageType === 'other') {
        setStatus('当前是搜索/列表页，请点进一篇具体回答或文章');
      } else if (data.hasLoginWall && data.commentCount === 0) {
        setStatus('需要登录才能看评论');
      } else if (data.commentCount === 0 && data.targetAnswer != null) {
        setStatus('这个回答还没读到评论：评论区可能未打开或选择器未命中，可按 Ctrl+Shift+D 诊断');
      } else {
        // 正文与评论一次解析同时拿到，状态里一并呈现
        const parts: string[] = [];
        if (data.contentLen > 0) parts.push(`正文 ${data.contentLen} 字`);
        parts.push(`评论 ${data.commentCount} 条`);
        if (data.declaredCommentCount > data.commentCount) {
          parts.push(`共 ${data.declaredCommentCount}`);
        }
        setStatus('已读取：' + parts.join(' · '));
        setPoolSize(data.commentCount);
      }
      return data;
    } catch (e) {
      setStatus('抓取失败：' + String(e));
      return null;
    } finally { if (!quiet) setBusy(false); }
  }, []);

  /** 当前主 webview 的抓取（原有行为不变）。 */
  const scrape = useCallback(
    (expand: boolean) => scrapeFrom(wvRef.current, expand),
    [scrapeFrom]
  );

  // 页面导航后自动轻量抓一次（不展开，快）
  // ---------------- 列出页面上的所有回答（问题页） ----------------
  const listAnswers = useCallback(async () => {
    const wv = wvRef.current;
    if (!wv) return;
    try {
      const s = await window.api.getScript('answers');
      const raw = await wv.executeJavaScript(s, true);
      const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (obj.pageType === 'question' && obj.answers?.length > 1) {
        setAnswers(obj.answers);
      } else {
        setAnswers([]);
      }
    } catch { setAnswers([]); }
  }, []);

  const onNav = useCallback(() => {
    const wv = wvRef.current;
    if (!wv) return;
    // did-finish-load 与 did-navigate-in-page 可能对同一次导航各触发一次，去重
    let url = '';
    try { url = String(wv.getURL?.() || ''); } catch { /* ignore */ }
    const now = Date.now();
    if (url && url === lastNavRef.current.url && now - lastNavRef.current.at < 800) return;
    lastNavRef.current = { url, at: now };

    // 后台读取模式下主 webview 还停在列表页：此时任何 SPA 导航都不要自动抓取，
    // 否则列表页的空结果会把后台读到的那篇文章冲掉。只有用户主动点进内容页
    // 才退出后台模式，恢复正常抓取与角标定位。
    const content = isContentUrl(url);
    if (bgModeRef.current) {
      if (content) {
        bgModeRef.current = false;
        setBgMode(false);
        setBgStatus(null);
      } else {
        return;
      }
    }

    // 对话不清空：旧消息保留可回看，只推进页代号让旧 [n] 角标转为失效态
    setPageEpoch((v) => v + 1);
    setPeek(null);
    setAnswers([]);
    setPicking(false);
    targetRef.current = null;
    // 清空上一页累积的评论池与回答锁定，防止串页
    wv.executeJavaScript(
      'window.__zbPool = Object.create(null); window.__zbTargetAnswer = -1; window.__zbTargetKey = ""; true', true
    ).catch(() => {});
    if (navTimerRef.current) clearTimeout(navTimerRef.current);
    if (content) {
      navTimerRef.current = setTimeout(() => {
        listAnswers();
        scrape(false);
      }, 1200);
    } else {
      // 列表页：清掉上一篇文章的正文/评论残留（否则 AI 会把它当「当前页正文」），
      // 不解析、不写缓存、不写历史。watch/passive/probe 注入照旧，拖球仍要命中列表卡片。
      setPage(null);
      setStatus('列表页不记录，请点进文章或拖动小球后台读取');
    }
    // 装点赞监听 + 被动评论采集器（不点击、不滚动、不遮挡）
    window.api.getScript('watch')
      .then((s) => wv.executeJavaScript(s, true))
      .catch(() => {});
    window.api.getScript('passive')
      .then((s) => wv.executeJavaScript(s, true))
      .catch(() => {});
    // 命中检测脚本随每次导航重新注入（整页导航会重置 window）
    window.api.getScript('probe')
      .then((s) => wv.executeJavaScript(s, true))
      .catch(() => {});
  }, [scrape, listAnswers]);

  // ---------------- 拖球命中检测 ----------------
  /** 把父窗口鼠标坐标换算成主 webview 的 guest 视口坐标，送进 probe.js 检测。
   *  返回的 rect 再加回 webview 偏移，存成窗口坐标，描边框可直接定位。 */
  const probeAt = useCallback(async (cx: number, cy: number) => {
    const wv = wvRef.current;
    if (!wv) return;
    let box: DOMRect;
    try { box = wv.getBoundingClientRect(); } catch { return; }
    const x = Math.round(cx - box.left), y = Math.round(cy - box.top);
    if (x < 0 || y < 0 || x > box.width || y > box.height) { missHintRef.current = ''; setHit(null); return; }
    try {
      let raw = await wv.executeJavaScript(
        `window.__zbProbe ? window.__zbProbe(${x},${y}) : '{"ok":false,"reason":"not-ready"}'`,
        true
      );
      let obj: any = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (obj?.reason === 'not-ready') {
        // 首次加载 / probe 尚未注入：补注入一次再试，避免第一下拖动永远不命中
        const s = await window.api.getScript('probe');
        await wv.executeJavaScript(s, true);
        raw = await wv.executeJavaScript(`window.__zbProbe(${x},${y})`, true);
        obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
      }
      if (!obj?.ok || !obj.url) {
        // 问题页标题/空白区：给专属提示，不再笼统说「拖到文章标题上」
        missHintRef.current = String(obj?.hint || '');
        setHit(null);
        return;
      }
      missHintRef.current = '';
      const r = obj.rect || { x: 0, y: 0, w: 0, h: 0 };
      setHit({
        url: String(obj.url),
        title: String(obj.title || '未命名文章'),
        rect: {
          x: box.left + (r.x || 0),
          y: box.top + (r.y || 0),
          w: r.w || 0,
          h: r.h || 0,
        },
        mode: (obj.mode === 'answer' ? 'answer' : 'url') as 'answer' | 'url',
        answerIdx: typeof obj.answerIdx === 'number' ? obj.answerIdx : undefined,
        answerKey: obj.answerKey ? String(obj.answerKey) : undefined,
        answerCount: typeof obj.answerCount === 'number' ? obj.answerCount : undefined,
        permalink: obj.permalink ? String(obj.permalink) : undefined,
        pageUrl: obj.pageUrl ? String(obj.pageUrl) : undefined,
        questionTitle: obj.questionTitle ? String(obj.questionTitle) : undefined,
      });
    } catch { missHintRef.current = ''; setHit(null); }
  }, [setHit]);

  /** 后台静默读取：主 webview 的 URL 完全不动，隐藏 webview 打开目标文章 →
   *  等 SPA 渲染 → 展开评论区（限时 14s）→ 抓正文+评论 → 写入 page 供提问。
   *  问题页多回答时按命中结果锁定「被拖到的那一个回答」。
   *  全程不自动打开面板，只在小球转圈 + 状态栏反馈；读完释放渲染进程。 */
  const readInBackground = useCallback(async (hit: ProbeHit) => {
    if (bgBusyRef.current) { setStatus('已有后台读取在进行中，请稍候'); return; }
    const wv = bgWvRef.current;
    if (!wv) { setStatus('后台读取器未就绪'); return; }
    bgBusyRef.current = true;
    setBusy(true);

    const isAnswer = hit.mode === 'answer';
    const ansIdx = typeof hit.answerIdx === 'number' ? hit.answerIdx : -1;
    const ansKey = hit.answerKey || '';
    // 独立回答页 /answer/<id> 里只有一个回答，抓整页即可，不必锁定下标
    const standalone = !!hit.permalink || /\/answer\/\d+/.test(hit.url);
    const pageUrl = hit.pageUrl || hit.url;
    const answerUrl = hit.permalink || (standalone ? hit.url : undefined);
    // 同一问题下不同回答各存一份缓存；idx 不可用时退到内容指纹短码
    const tag = !isAnswer ? ''
      : (ansIdx >= 0 ? '_a' + ansIdx
                     : '_k' + ansKey.replace(/[^\w\u4e00-\u9fa5]/g, '').slice(0, 8));
    const cid = encodeURIComponent(hit.url).slice(-80) + tag;
    const bgLabel = isAnswer ? hit.title : `《${hit.title.slice(0, 16)}》`;
    // JSON 字面量里 U+2028/2029 可能截断注入脚本，先转义
    const ansKeyJs = JSON.stringify(ansKey)
      .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

    setStatus(`后台读取中：${bgLabel}…`);
    try {
      // 1. 缓存命中就秒切，不联网
      const cached = await window.api.cacheGet(cid);
      if (cached && !cached.error && cached.commentCount > 0) {
        setPage(cached);
        bgModeRef.current = true; setBgMode(true);
        setBgStatus({ url: pageUrl, title: hit.title, answerUrl });
        setPeek(null);
        setStatus(`后台缓存命中：${cached.commentCount} 条评论 · 可直接提问`);
        setPoolSize(cached.commentCount);
        return;
      }

      // 2. 隐藏 webview 打开目标，等 did-finish-load（15s 超时）
      setStatus('正在后台打开文章…');
      await new Promise<void>((resolve, reject) => {
        let done = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        // 函数声明会提升，闭包里引用后面定义的 onDone/onFail 不会踩 TDZ
        function cleanup() {
          wv.removeEventListener('did-finish-load', onDone);
          wv.removeEventListener('did-fail-load', onFail);
          if (timer) clearTimeout(timer);
        }
        const onDone = () => { if (done) return; done = true; cleanup(); resolve(); };
        const onFail = () => { if (done) return; done = true; cleanup(); reject(new Error('页面加载失败')); };
        timer = setTimeout(() => {
          if (done) return; done = true; cleanup(); reject(new Error('加载超时（15s）'));
        }, 15000);
        wv.addEventListener('did-finish-load', onDone);
        wv.addEventListener('did-fail-load', onFail);
        try { wv.loadURL(hit.url); } catch { onFail(); }
      });

      // 3. 等 SPA 渲染完成
      await new Promise((r) => setTimeout(r, 1200));

      // 4. 列出回答，并锁定「被拖到的那一个」
      //    answers.js 会给后台页每个回答打 data-zb-idx / data-zb-key；
      //    优先按内容指纹找后台页里的真实下标（防懒加载 / SPA 重排），
      //    找不到再退回主页面传来的下标，最后兜底第 1 个回答。
      //    独立回答页只有一个回答，设 -1 抓整页。
      const ansRaw = await wv.executeJavaScript(await window.api.getScript('answers'), true);
      const ans: any = typeof ansRaw === 'string' ? JSON.parse(ansRaw) : ansRaw;
      const isQuestion = ans?.pageType === 'question' && ans.answers?.length > 0;
      const lockJs = isAnswer
        ? `(function(){
             var key = ${ansKeyJs}, want = ${ansIdx};
             var found = -1, all = document.querySelectorAll('[data-zb-idx]');
             for (var i = 0; i < all.length; i++) {
               if (key && all[i].getAttribute('data-zb-key') === key) {
                 found = parseInt(all[i].getAttribute('data-zb-idx'), 10); break;
               }
             }
             if (!(found >= 0) && want >= 0) found = want;
             if (!(found >= 0)) found = 0;
             window.__zbTargetAnswer = ${standalone ? -1 : 'found'};
             window.__zbTargetKey = ${standalone ? '""' : 'key'};
             window.__zbPool = Object.create(null);
             window.__zbExpandMaxMs = ${BG_EXPAND_MS};
             return JSON.stringify({ found: found, standalone: ${standalone} });
           })()`
        : `(function(){
             window.__zbTargetAnswer = ${isQuestion ? 0 : -1};
             window.__zbTargetKey = "";
             window.__zbPool = Object.create(null);
             window.__zbExpandMaxMs = ${BG_EXPAND_MS};
             return "ok";
           })()`;
      const lockRet = await wv.executeJavaScript(lockJs, true);
      console.log('[BG-LOCK]', lockRet);

      // 5. 展开 + 抓取（复用 scrapeFrom：自定义缓存键、不计入历史、不抢占 busy）
      const data = await scrapeFrom(wv, true, {
        cacheKey: cid, addHistory: false, silentBusy: true,
      });

      // 后台读取不推进 pageEpoch：主 webview 的 DOM 没变，旧消息的 [n] 角标
      // 仍能用面板内 peek 预览（数据在本条消息里），不该被置灰。
      bgModeRef.current = true; setBgMode(true);
      setBgStatus({ url: pageUrl, title: hit.title, answerUrl });
      setPeek(null);

      if (!data || data.error) {
        setStatus(`后台只拿到部分内容：${data?.error || '未读到页面'}（可点「打开原文」查看）`);
      } else {
        const parts: string[] = [];
        if (data.contentLen > 0) parts.push(`正文 ${data.contentLen} 字`);
        parts.push(`评论 ${data.commentCount} 条`);
        const tail = data.commentCount > 0 ? '' : '（评论区未读到，仅正文可用）';
        setStatus(`后台已读取${bgLabel}：${parts.join(' · ')}${tail}`);
        if (data.commentCount > 0) setPoolSize(data.commentCount);
      }
    } catch (e) {
      setStatus('后台读取失败：' + String(e) + '（可点「打开原文」查看）');
    } finally {
      bgBusyRef.current = false;
      setBusy(false);
      // 释放渲染进程；失败也要释放，避免残留一个加载中的隐藏页面
      try { wv.loadURL('about:blank'); } catch { /* ignore */ }
    }
  }, [scrapeFrom]);

  /** 「打开原文」：主 webview 跳到后台读的那篇，同时退出后台模式。
   *  用户主动点进内容页后 onNav 走正常流程，恢复自动抓取与角标定位。 */
  const openOriginal = useCallback(() => {
    const s = bgStatus;
    if (!s) return;
    bgModeRef.current = false;
    setBgMode(false);
    setBgStatus(null);
    setPeek(null);
    // 回答模式优先跳到该回答的独立页，跳不到才退回问题页
    wvRef.current?.loadURL(s.answerUrl || s.url);
  }, [bgStatus]);

  // 轮询被动采集进度：用户自己浏览评论区时，池子会持续增长
  useEffect(() => {
    const id = setInterval(async () => {
      const wv = wvRef.current;
      if (!wv || busy) return;
      try {
        const n = await wv.executeJavaScript(
          'window.__zbPoolSize ? window.__zbPoolSize() : 0', true
        );
        if (typeof n === 'number' && n > 0) setPoolSize(n);
      } catch { /* 页面切换中，忽略 */ }
    }, 1500);
    return () => clearInterval(id);
  }, [busy]);

  useEffect(() => {
    const wv = wvRef.current;
    if (!wv) return;

    // 主进程 setWindowOpenHandler 负责把新窗口改成同窗导航；
    // 这里保留 new-window 兜底，防止某些 Electron 版本下 handler 未触发时点击无反应。
    const onNewWindow = (e: any) => {
      e.preventDefault?.();
      if (e.url && /^https?:/.test(e.url)) wv.loadURL(e.url);
    };

    wv.addEventListener('did-finish-load', onNav);
    wv.addEventListener('did-navigate-in-page', onNav);
    wv.addEventListener('new-window', onNewWindow);
    return () => {
      wv.removeEventListener('did-finish-load', onNav);
      wv.removeEventListener('did-navigate-in-page', onNav);
      wv.removeEventListener('new-window', onNewWindow);
      if (navTimerRef.current) clearTimeout(navTimerRef.current);
    };
  }, [onNav]);

  // webview 没有 preload，点赞记录只能由渲染层定时取回再落盘
  useEffect(() => {
    const id = setInterval(async () => {
      const wv = wvRef.current;
      if (!wv) return;
      try {
        const raw = await wv.executeJavaScript(
          '(function(){var l=window.__zbLikes||[];window.__zbLikes=[];return JSON.stringify(l);})()', true
        );
        const arr: any[] = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!Array.isArray(arr) || !arr.length) return;
        for (const it of arr) await window.api.likesAdd(it);
      } catch { /* 页面正在导航时忽略 */ }
    }, 4000);
    return () => clearInterval(id);
  }, []);

  // ---------------- 悬浮球拖拽：命中文章卡片 → 后台静默读取 ----------------
  // 旧的「拖到顶部蓝条重读本页」手势已移除。现在拖动时持续做命中检测，
  // 松手时若命中文章卡片就交给 readInBackground，主页面 URL 始终不动。
  // 单击（<250ms 且未移动）仍是开/关面板，行为不变。
  useEffect(() => {
    const ball = ballRef.current;
    if (!ball) return;
    let dx = 0, dy = 0, ox = 0, oy = 0, drag = false, t0 = 0, lastProbe = 0;

    const down = (e: MouseEvent) => {
      dx = e.clientX; dy = e.clientY;
      const r = ball.getBoundingClientRect();
      ox = r.left; oy = r.top; drag = false; t0 = Date.now(); lastProbe = 0;
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
      e.preventDefault();
    };
    const move = (e: MouseEvent) => {
      const mx = e.clientX - dx, my = e.clientY - dy;
      if (Math.abs(mx) > 6 || Math.abs(my) > 6) drag = true;
      if (!drag) return;
      ball.style.left = Math.min(Math.max(0, ox + mx), innerWidth - ball.offsetWidth) + 'px';
      ball.style.top = Math.min(Math.max(0, oy + my), innerHeight - ball.offsetHeight) + 'px';
      ball.style.right = 'auto'; ball.style.bottom = 'auto';
      // ~90ms 节流：把坐标送进主 webview 的 guest DOM 做命中检测。
      // 小球是父窗口元素，guest 的 elementFromPoint 看不见它，正好命中球下卡片。
      const now = Date.now();
      if (now - lastProbe < 90) return;
      lastProbe = now;
      probeRef.current(e.clientX, e.clientY);
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      if (!drag && Date.now() - t0 < 250) { toggleRef.current(); return; }
      // 松手：命中 → 后台读取；未命中 → 只吸边归位并给明确提示
      const hit = hoverTargetRef.current;
      setHit(null);
      if (hit) readBgRef.current(hit);
      else setStatus(missHintRef.current || '请把小球拖到文章标题上再松开');
      const r = ball.getBoundingClientRect();
      const left = r.left + r.width / 2 < innerWidth / 2;
      ball.style.transition = 'left .18s';
      ball.style.left = (left ? 16 : innerWidth - r.width - 16) + 'px';
      setTimeout(() => { ball.style.transition = ''; }, 200);
    };
    ball.addEventListener('mousedown', down);
    return () => ball.removeEventListener('mousedown', down);
  }, [setHit]);

  /** 打开/收起面板。纯被动：不自动调用模型、不自动产生回答。 */
  function togglePanel() {
    setOpen((v) => !v);
  }
  toggleRef.current = togglePanel;
  // 拖拽 effect 是空依赖，用 ref 持有最新的命中检测与后台读取，避免闭包锁死首渲染
  probeRef.current = probeAt;
  readBgRef.current = readInBackground;

  /** 用户主动点「先看哪几条」时才生成推荐 */
  async function doRecommend() {
    if (!page || !page.commentCount || busy) return;
    setBusy(true);
    try {
      const likes = await window.api.likesList();
      const r = await recommend(page, likes.map((l: any) => l.text));
      if (!r.ok) {
        push({ role: 'sys', text: r.error || '暂时无法生成推荐' });
        return;
      }
      const pool = r.pool ?? [];
      // 归一成「一句要点 + 可点击角标」的整齐清单：结构化 JSON 复用问答的
      // parseSegments，纯文本/markdown 列表按行解析，开场白与越界编号一并处理。
      const segments = normalizeRecommend(r.content || '', pool.length);
      push({
        role: 'ai', text: '',
        segments: segments.length
          ? segments
          : [{ text: cleanRecommendText(r.content || '') || '暂无推荐', refs: [] }],
        used: pool,
        kind: 'recommend',
      });
    } catch (e) {
      push({ role: 'sys', text: '推荐失败：' + String(e) });
    } finally {
      setBusy(false);
    }
  }

  // ---------------- 点击引用：跳回原评论并高亮 ----------------
  const [peek, setPeek] = useState<{ n: number; c: Comment } | null>(null);

  async function jumpTo(n: number, used?: Comment[]) {
    const c = used?.[n - 1];
    if (!c) return;
    setPeek({ n, c });
    // 后台读取模式下主页面还停在列表页，回页面定位必然找不到那条评论。
    // 评论数据仍在本条消息的 used 里，只做面板内预览，不执行 executeJavaScript。
    if (bgModeRef.current) return;
    const wv = wvRef.current;
    if (!wv) return;
    try {
      // 用脱敏前的原文定位：anonymize 替换过的昵称会让页面匹配失败
      const rawText = c.raw || c.text;
      await wv.executeJavaScript(
        `window.__zbTarget = ${JSON.stringify(rawText.slice(0, 40))}; true`, true
      );
      const s = await window.api.getScript('highlight');
      const raw = await wv.executeJavaScript(s, true);
      const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!r.ok) setStatus('定位失败：' + r.error);
    } catch (e) {
      setStatus('定位失败：' + String(e));
    }
  }

  /** [h n] 历史引用：按编号精确找到本次送入的历史条目，打开其原文。
   *  不能用 pool[n-1] 按下标取——池子一旦被过滤 / 重排 / 去重，下标就会错位，
   *  点 h2 跳到另一篇文章。HistRef.n 与模型看到的 [h n] 同源，用 find 精确绑定。 */
  function openHist(n: number, pool?: HistRef[]) {
    const h = pool?.find((x) => x.n === n);
    if (!h?.url) { setStatus(`历史引用 [h ${n}] 已失效，重新提问即可刷新`); return; }
    wvRef.current?.loadURL(h.url);
  }

  // ---------------- 列出页面上的所有回答（已前移至 scrape 之后） ----------------

  /** 选定某个回答后，只抓它的评论区 */
  async function pickAnswer(idx: number) {
    const wv = wvRef.current;
    if (!wv) return;
    setPicking(false);
    const a = answers.find((x) => x.idx === idx);
    // 知乎是 SPA，回答列表可能已被重渲染、data-zb-idx 标记丢失；
    // 先重跑一次 answers.js 刷新标记，再锁定目标回答。
    try {
      const s = await window.api.getScript('answers');
      await wv.executeJavaScript(s, true);
    } catch { /* 刷新失败仍按 idx 尝试 */ }
    targetRef.current = idx;
    const key = a?.key ?? '';
    await wv.executeJavaScript(
      `window.__zbTargetAnswer = ${idx}; window.__zbTargetKey = ${JSON.stringify(key)}; ` +
      `window.__zbPool = Object.create(null); true`, true
    );
    setStatus(`已锁定：${a?.author ?? '回答 ' + (idx + 1)} 的评论区，正在读取…`);
    // 同一 URL 下切换回答也算换页：评论池整个换了，旧角标同样失效
    setPageEpoch((v) => v + 1);
    setPeek(null);
    await scrape(true);
  }

  // ---------------- 结构诊断 ----------------
  async function runDiag() {
    const wv = wvRef.current;
    if (!wv) return;
    setBusy(true);
    try {
      const s = await window.api.getScript('diag');
      const raw = await wv.executeJavaScript(s, true);
      const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
      // 顺带列出命中候选与最近一次命中，方便在搜索列表页排查「拖球没反应」
      let probeInfo: any = null;
      try {
        const pr = await wv.executeJavaScript(
          'window.__zbProbeScan ? window.__zbProbeScan(8) : "[]"', true
        );
        probeInfo = typeof pr === 'string' ? JSON.parse(pr) : pr;
      } catch { /* ignore */ }
      const payload = {
        diag: obj, probe: probeInfo, lastHit: lastProbeRef.current,
        answerCount: probeInfo?.answerCount ?? null,
        questionPage: probeInfo?.questionPage ?? false,
      };
      console.log('[DIAG]', payload);
      const txt = JSON.stringify(payload, null, 2);
      // 诊断结果含页面原始 HTML（可能有真实昵称），不自动写剪贴板，由用户自行复制
      push({ role: 'sys', text: '结构诊断结果（已输出到控制台，可手动选中上方文本复制）' });
      push({ role: 'ai', text: txt });
      setStatus('诊断完成，结果已显示在上方');
    } catch (e) {
      setStatus('诊断失败：' + String(e));
    } finally { setBusy(false); }
  }
  diagRef.current = runDiag;

  // ---------------- 提问：一次综合「评论 + 正文 + 浏览历史」 ----------------
  async function send() {
    const q = input.trim();
    if (!q || busy) return;
    setInput(''); push({ role: 'user', text: q }); setBusy(true);

    try {
      // 浏览历史由主进程持久化，每次提问现取最新（用户可能刚看过别的文章）
      const h = await window.api.historyList();
      const { res, segments, used, histPool, fallback, inferred, statusNote } =
        await askCombined(page, h, q, bgMode && bgStatus ? bgStatus.title : undefined);

      // 诊断：模型原始输出 + 三类引用数量，便于定位引用缺失
      const refsTotal = segments.reduce((n, s) => n + s.refs.length, 0);
      const histTotal = segments.reduce((n, s) => n + (s.histRefs?.length || 0), 0);
      const contentTotal = segments.filter((s) => s.fromContent).length;
      const marks = refsTotal + histTotal + contentTotal;
      console.log('[ASK-COMBINED] fallback=', fallback,
                  'segments=', segments.length,
                  'refs=', refsTotal, 'hist=', histTotal, 'content=', contentTotal,
                  'inferred=', inferred, '\nraw=', res.content);

      // 降级 / 材料缺失才提示到状态栏，正常时不覆盖抓取状态
      if (statusNote) setStatus(statusNote);

      if (!res.ok) {
        // 额度耗尽时 ai.ts 已给出本地材料摘录：先呈现可用内容，再给可操作提示，
        // 不要只剩一句「出错：quota exceeded」。
        if (segments.length) {
          push({ role: 'ai', text: '', segments, used, histPool });
        }
        if (res.error === 'NO_SECRET') {
          setNeedSecret(true);
          push({ role: 'sys', text: '还没有配置知乎开放平台密钥，请在上方填写后重试。' });
        } else if (res.code === 'QUOTA') {
          push({ role: 'sys', text: '⚠️ ' + (res.error || '直答额度已用尽，已切换为本地材料摘录。') });
        } else if (res.code === 'AUTH') {
          setNeedSecret(true);
          push({ role: 'sys', text: res.error || '密钥无效，请重新填写 Access Secret。' });
        } else {
          push({ role: 'ai', text: '出错：' + (res.error || '未知错误') });
        }
      } else if (segments.length) {
        push({ role: 'ai', text: '', segments, used, histPool });
        if (!marks) {
          // 三类标记一个都没有：列出本次送入的评论，仍可点击查看并跳回
          push({
            role: 'sys',
            text: used.length
              ? `模型这次没给出来源标记，自动匹配也未找到出处。下面是本次送入的 ${used.length} 条评论，点任意一条可查看并跳回原文。`
              : '本轮没有抓到评论，正文与浏览历史的结论会以文字标注呈现。',
            candidates: used,
          });
        } else if (fallback) {
          push({ role: 'sys', text: `（模型未按结构化格式返回，已保留 ${marks} 处来源标记）` });
        } else if (inferred) {
          push({ role: 'sys', text: `（其中 ${inferred} 段引用由内容相似度自动推断，可能不完全精确）` });
        }
      } else {
        // 模型返回了内容但一段都没解析出来：仍按单段渲染，保留来源池
        push({
          role: 'ai', text: '',
          segments: [{ text: res.content || '（空回复）', refs: [] }],
          used, histPool,
        });
      }
    } catch (e) {
      push({ role: 'sys', text: '出错：' + String(e) });
    } finally { setBusy(false); }
  }

  // 开发用：Ctrl+Shift+D 触发结构诊断（不再占用界面位置）。
  // 用 ref 持有最新的 runDiag，effect 只挂载一次，避免每次渲染重绑监听。
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        diagRef.current();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  return (
    <div className="app">
      <div className="navbar">
        <button onClick={() => wvRef.current?.canGoBack() && wvRef.current.goBack()}>←</button>
        <button onClick={() => wvRef.current?.canGoForward() && wvRef.current.goForward()}>→</button>
        <button onClick={() => wvRef.current?.reload()}>⟳</button>
        <button onClick={() => wvRef.current?.loadURL(HOME)}>首页</button>
        <span className="url">
          {bgMode && bgStatus ? `后台读取：${bgStatus.title}` : (page?.url || '列表页（未记录）')}
        </span>
      </div>

      {/* allowpopups 是「出现即启用」的布尔属性，不能写成 ="false"；
          值由 ALLOWPOPUPS 以字符串传入（原因见文件顶部）；
          启用后由主进程 setWindowOpenHandler 把新窗口改成同窗导航 */}
      <webview
        ref={wvRef}
        src={HOME}
        partition="persist:zhihu"
        className="webview"
        allowpopups={ALLOWPOPUPS}
      />

      {/* 后台读取用：与主 webview 共享 persist:zhihu 分区才有登录 cookie。
          样式绝不能用 display:none（clientHeight/innerText 会失效），见 .bg-webview。
          不加 allowpopups：后台页不点任何链接，弹窗由主进程统一拦截。 */}
      <webview
        ref={bgWvRef}
        src="about:blank"
        partition="persist:zhihu"
        className="bg-webview"
      />

      {/* 拖球命中文章卡片：描边框 + 「松开读取」标签，松手即后台静默读取 */}
      {hoverTarget && (
        <div
          className={'probe-hit' + (hoverTarget.rect.y < 34 ? ' label-inside' : '')}
          style={{
            left: hoverTarget.rect.x,
            top: hoverTarget.rect.y,
            width: hoverTarget.rect.w,
            height: hoverTarget.rect.h,
          }}
        >
          <span className="probe-label">松开读取：{hoverTarget.title}</span>
          {hoverTarget.mode === 'answer' && (
            <span className="probe-count">
              {hoverTarget.answerIdx != null && hoverTarget.answerIdx >= 0
                ? `回答 ${hoverTarget.answerIdx + 1}/${hoverTarget.answerCount ?? '?'}`
                : `共 ${hoverTarget.answerCount ?? '?'} 个回答`}
            </span>
          )}
        </div>
      )}

      {open && (
        <>
          <div
            className={'panel' + (dimmed ? ' dimmed' : '')}
            onMouseEnter={onDockEnter}
            onMouseLeave={onDockLeave}
            onMouseMove={bumpActivity}
            onFocus={bumpActivity}
            onClick={bumpActivity}
          >
          <div className="phead">
            <span className="ptitle">综合问答 <em>评论 · 正文 · 浏览历史</em></span>
            <button className="pclose" onClick={() => setOpen(false)}>×</button>
          </div>

          {/* 问题页：让用户点选要读哪个回答的评论区 */}
          {answers.length > 1 && (
            <div className="picker">
              <button className="picker-toggle" onClick={() => setPicking(!picking)}>
                {page?.targetAnswer != null
                  ? `正在读：${answers.find((a) => a.idx === page.targetAnswer)?.author ?? '某个回答'}`
                  : `本页有 ${answers.length} 个回答，点击选择要读哪个`}
                <span className={picking ? 'caret up' : 'caret'}>▾</span>
              </button>
              {picking && (
                <div className="picker-list">
                  {answers.map((a) => (
                    <button key={a.idx} className="picker-item"
                            onClick={() => pickAnswer(a.idx)}>
                      <div className="pi-head">
                        <b>{a.author}</b>
                        <span>{a.vote > 0 ? `${a.vote} 赞同` : ''}
                          {a.commentCount > 0 ? ` · ${a.commentCount} 评论` : ''}</span>
                      </div>
                      <div className="pi-sum">{a.summary}</div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {needSecret && (
            <div className="setup">
              <div className="setup-title">需要先配置密钥</div>
              <div className="setup-desc">
                粘贴你在知乎开放平台的 Access Secret，保存后立即生效，只存在本机。
              </div>
              <div className="setup-row">
                <input
                  type="password"
                  value={secretInput}
                  placeholder="粘贴 Access Secret"
                  onChange={(e) => setSecretInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && saveSecret()}
                />
                <button onClick={saveSecret}>保存</button>
              </div>
              {secretMsg && <div className="setup-msg">{secretMsg}</div>}
            </div>
          )}

          <div className="status">
            <span className="st-text">
              {status}
              {poolSize > (page?.commentCount ?? 0) && (
                <em className="st-grow">　+{poolSize - (page?.commentCount ?? 0)} 条新读到</em>
              )}
            </span>
            <span className="st-acts">
              {bgMode && bgStatus && (
                <button className="st-btn" onClick={openOriginal} title={bgStatus.url}>
                  打开原文
                </button>
              )}
              {!!page?.commentCount && (
                <button className="st-btn" onClick={doRecommend} disabled={busy}>
                  先看哪几条
                </button>
              )}
              <button className="st-btn" onClick={() => scrape(true)} disabled={busy}>
                {busy ? '读取中…' : '重新读取'}
              </button>
            </span>
          </div>

          <div className="feed-wrap">
          <div className="feed" ref={feedRef} onScroll={onFeedScroll}>
            {msgs.length === 0 && (
              <div className="hint">
                <div>试着问：大家主要在争论什么？作者的核心观点是什么？之前是不是看过类似的？</div>
                <div className="hint-sub">
                  每次提问会同时参考本页评论、正文和你的浏览历史，答案里的
                  <b>编号</b>跳原评论、<b>h 编号</b>打开看过的文章、<b>「来自正文」</b>标出正文结论。
                  想让它读到更多评论，你自己在左边点开评论区往下滑就行，它会静默收录，不会动你的页面。
                </div>
              </div>
            )}
            {msgs.map((m) => {
              // 后台模式下角标只做面板内 peek 预览（不依赖当前页 DOM），
              // 所以不因换页置灰；切回当前页模式后恢复原有失效逻辑。
              const stale = !bgMode && m.epoch !== pageEpoch;
              return m.segments?.length ? (
                <div key={m.id} className={'msg ai' + (m.kind === 'recommend' ? ' rec' : '')}>
                  {m.kind === 'recommend' && (
                    <div className="rec-title">
                      推荐先看这几条
                      <span>点编号可跳到原评论</span>
                    </div>
                  )}
                  {m.segments.map((s, k) => (
                    <div key={k} className={'seg' + (m.kind === 'recommend' ? ' rec-seg' : '')}>
                      {m.kind === 'recommend' && <span className="rec-idx">{k + 1}</span>}
                      <span className={m.kind === 'recommend' ? 'seg-text' : ''}>{s.text}</span>
                      {s.refs.map((n) => (
                        <button
                          key={'c' + n}
                          className={'ref' + (stale ? ' stale' : '')}
                          title={stale ? '该引用属于上一页，已失效' : (m.used?.[n - 1]?.text.slice(0, 80) || '')}
                          disabled={stale}
                          onClick={() => jumpTo(n, m.used)}
                        >{n}</button>
                      ))}
                      {(s.histRefs || []).map((n) => (
                        <button
                          key={'h' + n}
                          className="ref href"
                          title={m.histPool?.find((x) => x.n === n)?.title || `历史引用 [h ${n}] 已失效`}
                          onClick={() => openHist(n, m.histPool)}
                        >h{n}</button>
                      ))}
                      {s.fromContent && <span className="srctag">来自正文</span>}
                    </div>
                  ))}
                </div>
              ) : m.hits?.length ? (
                <div key={m.id} className="msg ai">
                  <div>{m.text}</div>
                  <div className="hits">
                    {m.hits.map((x) => (
                      <button key={x.n} className="hit"
                              onClick={() => wvRef.current?.loadURL(x.url)}>
                        [{x.n}] 打开：{x.title}
                      </button>
                    ))}
                  </div>
                </div>
              ) : m.candidates?.length ? (
                <div key={m.id} className="msg sys candidates">
                  <div>{m.text}</div>
                  <div className="cand-list">
                    {m.candidates.map((c, k) => (
                      <button key={k} className={'cand' + (stale ? ' stale' : '')}
                              title={stale ? '该来源属于上一页，已失效' : c.text.slice(0, 80)}
                              disabled={stale}
                              onClick={() => jumpTo(k + 1, m.candidates)}>
                        [{k + 1}] {c.text.slice(0, 30)}{c.text.length > 30 ? '…' : ''}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div key={m.id} className={'msg ' + m.role}>{m.text}</div>
              );
            })}
            {busy && <div className="msg ai">思考中…</div>}
          </div>
          {showJump && (
            <button className="jump-latest" onClick={jumpToLatest}>↓ 回到最新</button>
          )}
          </div>

          {peek && (
            <div className="peek">
              <div className="peek-head">
                <b>评论 [{peek.n}]</b>
                {bgMode && <span className="peek-tag">后台读取 · 仅面板内预览</span>}
                <button onClick={() => setPeek(null)}>×</button>
              </div>
              <div className="peek-meta">
                {peek.c.author}{peek.c.like > 0 ? ` · ${peek.c.like} 赞` : ''}
                {peek.c.isReply ? ' · 回复' : ''}
              </div>
              <div className="peek-body">{peek.c.text}</div>
            </div>
          )}
          </div>

          {/* 输入条：水平居中、上移到知乎操作栏上方，与面板分离；与面板共用 dimmed 状态与悬停冻结，严格同步 */}
          <div
            className={'inputbar' + (dimmed ? ' dimmed' : '')}
            onMouseEnter={onDockEnter}
            onMouseLeave={onDockLeave}
            onMouseMove={bumpActivity}
            onFocus={bumpActivity}
            onClick={bumpActivity}
          >
            <input
              value={input}
              placeholder="问点什么…（会综合评论、正文和浏览历史）"
              onChange={(e) => { setInput(e.target.value); bumpActivity(); }}
              onFocus={() => { focusRef.current = true; bumpActivity(); }}
              onBlur={() => { focusRef.current = false; bumpActivity(); }}
              onKeyDown={(e) => {
                bumpActivity();
                if (e.key === 'Enter') send();
              }}
            />
            <button onClick={send} disabled={busy}>发送</button>
          </div>
        </>
      )}

      <div
        ref={ballRef}
        className={
          'ball ' +
          (busy ? 'working' : page?.commentCount && !open ? 'ready' : 'idle')
        }
        title={
          busy ? '正在读评论区…'
            : page?.commentCount ? `已读 ${page.commentCount} 条评论，点击提问`
            : '点击打开 / 拖动移位'
        }
      >
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none"
             stroke="#3a3f47" strokeWidth="1.7"
             strokeLinecap="round" strokeLinejoin="round">
          <path d="M20.5 11.5a7.5 7.5 0 0 1-10.8 6.75L4.5 19.5l1.3-4.9A7.5 7.5 0 1 1 20.5 11.5Z" />
          <path d="M9 10.5h6M9 13.5h3.5" />
        </svg>
      </div>
    </div>
  );
}
