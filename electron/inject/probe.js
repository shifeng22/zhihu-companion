// electron/inject/probe.js
// 命中检测：给定 guest 视口坐标，找出鼠标下的「可读取内容」。
//
// 为什么跑在 guest DOM 里：父窗口和悬浮球都是外层 DOM，拿不到 <webview>
// 内部的节点；而且悬浮球浮在页面上方，若用父窗口的 elementFromPoint 只会
// 命中球自己。guest 里的 elementFromPoint 看不见小球，正好返回球下面的卡片。
//
// 两种命中模式：
//   mode:'url'    —— 搜索结果 / 首页推荐 / 专栏：找一条指向内容页的链接
//   mode:'answer' —— 问题页（多回答）：找出鼠标落在哪个回答容器里，
//                    返回该回答的序号与内容指纹，后台据此只读这一个回答
//
// 由渲染层注入一次，之后调用 window.__zbProbe(x, y)，返回 JSON 字符串。
// 全程只读 href，不点击、不改 location —— 主页面 URL 永远不会跳。
(function () {
  'use strict';

  function txt(el) {
    return el ? String(el.innerText || el.textContent || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ').trim() : '';
  }

  /** URL 规范化：相对路径补全、link.zhihu.com 跳转解码、去追踪参数与 hash。 */
  function normalize(href, base) {
    var s = String(href || '').trim();
    if (!s || /^(javascript:|#|mailto:)/i.test(s)) return '';
    // 知乎外链统一走 link.zhihu.com/?target=<encoded>
    if (/link\.zhihu\.com/i.test(s)) {
      var m = s.match(/[?&]target=([^&]+)/);
      if (!m) return '';
      try { s = decodeURIComponent(m[1]); } catch (e) { return ''; }
    }
    var u;
    try { u = new URL(s, base); } catch (e) { return ''; }
    if (!/(^|\.)zhihu\.com$/i.test(u.hostname)) return '';
    u.hash = '';
    // 去 utm_* 与其它追踪参数：避免同一篇文章因查询串不同被当成两篇
    var del = [];
    u.searchParams.forEach(function (_v, k) {
      if (/^utm_/i.test(k) || /^(source|from|share_code)$/i.test(k)) del.push(k);
    });
    del.forEach(function (k) { u.searchParams.delete(k); });
    return u.toString();
  }

  /** 白名单：只认「能读到正文 + 评论区」的内容页。 */
  function isContentUrl(u) {
    if (!u) return false;
    var m;
    try { m = new URL(u); } catch (e) { return false; }
    if (!/(^|\.)zhihu\.com$/i.test(m.hostname)) return false;
    var p = m.pathname.replace(/\/+$/, '');
    return /^\/question\/\d+(\/answer\/\d+)?$/.test(p) ||
           /^\/(p|answer)\/\d+$/.test(p);
  }

  /** 从容器里挑「主链接」：标题通常文本最长，且常包在 h2/h3/标题节点里。 */
  function mainLink(root) {
    var links = Array.prototype.slice.call(root.querySelectorAll('a[href]'));
    var best = null, bestScore = -1;
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      var u = normalize(a.getAttribute('href'), location.href);
      if (!isContentUrl(u)) continue;
      var t = txt(a);
      // 标题节点（h2/h3/标题 class）是最强信号；有它就不按「文本过短」降权，
      // 否则短标题既 +40 又 -30，反而输给卡片里一段更长的普通链接。
      var hasTitleTag = !!a.querySelector('h1,h2,h3,[class*="Title"],[class*="title"]');
      var score = t.length + (hasTitleTag ? 40 : 0);
      if (!hasTitleTag && t.length <= 3) score -= 30;
      if (score > bestScore) { bestScore = score; best = { url: u, title: t }; }
    }
    return best;
  }

  /** 从命中节点向上爬最多 6 层，找能包住整张卡片的容器。 */
  function findCard(el) {
    var CARD = '.SearchResult-Card, [class*="ContentItem"], .List-item, ' +
               '[class*="AnswerItem"], [class*="Card"], [data-zb-idx]';
    var cur = el, lv = 0;
    while (cur && lv < 6) {
      if (cur.matches && cur.matches(CARD)) return cur;
      cur = cur.parentElement; lv++;
    }
    return null;
  }

  /** 只取元素在视口内的可见部分；卡片顶部滚出视口时不会把框撑到整屏。 */
  function rectOf(el) {
    var r = el.getBoundingClientRect();
    var x = Math.max(0, r.left), y = Math.max(0, r.top);
    var x2 = Math.min(r.right, window.innerWidth), y2 = Math.min(r.bottom, window.innerHeight);
    return {
      x: Math.round(x), y: Math.round(y),
      w: Math.round(Math.max(0, x2 - x)), h: Math.round(Math.max(0, y2 - y))
    };
  }

  // ---------------- 问题页多回答 ----------------
  // 与 answers.js 使用同一套选择器：idx / key 才会在主 webview 与后台
  // webview 之间对得上。answers.js: .List-item, [class*="AnswerItem"]
  var ANSWER_SEL = '.List-item, [class*="AnswerItem"]';
  var FALLBACK_SEL = '[data-zb-idx], [itemprop*="answer"], ' +
                     '[class*="AnswerCard"], [class*="ContentItem"]';

  function isQuestionPage() {
    var p = String(location.pathname || '').replace(/\/+$/, '');
    return /^\/question\/\d+$/.test(p);
  }

  function hasRichContent(el) {
    return !!(el && el.querySelector && el.querySelector('.RichContent-inner, .RichText'));
  }

  function rawAnswerHosts() {
    return Array.prototype.slice.call(document.querySelectorAll(ANSWER_SEL));
  }

  /** 向上最多 14 层找回答容器（富文本嵌套远深于普通卡片的 6 层）。
   *  匹配到的容器必须含 .RichContent-inner / .RichText，避免把侧栏小卡片
   *  或整个 main 当成回答。 */
  function findAnswerHost(el) {
    var sels = [ANSWER_SEL, FALLBACK_SEL];
    for (var s = 0; s < sels.length; s++) {
      var cur = el, lv = 0;
      while (cur && lv < 14 &&
             cur !== document.body && cur !== document.documentElement) {
        if (cur.matches && cur.matches(sels[s]) && hasRichContent(cur)) return cur;
        cur = cur.parentElement; lv++;
      }
    }
    return null;
  }

  /** 与 answers.js 完全同款的内容指纹：后台页靠它重新定位被拖的那个回答。
   *  answers.js: key = (author + '|' + summary.slice(0,24)).replace(/\s+/g,'')
   *  其中 summary = txt(.RichContent-inner/.RichText).slice(0,60)。 */
  function answerKeyOf(host) {
    var a = host.querySelector('.AuthorInfo-name, [class*="AuthorInfo"] a');
    var author = txt(a);
    var c = host.querySelector('.RichContent-inner, .RichText');
    var summary = txt(c).slice(0, 60);
    return (author + '|' + summary.slice(0, 24)).replace(/\s+/g, '');
  }

  function authorOf(host) {
    return txt(host.querySelector('.AuthorInfo-name, [class*="AuthorInfo"] a')).slice(0, 14);
  }

  /** 回答自身的独立页 /answer/<id>：后台打开它只需读一个回答，最稳。
   *  优先取「发布于/编辑于/阅读全文/时间」这类链接，再退任意 /answer/ 链接。 */
  function answerPermalink(host) {
    var as = Array.prototype.slice.call(host.querySelectorAll('a[href]'));
    function scan(prefer) {
      for (var i = 0; i < as.length; i++) {
        var t = txt(as[i]);
        if (prefer && !/发布于|编辑于|阅读全文|\d{4}-\d{1,2}|回答/.test(t)) continue;
        var u = normalize(as[i].getAttribute('href'), location.href);
        if (!u) continue;
        var m = u.match(/\/answer\/(\d+)/) || u.match(/[?&]answer_id=(\d+)/);
        if (m) return 'https://www.zhihu.com/answer/' + m[1];
      }
      return '';
    }
    return scan(true) || scan(false);
  }

  function questionTitle() {
    var h = document.querySelector(
      'h1, [class*="QuestionHeader"] [class*="title"], [class*="QuestionHeader-title"]'
    );
    return txt(h).slice(0, 24) || '这个问题';
  }

  window.__zbProbe = function (x, y) {
    try {
      var el = document.elementFromPoint(x, y);
      if (!el) return JSON.stringify({ ok: false, reason: 'no-element' });

      // 1) 问题页（多回答）：只要落在某个回答容器内就高亮那一个回答。
      //    标题区 / 回答间空白不属于任何回答 → 明确不高亮，并给拖放提示，
      //    避免像旧逻辑那样挑到问题标题链接、把整个问题页读成第 1 个回答。
      if (isQuestionPage()) {
        var host = findAnswerHost(el);
        var raw = rawAnswerHosts();
        if (!host) {
          return JSON.stringify({
            ok: false, reason: 'question-blank',
            hint: '请把小球拖到某个回答上再松开',
            answerCount: raw.length, pageType: 'question'
          });
        }
        var idx = raw.indexOf(host);
        var key = answerKeyOf(host);
        var perm = answerPermalink(host);
        var pageUrl = normalize(location.href, location.href) || location.href;
        var author = authorOf(host);
        return JSON.stringify({
          ok: true, mode: 'answer',
          url: perm || pageUrl,
          pageUrl: pageUrl,
          permalink: perm,
          answerIdx: idx,
          answerKey: key,
          answerCount: raw.length,
          title: author ? (author + ' 的回答') : ('回答 ' + (idx >= 0 ? idx + 1 : '?')),
          questionTitle: questionTitle(),
          rect: rectOf(host)
        });
      }

      // 2) 其它页面（搜索结果 / 首页推荐 / 专栏 / 独立回答页）：原有 URL 路径
      var a = el.closest ? el.closest('a[href]') : null;
      if (a) {
        var u = normalize(a.getAttribute('href'), location.href);
        if (isContentUrl(u)) {
          var card = findCard(a) || a;
          return JSON.stringify({
            ok: true, mode: 'url', url: u,
            title: txt(a) || txt(card).slice(0, 60) || '未命名文章',
            rect: rectOf(card)
          });
        }
      }
      var c2 = findCard(el);
      if (c2) {
        var hit = mainLink(c2);
        if (hit) {
          return JSON.stringify({
            ok: true, mode: 'url', url: hit.url,
            title: hit.title || txt(c2).slice(0, 60) || '未命名文章',
            rect: rectOf(c2)
          });
        }
      }
      return JSON.stringify({ ok: false, reason: 'no-card' });
    } catch (e) {
      return JSON.stringify({ ok: false, reason: 'error', error: String(e) });
    }
  };

  /** 诊断用（Ctrl+Shift+D）：列出页面上前 limit 个可读取的内容链接。 */
  window.__zbProbeScan = function (limit) {
    try {
      var n = Math.max(1, Math.min(30, Number(limit) || 8));
      var out = [], seen = Object.create(null);
      var links = Array.prototype.slice.call(document.querySelectorAll('a[href]'));
      for (var i = 0; i < links.length && out.length < n; i++) {
        var u = normalize(links[i].getAttribute('href'), location.href);
        if (!isContentUrl(u) || seen[u]) continue;
        seen[u] = 1;
        out.push({ url: u, title: txt(links[i]).slice(0, 60) });
      }
      var q = isQuestionPage();
      return JSON.stringify({
        ok: true, count: out.length, items: out,
        questionPage: q, answerCount: q ? rawAnswerHosts().length : 0
      });
    } catch (e) {
      return JSON.stringify({ ok: false, error: String(e) });
    }
  };

  return 'ready';
})();
