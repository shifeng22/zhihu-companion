// electron/inject/highlight.js
// 在页面中定位并高亮指定评论。由渲染层点击引用角标时调用。
// 通过 window.__zbTarget 传入要查找的评论文本（前若干字符）。
(function () {
  try {
    var target = window.__zbTarget;
    if (!target) return JSON.stringify({ ok: false, error: '未指定目标' });

    if (window.__zbLastHL && window.__zbLastHL.style) {
      window.__zbLastHL.style.outline = '';
      window.__zbLastHL.style.background = '';
    }

    function clean(s) {
      return String(s || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    }

    var key = clean(target).slice(0, 40);
    // 目标可能被截断、剥离过作者名，用多个长度做双向包含匹配。
    // 缩略前缀不短于 6 字（过短会在多条评论里重复命中导致跳错位置），
    // 但原始 key 无论多短都保留，否则极短评论会完全定位不到。
    var keys = [key, key.slice(0, 20), key.slice(0, 10)]
      .filter(function (k, i, a) {
        return k && k.length >= 4 && (k === key || k.length >= 6) && a.indexOf(k) === i;
      });

    var nodes = document.querySelectorAll('[class*="CommentContent"]');
    var found = null, usedKey = '';
    // 先用最长 key 全量扫描，命中唯一才最可靠；多个命中时取文本最长的
    // 那个（最可能是完整评论，而不是按钮或短标签），不再「第一个就 break」。
    for (var j = 0; j < keys.length && !found; j++) {
      var k = keys[j], hits = [];
      for (var i = 0; i < nodes.length; i++) {
        var t = clean(nodes[i].innerText || nodes[i].textContent || '');
        if (!t) continue;
        // 双向包含：DOM 文本可能只是目标的前缀（短评论 / 被剥掉作者名）
        if (t.indexOf(k) > -1 || (t.length >= 8 && k.indexOf(t) > -1)) hits.push(nodes[i]);
      }
      if (!hits.length) continue;
      found = hits.reduce(function (a, b) {
        var la = clean(a.innerText || a.textContent || '').length;
        var lb = clean(b.innerText || b.textContent || '').length;
        return la >= lb ? a : b;
      });
      usedKey = k;
    }

    if (!found) {
      return JSON.stringify({
        ok: false,
        error: '未找到匹配的评论（页面上有 ' + nodes.length +
               ' 个评论节点，可能已被虚拟列表回收或评论区未展开）'
      });
    }

    found.scrollIntoView({ behavior: 'smooth', block: 'center' });
    found.style.outline = '2px solid #0084ff';
    found.style.background = 'rgba(0,132,255,0.08)';
    window.__zbLastHL = found;

    return JSON.stringify({ ok: true, key: usedKey, nodes: nodes.length });
  } catch (e) {
    return JSON.stringify({ ok: false, error: String(e) });
  }
})();
