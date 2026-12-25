/* report.js · 热门内容月榜（对客只读，按真实页面访问 PV/UV 排名）
 * 数据源：main-api /api/v1/public/report/site-rank/main-img（project=img-fangkelianmeng）
 * 口径：上一自然月 PV/UV 聚合，环比再上一自然月；仅汇总数据，无任何访客明细。
 * 与站内 rank.html（按下载/点赞的热度排行，走中台图片接口）不同：本页是「访问流量」维度。
 * 页面四个互斥状态：loading / error / empty / table；接口异常只提示不重试轰炸。
 */
(function () {
  'use strict';

  var API = 'https://api.xuyiheng.com/api/v1/public/report/site-rank/main-img';
  // page 为 data-page 逻辑标识而非 URL：仅对一一对应静态页的标识生成真实链接，
  // 多实例页（detail / category-landing）与错误页展示纯文本，避免拼出 404 链接。
  var PAGE_URLS = {
    'about': '/about.html', 'browse': '/browse.html', 'category': '/category.html',
    'favorites': '/favorites.html', 'home': '/', 'rank': '/rank.html',
    'report': '/report.html'
  };
  var STATES = ['state-loading', 'state-error', 'state-empty', 'state-table'];

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function show(id) {
    STATES.forEach(function (s) {
      var el = document.getElementById(s);
      if (el) el.hidden = s !== id;
    });
  }

  function fmtNum(n) {
    var v = Number(n);
    if (!isFinite(v)) return '—';
    return String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function fmtDate(iso) {
    var s = String(iso || '');
    return s.length >= 10 ? s.slice(0, 10) : s;
  }

  function pageHref(p) {
    var key = String(p || '');
    return Object.prototype.hasOwnProperty.call(PAGE_URLS, key) ? PAGE_URLS[key] : null;
  }

  function row(it, i) {
    var href = pageHref(it.page);
    var delta;
    if (it.deltaPct === null || it.deltaPct === undefined) {
      delta = '<span class="rp-new">新增</span>';
    } else {
      var d = Number(it.deltaPct);
      var cls = d >= 0 ? 'delta-up' : 'delta-down';
      delta = '<span class="rp-delta ' + cls + '">' + (d >= 0 ? '+' : '') + fmtNum(d) + '%</span>';
    }
    return '<tr>'
      + '<td class="rp-rank">' + (i + 1) + '</td>'
      + '<td>' + (href
        ? '<a class="rp-path" href="' + esc(href) + '">' + esc(href) + '</a>'
        : '<span class="rp-path">' + esc(it.page || '—') + '</span>') + '</td>'
      + '<td class="num">' + fmtNum(it.pv) + '</td>'
      + '<td class="num">' + fmtNum(it.uv) + '</td>'
      + '<td class="num">' + delta + '</td>'
      + '</tr>';
  }

  function render(data) {
    var win = document.getElementById('rp-window');
    var pv = document.getElementById('rp-pv');
    var count = document.getElementById('rp-count');
    var note = document.getElementById('rp-note');
    var body = document.getElementById('rp-body');
    if (win) win.textContent = fmtDate(data.start) + ' ~ ' + fmtDate(data.end);
    if (pv) pv.textContent = fmtNum(data.totalPv);
    if (count) count.textContent = fmtNum(data.pageCount);
    if (note && data.note) note.textContent = data.note;
    var items = Array.isArray(data.items) ? data.items : [];
    if (body) body.innerHTML = items.map(row).join('');
    show(items.length ? 'state-table' : 'state-empty');
  }

  function fail() { show('state-error'); }

  function load() {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', API, true);
    xhr.timeout = 15000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status !== 200) { fail(); return; }
      var resp;
      try { resp = JSON.parse(xhr.responseText); } catch (e) { fail(); return; }
      if (resp && resp.code === 0 && resp.data) render(resp.data);
      else fail();
    };
    xhr.onerror = fail;
    xhr.ontimeout = fail;
    try { xhr.send(); } catch (e) { fail(); }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', load);
  } else {
    load();
  }
})();
