// electron/inject/scrape.js
// 抓取当前页面的正文 + 评论区。
//
// v2 修订（基于真实 DOM 实测）：
// - 实测命中 [class*="CommentContent"]，它是最内层文本节点，
//   作者/赞数在其祖先容器上，必须向上回溯才能取到。
// - 增加 climbToItem()：从文本节点爬到评论条目根容器。
// - 放宽去重：原来按前 60 字去重，导致大量相似短评论被误删。
(function () {
  try {
    // ============ 选择器配置区（改版时只改这里） ============
    var SEL = {
      content: ['.RichContent-inner', '.RichText', '[itemprop="text"]'],
      author: ['.AuthorInfo-name', '.UserLink-link'],
      title: ['.QuestionHeader-title', 'h1'],

      // 评论文本节点（已实测命中第一个）
      commentText: [
        '[class*="CommentContent"]',
        '.CommentItemV2 .CommentContent',
        '[class*="CommentRichText"]'
      ],
      // 评论条目容器：从文本节点向上找这些
      itemContainer: [
        '[class*="CommentItem"]',
        '.CommentItemV2',
        '[class*="comment-item"]',
        '[role="listitem"]'
      ]
    };

    function pick(cands, root) {
      root = root || document;
      for (var i = 0; i < cands.length; i++) {
        try {
          var n = root.querySelectorAll(cands[i]);
          if (n.length) return { sel: cands[i], nodes: n };
        } catch (e) {}
      }
      return { sel: null, nodes: [] };
    }
    function pickOne(cands, root) {
      var r = pick(cands, root);
      return r.nodes.length ? r.nodes[0] : null;
    }
    function text(el) {
      return el ? (el.innerText || el.textContent || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')   // 去零宽字符：知乎按钮里普遍存在
        .replace(/\s+/g, ' ')
        .trim() : '';
    }
    /** 专用于数字解析：去零宽、换行、空格后再取数 */
    function num(s) {
      var clean = String(s).replace(/[\u200B-\u200D\uFEFF]/g, '');
      var m = clean.match(/(\d+(?:\.\d+)?)\s*(万|k|K)?/);
      if (!m) return 0;
      var v = parseFloat(m[1]);
      if (m[2] === '万') v *= 10000;
      if (m[2] === 'k' || m[2] === 'K') v *= 1000;
      return Math.round(v);
    }

    /** 从评论文本节点向上爬到「评论条目」容器
     *  实测：评论条目的 class 不一定含 CommentItem（closest 返回 null），
     *  所以改用结构特征判断：该祖先含作者链接、且只包含 1 个评论正文。
     *
     *  重要：若页面是扁平结构（所有评论平铺在同一容器、没有独立条目 DOM），
     *  向上爬一定会碰到含多条正文的容器。此时必须返回 textNode 自身，
     *  而不是那个大容器——否则所有评论会被 seenItems 判为同一条而丢弃。
     */
    function climbToItem(textNode) {
      // 1) 先试已知 class
      for (var i = 0; i < SEL.itemContainer.length; i++) {
        try {
          var c = textNode.closest(SEL.itemContainer[i]);
          if (c) return c;
        } catch (e) {}
      }
      // 2) 结构化判断：向上找「含作者链接 + 恰好 1 条正文」的祖先
      var p = textNode.parentElement, lv = 0, fallback = null;
      while (p && lv < 8) {
        try {
          var bodyCount = p.querySelectorAll('[class*="CommentContent"]').length;
          if (bodyCount > 1) break;               // 爬过头了，已经是列表容器
          var hasAuthor = !!p.querySelector('a[href*="/people/"]');
          var btnCount = p.querySelectorAll('button, [role="button"]').length;
          if (hasAuthor && bodyCount === 1) {
            if (!fallback) fallback = p;          // 记下第一个合格的
            if (btnCount > 0) return p;           // 含按钮的才是完整条目
          }
        } catch (e) {}
        p = p.parentElement; lv++;
      }
      // 3) 扁平结构兜底：返回节点自身，保证每条评论是独立 key
      return fallback || textNode;
    }

    /** 从条目容器中提取作者
     *  containerIsSelf=true 表示没找到真正的条目容器（扁平结构），
     *  此时需要在兄弟节点里找作者。
     */
    function getAuthor(item, textNode) {
      var cands = [
        'a[href*="/people/"]',
        '[class*="UserLink"]',
        '[class*="author"]',
        'meta[itemprop="name"]'
      ];
      var tn = text(textNode);

      function tryIn(scope) {
        for (var i = 0; i < cands.length; i++) {
          var el = scope.querySelector && scope.querySelector(cands[i]);
          if (el) {
            var t = el.tagName === 'META' ? el.getAttribute('content') : text(el);
            if (t && t.length < 40 && t !== tn) return t;
          }
        }
        return '';
      }

      var r = tryIn(item);
      if (r) return r;

      // 扁平结构兜底：在父容器里找离本评论最近的前置作者链接
      var parent = textNode.parentElement;
      if (parent && parent.children) {
        var kids = Array.prototype.slice.call(parent.children);
        var myIdx = kids.indexOf(textNode);
        for (var k = myIdx - 1; k >= 0 && k >= myIdx - 4; k--) {
          var cand = kids[k];
          var got = (cand.tagName === 'A' && /\/people\//.test(cand.getAttribute('href') || ''))
            ? text(cand) : tryIn(cand);
          if (got && got.length < 40 && got !== tn) return got;
        }
      }
      return '';
    }

    /** 从条目容器中提取赞数
     *  实测赞数不一定在 aria-label 里。知乎评论的点赞常见形态：
     *    <button>👍 12</button> / <span>赞 12</span> / 纯 <span>12</span>
     *  策略：多轮降级，并排除"回复""举报"等干扰项。
     */
    function getLike(item, textNode) {
      var v = scanLike(item);
      if (v) return v;
      // 扁平结构兜底：在父容器中本评论前后的近邻节点里找
      // 注意：climbToItem 在扁平结构下会返回 textNode 自身，
      // 此时 item === textNode，仍然需要做兄弟查找。
      if (textNode) {
        var parent = textNode.parentElement;
        if (parent && parent.children) {
          var kids = Array.prototype.slice.call(parent.children);
          var myIdx = kids.indexOf(textNode);
          if (myIdx >= 0) {
            for (var q = myIdx + 1; q < kids.length && q <= myIdx + 4; q++) {
              if (kids[q].querySelectorAll &&
                  kids[q].querySelectorAll('[class*="CommentContent"]').length) break;
              var got = scanLike(kids[q]);
              if (got) return got;
            }
          }
        }
      }
      return 0;
    }

    /** 在给定容器内扫描赞数
     *  实测真实结构（2026 版知乎）：
     *    <button class="...Button--withLabel css-1vd72tl">
     *      <span><svg/></span>58
     *    </button>
     *  innerText 实际是 "\u200B\n58"——含零宽字符，
     *  所以旧的 /^\d/ 判定全部失败，导致赞数恒为 0。
     */
    function scanLike(item) {
      if (!item || !item.querySelectorAll) return 0;

      function clean(s) {
        return String(s || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
      }

      var btns = Array.prototype.slice.call(item.querySelectorAll('button, [role="button"]'));
      if (item.tagName === 'BUTTON') btns.unshift(item);

      // 主路径：按钮文本清理后是纯数字（可带 万/k）
      for (var a = 0; a < btns.length; a++) {
        var bt = clean(btns[a].innerText);
        if (!bt || bt.length > 10) continue;
        if (/回复|举报|删除|更多|收起|展开|分享|收藏|喜欢|赞同|评论|关注/.test(bt)) continue;
        if (/^\d[\d,.]*\s*(万|k|K)?$/.test(bt)) return num(bt);
      }
      // 次路径：aria-label 含"赞"
      for (var b = 0; b < btns.length; b++) {
        var al = clean(btns[b].getAttribute && btns[b].getAttribute('aria-label'));
        if (al && /赞/.test(al) && /\d/.test(al)) return num(al);
      }

      // 以下为兼容旧版/其它形态的降级路径
      var all = item.querySelectorAll('button, [role="button"], span, div');
      var nodes = Array.prototype.slice.call(all);
      if (item.tagName === 'BUTTON') nodes.unshift(item);

      for (var j = 0; j < nodes.length; j++) {
        var t = clean(nodes[j].innerText);
        if (t.length > 16) continue;
        if (/^(赞|喜欢)\s*[\d,.]+/.test(t)) return num(t);
      }
      for (var k = 0; k < nodes.length; k++) {
        var cls = (nodes[k].className || '').toString();
        if (!/like|vote|Like|Vote|upvote/.test(cls)) continue;
        var t3 = clean(nodes[k].innerText);
        if (/^\d[\d,.万kK]*$/.test(t3)) return num(t3);
      }
      for (var m = 0; m < nodes.length; m++) {
        var el = nodes[m];
        var tag = el.tagName;
        if (tag !== 'BUTTON' && !(el.getAttribute && el.getAttribute('role') === 'button')) continue;
        var tt = clean(el.innerText);
        if (/回复|举报|删除|更多|收起|展开/.test(tt)) continue;
        if (/^\d[\d,.万kK]*$/.test(tt)) return num(tt);
        // 按钮后面紧跟的数字节点
        var sib = el.nextElementSibling;
        if (sib) {
          var st = (sib.innerText || '').trim();
          if (/^\d[\d,.万kK]*$/.test(st)) return num(st);
        }
      }
      return 0;
    }

    function getTime(item) {
      var t = item.querySelector('time');
      if (t) return t.getAttribute('datetime') || text(t);
      var cands = item.querySelectorAll('[class*="time"], [class*="Time"], span');
      for (var i = 0; i < cands.length; i++) {
        var s = text(cands[i]);
        if (/\d{4}-\d{2}-\d{2}|\d+\s*(分钟|小时|天|月|年)前|昨天|今天/.test(s)) return s;
      }
      return '';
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

    /** 评论区根节点。
     *  知乎问题页把评论渲染在 body 下的抽屉/弹层里，不在回答容器内，
     *  必须从「实际评论节点」反推范围，绝不能锁死在回答容器上。 */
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

    var out = { url: location.href, ts: Date.now() };

    // ---------- 页面类型判断（防止在搜索页/列表页误测） ----------
    var u = location.href;
    if (/\/search\?/.test(u)) out.pageType = 'search';
    else if (/\/question\/\d+\/answer\/\d+/.test(u)) out.pageType = 'answer';
    else if (/zhuanlan\.zhihu\.com\/p\/|\/p\/\d+/.test(u)) out.pageType = 'article';
    else if (/\/question\/\d+/.test(u)) out.pageType = 'question';
    else out.pageType = 'other';

    // ---------- 标题 / 正文 / 作者 ----------
    out.title = text(pickOne(SEL.title)) || document.title;
    var cEl = pickOne(SEL.content);
    out.content = cEl ? (cEl.innerText || '').replace(/\n{3,}/g, '\n\n').trim() : '';
    out.contentLen = out.content.length;
    out.author = text(pickOne(SEL.author));

    var voteBtn = Array.prototype.slice.call(document.querySelectorAll('button'))
      .filter(function (b) { return /赞同/.test(b.innerText); })[0];
    out.voteCount = voteBtn ? num(voteBtn.innerText) : 0;

    // ---------- 评论 ----------
    // 关键：问题页的评论区渲染在 body 下的抽屉/弹层里，不在回答容器内。
    // 因此「回答容器」只用来取该回答的作者/正文/评论入口，
    // 「评论抓取范围」必须另由 commentScope() 从实际评论节点反推，
    // 否则一旦用户点选了某个回答（__zbTargetAnswer >= 0）就会抓到 0 条。
    var host = targetHost();
    out.targetAnswer = (typeof window.__zbTargetAnswer === 'number' &&
                        window.__zbTargetAnswer >= 0) ? window.__zbTargetAnswer : null;
    out.hostFound = !!host;
    if (host) {
      var ha = host.querySelector('.AuthorInfo-name, [class*="AuthorInfo"] a');
      out.author = text(ha) || out.author;
      var hc = host.querySelector('.RichContent-inner, .RichText');
      if (hc) {
        out.content = (hc.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
        out.contentLen = out.content.length;
      }
    }

    var scope = commentScope();
    var cr = scope === document ? pick(SEL.commentText) : pick(SEL.commentText, scope);
    out.usedSelector = cr.sel;
    out.commentNodeCount = cr.nodes.length;
    out.scopedToAnswer = out.targetAnswer !== null;
    out.commentRoot = scope === document ? 'document'
      : (scope.className || scope.tagName || '').toString().slice(0, 60);

    // 计算主楼评论的基准嵌套深度：取所有评论节点深度的最小值
    var baselineDepth = 99;
    Array.prototype.slice.call(cr.nodes).forEach(function (nd) {
      if (!document.contains(nd)) return;
      var d = 0, q = nd;
      while (q && d < 20) {
        q = q.parentElement;
        if (!q) break;
        d++;
        if (q.querySelectorAll &&
            q.querySelectorAll('[class*="CommentContent"]').length > 3) break;
      }
      if (d < baselineDepth) baselineDepth = d;
    });
    if (baselineDepth === 99) baselineDepth = 0;
    out.baselineDepth = baselineDepth;

    var comments = [];
    // 用 WeakSet 代替数组 indexOf：原实现在 1000+ 评论时是 O(n²)，会明显卡顿
    var seenItems = (typeof WeakSet !== 'undefined') ? new WeakSet() : null;
    var seenArr = [];
    function markSeen(el) {
      if (seenItems) { if (seenItems.has(el)) return true; seenItems.add(el); return false; }
      if (seenArr.indexOf(el) >= 0) return true; seenArr.push(el); return false;
    }

    // 注意：先转成静态数组再遍历。实测发现虚拟列表场景下
    // 直接遍历 NodeList 会因 DOM 回收导致大量节点失效（1875 → 仅 131 有效）。
    var nodeList = Array.prototype.slice.call(cr.nodes);
    var skipped = { detached: 0, empty: 0, dupItem: 0 };

    nodeList.forEach(function (node, idx) {
      // 跳过已从文档中移除的节点（虚拟列表回收）
      if (!document.contains(node)) { skipped.detached++; return; }

      var t = text(node);
      if (!t || t.length < 2) { skipped.empty++; return; }

      var item = climbToItem(node);
      if (markSeen(item)) { skipped.dupItem++; return; }

      var au = getAuthor(item, node);
      if (au && t.indexOf(au) === 0) t = t.slice(au.length).trim();

      comments.push({
        i: idx,
        text: t.slice(0, 800),
        author: au,
        like: getLike(item, node),
        time: getTime(item),
        // 回复识别：知乎用随机 css-* 类名，无法靠 class 判断。
        // 实测主楼与子回复的区别是 DOM 嵌套深度不同（子回复多包一层）。
        isReply: (function () {
          try {
            if (node.closest('[class*="ChildComment"], [class*="SubComment"], ' +
                             '[class*="childItem"]')) return true;
            // 用相对深度判断：统计该节点到评论列表根的层数
            var depth = 0, q = node;
            while (q && depth < 20) {
              q = q.parentElement;
              if (!q) break;
              depth++;
              // 到达包含多条评论的列表容器就停
              if (q.querySelectorAll &&
                  q.querySelectorAll('[class*="CommentContent"]').length > 3) break;
            }
            return depth > baselineDepth + 1;
          } catch (e) { return false; }
        })()
      });
    });
    out.skipped = skipped;

    // ---------- 合并 expand.js 边滚边抓累积的池子 ----------
    // 虚拟列表会回收节点，只靠最后一次 DOM 查询会大量丢失，
    // 所以 expand 过程中已把滚过的评论存进 window.__zbPool。
    var pooled = 0;
    var curAnswer = (typeof window.__zbTargetAnswer === 'number') ? window.__zbTargetAnswer : -1;
    if (window.__zbPool) {
      var existing = Object.create(null);
      comments.forEach(function (c) { existing[c.text] = 1; });
      Object.keys(window.__zbPool).forEach(function (k) {
        if (existing[k]) return;
        var p = window.__zbPool[k];
        if (!p || typeof p !== 'object') return;
        // 只合并当前文章的池子：SPA 漏掉导航事件时也不会串进上一篇的评论
        if (p.url && p.url !== location.href) return;
        // 同一问题页切换回答时，也不串进另一个回答的评论
        if (typeof p.answer === 'number' && p.answer !== curAnswer) return;
        comments.push({
          i: 10000 + pooled,
          text: p.text, author: p.author, like: p.like,
          time: p.time, isReply: p.isReply
        });
        pooled++;
      });
    }
    out.fromPool = pooled;

    // ---------- 去重：只删完全一致的（原来按前 60 字，误删过多） ----------
    var seen = Object.create(null);
    out.comments = comments.filter(function (c) {
      var k = c.text;
      if (seen[k]) return false;
      seen[k] = 1; return true;
    });
    out.commentCount = out.comments.length;

    // ---------- 质量统计（便于调试） ----------
    out.stats = {
      withAuthor: out.comments.filter(function (c) { return !!c.author; }).length,
      withLike: out.comments.filter(function (c) { return c.like > 0; }).length,
      withTime: out.comments.filter(function (c) { return !!c.time; }).length,
      replies: out.comments.filter(function (c) { return c.isReply; }).length
    };

    // ---------- 诊断 ----------
    var body = document.body ? document.body.innerText : '';
    out.hasLoginWall = /立即登录|登录\s*\/\s*注册|注册后可以/.test(body.slice(0, 3000));
    // 标称评论数：锁定回答时只在该回答容器内取，避免拿到别的回答的数字
    out.declaredCommentCount = (function () {
      var root = host || document;
      var vals = Array.prototype.slice.call(root.querySelectorAll('button'))
        .map(function (x) { return text(x); })
        .filter(function (t) { return /条评论/.test(t); })
        .map(num)
        .filter(function (v) { return v > 0; });
      return vals.length ? Math.max.apply(null, vals) : 0;
    })();

    return JSON.stringify(out);
  } catch (e) {
    return JSON.stringify({ error: String(e), stack: String(e && e.stack) });
  }
})();
