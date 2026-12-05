// electron/inject/watch.js
// 监听用户在 webview 内的点赞行为（P3：点赞偏好）。
// 用事件委托，捕获阶段拦截，不阻断原有行为。
// 记录先放在 window.__zbLikes，由渲染层定时取回并通过 IPC 落盘
//（webview 没有 preload，拿不到 window.api）。
(function () {
  if (window.__zbWatchInstalled) return JSON.stringify({ ok: true, already: true });
  window.__zbWatchInstalled = true;
  window.__zbLikes = [];

  function clean(s) {
    return String(s || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  document.addEventListener('click', function (e) {
    try {
      var el = e.target;
      var btn = el.closest ? el.closest('button, [role="button"]') : null;
      if (!btn) return;

      // 实测知乎点赞按钮 innerText 是 "\u200B\n58" 这类纯数字，不含「赞」字；
      // aria-label 才可能是「赞 58」。两种形态都要认。
      var label = clean(btn.getAttribute('aria-label') || btn.innerText || '');
      var looksLike = /赞|喜欢/.test(label) || /^\d[\d,.]*\s*(万|k|K)?$/.test(label);
      var excluded = /回复|举报|删除|更多|收起|展开|分享|收藏|关注|评论|取消/.test(label);
      if (!looksLike || excluded) return;

      // 定位到单条评论容器，避免把整个评论区文本记进去
      var item = btn.closest('[class*="CommentItem"], .CommentItemV2, [role="listitem"]');
      if (!item) item = btn.closest('[class*="Comment"]');
      if (!item) return;

      var body = item.querySelector &&
        item.querySelector('[class*="CommentContent"], [class*="CommentRichText"]');
      var txt = clean(body ? body.innerText : item.innerText).slice(0, 200);
      if (!txt) return;

      // 不在这里 shift：渲染层会「读走并清空」，截断会让记录丢失
      window.__zbLikes.push({ text: txt, url: location.href, ts: Date.now() });
    } catch (err) {}
  }, true);

  return JSON.stringify({ ok: true });
})();
