// electron/inject/passive.js
// 被动采集器：不点击、不滚动、不遮挡。
//
// 工作方式：
//   1. 监听点击：用户自己点开评论区（抽屉/内联展开）时才开始工作
//   2. 抽屉打开后用 MutationObserver 持续收割新出现的评论
//   3. 用户往下滑，新评论进 DOM 就被收走，累积到 window.__zbPool
//   4. 全程不滚动页面、不点按钮，用户看到的就是他自己的操作
//
// 这样「全量抓取」和「不遮挡」可以同时成立——代价只是需要用户
// 自然地去浏览评论区，而不是由程序强行拉开。
(function () {
  try {
    if (window.__zbPassiveOn) return JSON.stringify({ ok: true, already: true });
    window.__zbPassiveOn = true;

    if (!window.__zbPool || Object.getPrototypeOf(window.__zbPool) !== null) {
      window.__zbPool = Object.create(null);
    }

    var ZW = /[\u200B-\u200D\uFEFF]/g;
    function txt(el) {
      return el ? (el.innerText || el.textContent || '').replace(ZW, '').replace(/\s+/g, ' ').trim() : '';
    }
    function num(s) {
      var c = String(s || '').replace(ZW, '');
      var m = c.match(/(\d+(?:\.\d+)?)\s*(万|k|K)?/);
      if (!m) return 0;
      var v = parseFloat(m[1]);
      if (m[2] === '万') v *= 10000;
      if (m[2] === 'k' || m[2] === 'K') v *= 1000;
      return Math.round(v);
    }

    function climb(node) {
      var sels = ['[class*="CommentItem"]', '.CommentItemV2', '[role="listitem"]'];
      for (var i = 0; i < sels.length; i++) {
        try { var c = node.closest(sels[i]); if (c) return c; } catch (e) {}
      }
      var p = node.parentElement, lv = 0, fb = null;
      while (p && lv < 8) {
        try {
          var bc = p.querySelectorAll('[class*="CommentContent"]').length;
          if (bc > 1) break;
          var ha = !!p.querySelector('a[href*="/people/"]');
          var bt = p.querySelectorAll('button, [role="button"]').length;
          if (ha && bc === 1) { if (!fb) fb = p; if (bt > 0) return p; }
        } catch (e) {}
        p = p.parentElement; lv++;
      }
      return fb || node;
    }

    function scanLike(item, node) {
      function scan(scope) {
        if (!scope || !scope.querySelectorAll) return 0;
        var btns = Array.prototype.slice.call(scope.querySelectorAll('button, [role="button"]'));
        if (scope.tagName === 'BUTTON') btns.unshift(scope);
        for (var a = 0; a < btns.length; a++) {
          var bt = txt(btns[a]);
          if (!bt || bt.length > 10) continue;
          if (/回复|举报|删除|更多|收起|展开|分享|收藏|喜欢|赞同|评论|关注/.test(bt)) continue;
          if (/^\d[\d,.]*\s*(万|k|K)?$/.test(bt)) return num(bt);
        }
        for (var b = 0; b < btns.length; b++) {
          var al = txt({ innerText: btns[b].getAttribute && btns[b].getAttribute('aria-label') });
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

    /** 收割当前 DOM 里能看到的评论，返回新增条数 */
    function harvest() {
      var nodes = document.querySelectorAll('[class*="CommentContent"]');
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
          like: scanLike(item, n),
          time: tm,
          isReply: !!n.closest('[class*="ChildComment"], [class*="SubComment"], [class*="childItem"]')
        };
        added++;
      });
      return added;
    }

    function poolSize() {
      return Object.keys(window.__zbPool).length;
    }

    // ---- 页面本身就有的评论（不需要任何操作）----
    harvest();

    // ---- 监听用户点击，进入"评论区浏览"后开始持续采集 ----
    document.addEventListener('click', function (e) {
      try {
        var el = e.target;
        var btn = el.closest && el.closest('button, a, div[role="button"]');
        var t = btn ? txt(btn) : '';
        // 用户点开了评论区或"查看全部"类入口
        if (/条评论|查看全部|展开.*回复|更多评论/.test(t)) {
          startObserving();
          setTimeout(harvest, 300);
          setTimeout(harvest, 900);
          setTimeout(harvest, 2000);
        }
      } catch (err) {}
    }, true);

    var observer = null;
    function startObserving() {
      if (observer) return;
      observer = new MutationObserver(function () {
        // 节流：连续变化时最多每 400ms 收割一次
        if (observer._t) return;
        observer._t = setTimeout(function () {
          observer._t = null;
          harvest();
        }, 400);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }

    // 用户滚动时补收一次（懒加载的新评论进 DOM 后会被 observer 捕获，这里兜底）
    var scrollT = null;
    document.addEventListener('scroll', function () {
      if (scrollT) return;
      scrollT = setTimeout(function () { scrollT = null; harvest(); }, 500);
    }, true);

    // 暴露给外部查询
    window.__zbPoolSize = poolSize;
    window.__zbHarvest = harvest;

    return JSON.stringify({ ok: true, initial: poolSize() });
  } catch (e) {
    return JSON.stringify({ ok: false, error: String(e) });
  }
})();
