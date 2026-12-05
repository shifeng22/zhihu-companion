// electron/inject/diag.js
// 结构诊断：dump 一条评论的祖先链与字段候选，用于定位赞数/回复按钮位置。
// 由应用内「结构诊断」按钮调用，结果直接显示在面板里，无需手动切 DevTools 上下文。
(function () {
  try {
    var n = document.querySelector('[class*="CommentContent"]');
    if (!n) return JSON.stringify({ error: '未找到评论节点，请先展开评论区' });

    var out = { url: location.href, layers: [] };

    // 向上 6 层，记录每层特征
    var p = n, lv = 0;
    while (p && lv < 6) {
      var info = {
        层: lv,
        tag: p.tagName,
        cls: (p.className || '').toString().slice(0, 80),
        正文数: 0, 作者链接: 0, 按钮数: 0,
        按钮文本: [], aria: []
      };
      try {
        info.正文数 = p.querySelectorAll('[class*="CommentContent"]').length;
        info.作者链接 = p.querySelectorAll('a[href*="/people/"]').length;
        var bs = p.querySelectorAll('button, [role="button"]');
        info.按钮数 = bs.length;
        Array.prototype.slice.call(bs, 0, 8).forEach(function (b) {
          var t = (b.innerText || '').trim().slice(0, 20);
          var a = b.getAttribute('aria-label');
          if (t) info.按钮文本.push(t);
          if (a) info.aria.push(a.slice(0, 30));
        });
      } catch (e) {}
      out.layers.push(info);
      p = p.parentElement; lv++;
    }

    // 取「正文数==1 且含作者链接」的那层作为条目，dump 其 HTML
    var item = null, q = n, l2 = 0;
    while (q && l2 < 6) {
      try {
        if (q.querySelectorAll('[class*="CommentContent"]').length === 1 &&
            q.querySelectorAll('a[href*="/people/"]').length >= 1) { item = q; }
        if (q.querySelectorAll('[class*="CommentContent"]').length > 1) break;
      } catch (e) {}
      q = q.parentElement; l2++;
    }
    out.itemFound = !!item;
    out.itemHtml = item ? item.outerHTML.slice(0, 2500) : n.outerHTML.slice(0, 1200);

    // 页面上所有含数字的小按钮（赞数最可能藏在这里）
    out.numericBtns = [];
    var all = document.querySelectorAll('button, [role="button"], span');
    var cnt = 0;
    for (var i = 0; i < all.length && cnt < 25; i++) {
      var t2 = (all[i].innerText || '').trim();
      var a2 = all[i].getAttribute && all[i].getAttribute('aria-label');
      if (!t2 && !a2) continue;
      if (t2.length > 12) continue;
      if (!/\d/.test(t2) && !(a2 && /\d/.test(a2))) continue;
      out.numericBtns.push({
        tag: all[i].tagName,
        cls: (all[i].className || '').toString().slice(0, 50),
        text: t2, aria: (a2 || '').slice(0, 30)
      });
      cnt++;
    }

    // 回复相关线索
    out.replyHints = [];
    var rb = document.querySelectorAll('button, [role="button"], a');
    var rc = 0;
    for (var j = 0; j < rb.length && rc < 12; j++) {
      var t3 = (rb[j].innerText || '').trim();
      if (t3 && t3.length < 25 && /回复|展开|收起/.test(t3)) {
        out.replyHints.push(t3); rc++;
      }
    }
    out.replyHints = out.replyHints.filter(function (v, i, a) { return a.indexOf(v) === i; });

    return JSON.stringify(out);
  } catch (e) {
    return JSON.stringify({ error: String(e) });
  }
})();
