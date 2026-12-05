// electron/inject/expand.js
// 展开评论区并「边滚边抓」。
//
// v4 修订（真实环境：已读 13 / 标称 67，回复 0）：
// 知乎新版评论区通常渲染在一个独立滚动容器（抽屉/弹层）里，
// window.scrollBy 滚的是主文档，评论区根本没动，所以只抓到首屏。
// 本版自动探测「包含评论的可滚动祖先」，优先滚它；没有才滚 window。
(function () {
  return new Promise(function (resolve) {
    try {
      var MAX_ROUND = 120;
      // 后台静默读取要把总时长压到 12~15s（渲染层先设 window.__zbExpandMaxMs）；
      // 用户主动「重新读取」仍用 45s 兜底，保证能读完几百条评论。
      var MAX_MS = (typeof window.__zbExpandMaxMs === 'number' && window.__zbExpandMaxMs > 0)
        ? window.__zbExpandMaxMs : 45000;
      var STALL_LIMIT = 10;
      var startedAt = Date.now();
      var clicked = 0;
      var visiblePeak = 0;            // 单轮见到的最大评论节点数，用于确认读的是整个评论区

      // 用无原型对象当哈希表，评论文本恰好是 constructor/__proto__ 时不会误判
      if (!window.__zbPool || Object.getPrototypeOf(window.__zbPool) !== null) {
        window.__zbPool = Object.create(null);
      }

      /** 按钮是否位于「单条评论项」内部。
       *  知乎每条评论的「查看全部 N 条回复 / 展开 N 条回复」入口就在评论项里，
       *  点它会把评论区抽屉切换成那一条评论的回复列表（JS 抽屉，URL 不变，
       *  leftPage() 检测不到），抓取就变成只读一条评论的回复。
       *  这里不依赖随机 class 名，只用已验证的 CommentContent 选择器反推：
       *  祖先链上第一个含「恰好 1 条评论正文」的容器即单条评论项。 */
      function insideCommentItem(el) {
        var cur = el, lv = 0;
        while (cur && lv < 12) {
          if (cur.querySelectorAll) {
            var cnt = 0;
            try { cnt = cur.querySelectorAll('[class*="CommentContent"]').length; } catch (e) {}
            if (cnt === 1) return true;   // 单条评论项，内部按钮一律不点
            if (cnt > 1) return false;    // 已是整个评论列表，按钮属于全局
          }
          cur = cur.parentElement; lv++;
        }
        return false;
      }

      /** 一律不点的危险文本：单条评论的回复入口、收起、各类功能按钮 */
      function riskyText(t) {
        return /收起|回复|举报|删除|分享|收藏|关注|赞同|反对|写评论|发表|置顶/.test(t);
      }

      /** guardItem=true 时额外排除「单条评论项内部」的按钮（用于加载更多）。
       *  打开评论区的入口不传该参数，避免被误判而点不开评论区。 */
      function clickMatching(re, limit, scope, guardItem) {
        var n = 0;
        var root = scope || document;
        var btns = Array.prototype.slice.call(
          root.querySelectorAll('button, a, div[role="button"], span[role="button"]')
        );
        for (var i = 0; i < btns.length && n < (limit || 999); i++) {
          var el = btns[i];
          var t = (el.innerText || '')
            .replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
          // 含「回复」的按钮（含"查看全部 N 条回复"）一律跳过，
          // 不管它是 <button> 还是 <a>，也不管点它是否跳转。
          if (!t || riskyText(t)) continue;
          if (t.length >= 30 || !re.test(t) || el.offsetParent === null) continue;

          // 排除会导致页面跳转的入口：知乎部分"展开回复"实为 <a href="/comment/xxx">
          if (el.tagName === 'A' && el.getAttribute('href')) {
            var href = el.getAttribute('href') || '';
            if (href && href !== '#' && !/^javascript:/.test(href)) continue;
          }
          if (el.closest && el.closest('a[href]:not([href="#"])')) continue;

          if (guardItem && insideCommentItem(el)) continue;

          try { el.click(); n++; } catch (e) {}
        }
        return n;
      }

      /** 目标回答容器：优先 data-zb-idx，SPA 重渲染后按内容指纹回退 */
      function targetHost() {
        var idx = window.__zbTargetAnswer;
        if (typeof idx !== 'number' || idx < 0) return null;
        var h = document.querySelector('[data-zb-idx="' + idx + '"]');
        if (h) return h;
        var key = window.__zbTargetKey;
        if (key) {
          var all = document.querySelectorAll('[data-zb-key]');
          for (var i = 0; i < all.length; i++) {
            if (all[i].getAttribute('data-zb-key') === key) return all[i];
          }
        }
        return null;
      }

      /** 评论区根节点：从全文档的实际评论节点反推，绝不锁死在回答容器内 */
      function commentScope() {
        var T = '[class*="CommentContent"]';
        var nodes = document.querySelectorAll(T);
        if (!nodes.length) return document;

        var sels = ['[role="dialog"]', '[class*="Modal"]', '[class*="Drawer"]',
                    '[class*="CommentList"]', '[class*="Comments"]'];
        var best = null, bestCnt = 0;
        for (var i = 0; i < sels.length; i++) {
          var list;
          try { list = document.querySelectorAll(sels[i]); } catch (e) { continue; }
          for (var j = 0; j < list.length; j++) {
            var cnt = 0;
            try { cnt = list[j].querySelectorAll(T).length; } catch (e) {}
            if (cnt > bestCnt) { bestCnt = cnt; best = list[j]; }
          }
        }
        if (best) return best;

        var p = nodes[0].parentElement, lv = 0, up = null;
        while (p && lv < 15) {
          try { if (p.querySelectorAll(T).length > 1) { up = p; break; } } catch (e) {}
          p = p.parentElement; lv++;
        }
        return up || document;
      }

      function txt(el) {
        return el ? (el.innerText || el.textContent || '')
          .replace(/[\u200B-\u200D\uFEFF]/g, '')
          .replace(/\s+/g, ' ').trim() : '';
      }
      function num(s) {
        var c = String(s).replace(/[\u200B-\u200D\uFEFF]/g, '');
        var m = c.match(/(\d+(?:\.\d+)?)\s*(万|k|K)?/);
        if (!m) return 0;
        var v = parseFloat(m[1]);
        if (m[2] === '万') v *= 10000;
        if (m[2] === 'k' || m[2] === 'K') v *= 1000;
        return Math.round(v);
      }

      /** 找到真正承载评论滚动的容器；返回 null 表示滚 window */
      function findScroller() {
        var sample = document.querySelector('[class*="CommentContent"]');
        if (!sample) return null;
        var p = sample.parentElement, lv = 0, best = null;
        while (p && lv < 15) {
          try {
            var cs = getComputedStyle(p);
            var canScroll = (p.scrollHeight - p.clientHeight > 50) &&
                            /auto|scroll|overlay/.test(cs.overflowY);
            if (canScroll) { best = p; break; }
          } catch (e) {}
          p = p.parentElement; lv++;
        }
        return best;
      }

      function climb(node) {
        var sels = ['[class*="CommentItem"]', '.CommentItemV2', '[role="listitem"]'];
        for (var i = 0; i < sels.length; i++) {
          try { var c = node.closest(sels[i]); if (c) return c; } catch (e) {}
        }
        var p = node.parentElement, lv = 0, fb = null;
        while (p && lv < 8) {
          try {
            var bodyCount = p.querySelectorAll('[class*="CommentContent"]').length;
            if (bodyCount > 1) break;
            var hasAuthor = !!p.querySelector('a[href*="/people/"]');
            var btnCount = p.querySelectorAll('button, [role="button"]').length;
            if (hasAuthor && bodyCount === 1) {
              if (!fb) fb = p;
              if (btnCount > 0) return p;
            }
          } catch (e) {}
          p = p.parentElement; lv++;
        }
        return fb || node;
      }

      // 实测：赞数按钮 innerText 形如 "\u200B\n58"，含零宽字符，
      // 必须先剥离才能用数字正则匹配。
      function clean(s) {
        return String(s || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
      }

      function grabLike(item, node) {
        function scan(scope) {
          if (!scope || !scope.querySelectorAll) return 0;
          var btns = Array.prototype.slice.call(
            scope.querySelectorAll('button, [role="button"]')
          );
          if (scope.tagName === 'BUTTON') btns.unshift(scope);
          // 主路径：纯数字按钮
          for (var a = 0; a < btns.length; a++) {
            var bt = clean(btns[a].innerText);
            if (!bt || bt.length > 10) continue;
            if (/回复|举报|删除|更多|收起|展开|分享|收藏|喜欢|赞同|评论|关注/.test(bt)) continue;
            if (/^\d[\d,.]*\s*(万|k|K)?$/.test(bt)) return num(bt);
          }
          // 次路径：aria-label
          for (var b = 0; b < btns.length; b++) {
            var al = clean(btns[b].getAttribute && btns[b].getAttribute('aria-label'));
            if (al && /赞/.test(al) && /\d/.test(al)) return num(al);
          }
          return 0;
        }
        var v = scan(item);
        if (v) return v;
        if (node && node.parentElement) {
          var kids = Array.prototype.slice.call(node.parentElement.children);
          var mi = kids.indexOf(node);
          for (var q = mi + 1; q >= 0 && q < kids.length && q <= mi + 4; q++) {
            if (kids[q].querySelectorAll &&
                kids[q].querySelectorAll('[class*="CommentContent"]').length) break;
            var g = scan(kids[q]);
            if (g) return g;
          }
        }
        return 0;
      }

      function harvest() {
        // 评论区常挂在 body 下的抽屉里，不在回答容器内；
        // 范围由「评论实际在哪」决定，不能锁死在回答容器。
        var scope = commentScope();
        var nodes = scope.querySelectorAll('[class*="CommentContent"]');
        if (nodes.length > visiblePeak) visiblePeak = nodes.length;
        var added = 0;
        Array.prototype.slice.call(nodes).forEach(function (n) {
          if (!document.contains(n)) return;
          var t = txt(n);
          if (!t || t.length < 2 || window.__zbPool[t]) return;

          var item = climb(n);
          var au = '';
          var a = item.querySelector && item.querySelector('a[href*="/people/"]');
          if (a) { var at = txt(a); if (at && at.length < 40 && at !== t) au = at; }
          if (!au && n.parentElement) {
            var kids = Array.prototype.slice.call(n.parentElement.children);
            var mi = kids.indexOf(n);
            for (var k = mi - 1; k >= 0 && k >= mi - 4; k--) {
              var c2 = kids[k];
              var got = (c2.tagName === 'A' && /\/people\//.test(c2.getAttribute('href') || ''))
                ? txt(c2)
                : (c2.querySelector && c2.querySelector('a[href*="/people/"]')
                    ? txt(c2.querySelector('a[href*="/people/"]')) : '');
              if (got && got.length < 40 && got !== t) { au = got; break; }
            }
          }

          var tm = '';
          var te = item.querySelector && item.querySelector('time');
          if (te) tm = te.getAttribute('datetime') || txt(te);

          window.__zbPool[t] = {
            text: t.slice(0, 800),
            author: au,
            like: grabLike(item, n),
            time: tm,
            isReply: !!n.closest('[class*="ChildComment"], [class*="reply"], [class*="Reply"]'),
            url: location.href,     // scrape 合并时据此丢弃其它文章的残留
            answer: (typeof window.__zbTargetAnswer === 'number') ? window.__zbTargetAnswer : -1
          };
          added++;
        });
        return added;
      }

      // 1) 打开评论区 / 展开全部
      // 多回答页面必须只点「目标回答」的评论入口，否则会打开别的回答的抽屉，
      // 或同时弹出多个抽屉导致评论串页。
      var hostAtStart = targetHost();
      var openRe = /^\s*\d[\d,.万]*\s*条评论\s*$|^查看全部\s*\d*\s*条?评论$/;
      if (hostAtStart) {
        clicked += clickMatching(openRe, 1, hostAtStart);
      } else {
        clicked += clickMatching(/^\s*\d[\d,.万]*\s*条评论\s*$/, 2);
        clicked += clickMatching(/^查看全部\s*\d*\s*条?评论$/, 2);
      }

      var round = 0, stall = 0, scroller = null, usedScroller = 'window';

      function doScroll() {
        // 每轮重新探测：抽屉可能在展开过程中才出现，或被替换
        var s = findScroller();
        if (s) scroller = s;
        if (scroller && document.contains(scroller)) {
          usedScroller = (scroller.className || scroller.tagName || '').toString().slice(0, 40);
          var before = scroller.scrollTop;
          scroller.scrollTop = before + Math.max(800, scroller.clientHeight * 0.9);
          // 容器已到底：再滚主文档，触发外层懒加载
          if (scroller.scrollTop <= before + 1 ||
              scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 5) {
            window.scrollBy(0, 800);
          }
        } else {
          usedScroller = 'window';
          window.scrollBy(0, Math.max(800, window.innerHeight * 0.9));
        }
      }

      var startUrl = location.href;      // 记录初始 URL，用于检测误跳转
      // 只把 pathname 变化视为真跳转；点评论抽屉可能改 query/hash，不该误判为离开
      function leftPage() {
        try { return new URL(location.href).pathname !== new URL(startUrl).pathname; }
        catch (e) { return location.href !== startUrl; }
      }

      function bail(reason) {
        harvest();
        resolve(JSON.stringify({
          ok: false, navigated: true, rounds: round, clicked: clicked,
          pooled: Object.keys(window.__zbPool).length,
          peakVisible: visiblePeak,
          stopReason: reason, from: startUrl, to: location.href
        }));
      }

      function step() {
        // 【关键】URL 变了说明误点到了跳转链接，立即停止并报告
        if (leftPage()) { bail('urlChanged'); return; }

        round++;
        // 只点「加载下一批评论」这类全局按钮，绝不点单条评论的回复入口。
        // 旧版正则含「查看全部/展开 N 条回复」且 limit=10，连点后评论区抽屉
        // 会被切到某一条评论的回复视图，结果只读到那一条的回复。
        // guardItem=true 再兜一层：评论项内部的按钮一律不点。
        var moreRe = /^(?:加载更多|查看更多|展开更多|更多评论|下一页)/;
        clicked += clickMatching(moreRe, 2, null, true);

        // 点击也可能触发导航，再查一次
        if (leftPage()) { bail('urlChangedAfterClick'); return; }

        var added = harvest();
        doScroll();

        if (added > 0) stall = 0; else stall++;

        var timedOut = Date.now() - startedAt > MAX_MS;
        if (timedOut || round >= MAX_ROUND || stall >= STALL_LIMIT) {
          harvest();
          resolve(JSON.stringify({
            ok: true, rounds: round, clicked: clicked,
            pooled: Object.keys(window.__zbPool).length,
            peakVisible: visiblePeak,
            scroller: usedScroller,
            stopReason: timedOut ? 'timeout' : (round >= MAX_ROUND ? 'maxRound' : 'noGrowth')
          }));
        } else {
          setTimeout(step, 800);
        }
      }
      setTimeout(step, 800);
    } catch (e) {
      resolve(JSON.stringify({ ok: false, error: String(e) }));
    }
  });
})();
