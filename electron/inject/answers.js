// electron/inject/answers.js
// 列出问题页上的所有回答，供用户点选后再抓取该回答的评论区。
// 返回每条的：序号、作者、赞同数、摘要、以及可用于定位的索引。
(function () {
  try {
    var out = { url: location.href, answers: [] };

    // 问题页：每个回答的容器。知乎 2026 用 .List-item，class 内含 AnswerItem
    var items = document.querySelectorAll('.List-item, [class*="AnswerItem"]');
    if (!items.length) {
      // 不是问题页（可能是专栏文章），返回空让前端提示
      out.pageType = 'article';
      return JSON.stringify(out);
    }
    out.pageType = 'question';

    function txt(el) {
      return el ? (el.innerText || el.textContent || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim() : '';
    }
    function num(s) {
      var m = String(s).replace(/[\u200B-\u200D\uFEFF]/g, '').match(/(\d+(?:\.\d+)?)\s*(万|k|K)?/);
      if (!m) return 0;
      var v = parseFloat(m[1]);
      if (m[2] === '万') v *= 10000;
      if (m[2] === 'k' || m[2] === 'K') v *= 1000;
      return Math.round(v);
    }

    Array.prototype.slice.call(items).forEach(function (el, i) {
      // 作者
      var a = el.querySelector('.AuthorInfo-name, [class*="AuthorInfo"] a');
      var author = txt(a);

      // 赞同数
      var voteBtn = Array.prototype.slice.call(el.querySelectorAll('button'))
        .filter(function (b) { return /赞同/.test(b.innerText); })[0];
      var vote = voteBtn ? num(voteBtn.innerText) : 0;

      // 摘要（正文前 60 字）
      var c = el.querySelector('.RichContent-inner, .RichText');
      var summary = txt(c).slice(0, 60);

      // 该回答的评论数
      var cb = Array.prototype.slice.call(el.querySelectorAll('button'))
        .filter(function (b) { return /条评论/.test(b.innerText); })[0];
      var commentCount = cb ? num(cb.innerText) : 0;

      // 给容器打标记，后续按 data-zb-idx 精确定位；
      // 另存一份内容指纹，防止知乎 SPA 重渲染替换 DOM 后标记丢失。
      var key = (author + '|' + summary.slice(0, 24)).replace(/\s+/g, '');
      el.setAttribute('data-zb-idx', String(i));
      el.setAttribute('data-zb-key', key);

      out.answers.push({
        idx: i,
        key: key,
        author: author || ('回答 ' + (i + 1)),
        vote: vote,
        commentCount: commentCount,
        summary: summary
      });
    });

    return JSON.stringify(out);
  } catch (e) {
    return JSON.stringify({ error: String(e) });
  }
})();
