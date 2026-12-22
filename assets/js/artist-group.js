/*
 * Muz 音乐站 · 搜索增强补丁（必须在 api.js 之后、app.js 之前加载）
 * ===========================================================================
 * 本文件做三件事，全部通过包装 window.PikachuAPI 实现，不改动 app.js：
 *
 *  1) 酷我搜索兼容：OIAPI 改版后把列表放进了 data.items（原来是 data 数组），
 *     导致原代码解析为空。这里只在该源返回空结果时用自己的解析兜底。
 *
 *  2) 酷我播放链接兼容：接口不再返回 data.url，而是把直链塞在 message 的
 *     「音乐链接：」后面。这里在原函数拿不到地址时再解析一次。
 *
 *  3) 歌手聚合：当一个源的结果里 ≥3 首、且占比 ≥40% 的曲目歌手名与搜索词
 *     互相包含时，判定为「歌手查询」，自动把该源取数放大到 50 首后重查一次，
 *     并把该歌手的曲目整体前移，同时在搜索状态下方给出提示。
 *     非歌手查询（搜歌名等）行为完全不变，也不会多发请求。
 */
(function () {
  'use strict';

  var API = window.PikachuAPI;
  if (!API) return;

  var toHttps = API.toHttps || function (u) { return u; };

  function fetchJson(url) {
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  function intOr(v, dflt) {
    var n = parseInt(v, 10);
    return isFinite(n) && n > 0 ? n : dflt;
  }

  function norm(s) {
    return (s == null ? '' : String(s))
      .toLowerCase()
      .replace(/[\s\u3000·・\-_/&+,，.。'’"“”()（）\[\]【】《》]/g, '');
  }

  /* ======================= 1. 酷我搜索形状兼容 ======================= */

  function buildKuwoTrack(it, kw, idx) {
    var rid = (it && it.rid != null ? it.rid : '').toString();
    if (!rid) return null;
    return {
      uid: 'kuwo-' + rid,
      source: 'kuwo',
      displayIndex: idx + 1,
      keyword: kw,
      songid: rid,
      title: it.song || '',
      artist: it.singer || '',
      album: it.album || '',
      cover: toHttps(it.picture) || null,
      audioUrl: null,
      lrc: null,
      lrcUrl: null,
      detailsLoaded: false,
      quality: null,
      qualityLabel: null
    };
  }

  function kuwoSearchCompat(kw, limit) {
    var n = intOr(limit, 10);
    var url = 'https://oiapi.net/api/Kuwo?msg=' + encodeURIComponent(kw) + '&page=1&limit=' + encodeURIComponent(n);
    return fetchJson(url).then(function (json) {
      var data = json && json.data;
      var items = Array.isArray(data) ? data
        : (data && Array.isArray(data.items) ? data.items
          : (Array.isArray(json && json.items) ? json.items : []));
      var out = [];
      items.forEach(function (it, idx) {
        var t = buildKuwoTrack(it, kw, idx);
        if (t) out.push(t);
      });
      return out;
    }).catch(function (e) {
      console.warn('[artist-group] kuwo search compat failed:', e && e.message);
      return [];
    });
  }

  if (typeof API.searchKuwo === 'function') {
    var origKuwoSearch = API.searchKuwo;
    API.searchKuwo = function (kw, limit) {
      return origKuwoSearch.call(this, kw, limit).then(function (list) {
        if (list && list.length) return list;
        return kuwoSearchCompat(kw, limit);
      });
    };
  }

  /* ======================= 2. 酷我播放链接兼容 ======================= */

  function pickAudioFromMessage(msg) {
    var m = String(msg || '');
    var hit = m.match(/音乐链接：\s*(\S+)/) || m.match(/(https?:\/\/[^\s±\u3000]+)/);
    return hit ? hit[1] : '';
  }

  function kuwoDetailCompat(track) {
    var n = track.displayIndex || 1;
    var kw = track.keyword || track.title || '';
    var url = 'https://oiapi.net/api/Kuwo?msg=' + encodeURIComponent(kw) + '&n=' + encodeURIComponent(n) + '&br=1';
    return fetchJson(url).then(function (j) {
      var d = (j && j.data) || {};
      if (Array.isArray(d) || !d) d = {};
      var audio = d.url || pickAudioFromMessage(j && j.message) || '';
      if (d.song) track.title = d.song;
      if (d.singer) track.artist = d.singer;
      if (d.album) track.album = d.album;
      if (d.picture) track.cover = toHttps(d.picture) || track.cover;
      if (d.rid != null) track.songid = d.rid;
      if (audio) track.audioUrl = toHttps(audio);
      if (d.lyric || d.lrc) track.lrc = d.lyric || d.lrc;
      track.detailsLoaded = true;
      if (track.audioUrl && /\.flac(\?|$)/i.test(track.audioUrl)) {
        track.quality = 'lossless';
        track.qualityLabel = 'LOSSLESS';
      } else if (track.audioUrl) {
        track.quality = '320k';
        track.qualityLabel = '320K';
      }
    });
  }

  if (typeof API.fetchKuwoDetails === 'function') {
    var origKuwoDetail = API.fetchKuwoDetails;
    API.fetchKuwoDetails = function (track) {
      return Promise.resolve(origKuwoDetail.call(this, track)).catch(function (e) {
        console.warn('[artist-group] kuwo detail original failed:', e && e.message);
      }).then(function () {
        if (track.audioUrl) return;
        return kuwoDetailCompat(track).catch(function (e) {
          console.warn('[artist-group] kuwo detail compat failed:', e && e.message);
        });
      });
    };
  }

  /* ======================= 3. 歌手聚合 ======================= */

  var BOOST_LIMIT = 50;   // 歌手查询时每源取多少首
  var MIN_MATCH = 3;      // 至少几首同名歌手
  var MIN_RATIO = 0.4;    // 同名歌手占比下限

  var boosted = Object.create(null);      // "source|keyword" 已放大标记
  var artistsSeen = Object.create(null);  // "keyword|artist" -> { name, count }
  var hintKw = '';
  var hintTimer = null;

  function currentLang() {
    try {
      var v = localStorage.getItem('pikachu-music-lang');
      if (v === 'en' || v === 'zh') return v;
    } catch (e) { /* 隐私模式下忽略 */ }
    return 'zh';
  }

  function detectArtist(keyword, list) {
    var kw = norm(keyword);
    if (!kw || !list || !list.length) return null;

    var counts = Object.create(null);
    var names = Object.create(null);
    var total = 0;

    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (!t) continue;
      total++;
      var raw = t.artist || '';
      var n = norm(raw);
      if (!n) continue;
      if (kw.indexOf(n) === -1 && n.indexOf(kw) === -1) continue;
      counts[n] = (counts[n] || 0) + 1;
      if (!names[n]) names[n] = raw;
    }

    var best = null;
    var bestCount = 0;
    for (var k in counts) {
      if (counts[k] > bestCount) { bestCount = counts[k]; best = k; }
    }

    if (!best || bestCount < MIN_MATCH) return null;
    if (total && bestCount / total < MIN_RATIO) return null;
    return { key: best, name: names[best], count: bestCount };
  }

  function groupByArtist(list, artistKey) {
    if (!artistKey || !list || list.length < 2) return list || [];
    var first = [];
    var rest = [];
    for (var i = 0; i < list.length; i++) {
      var n = norm(list[i] && list[i].artist);
      if (n && n.indexOf(artistKey) !== -1) first.push(list[i]);
      else rest.push(list[i]);
    }
    return first.length ? first.concat(rest) : rest;
  }

  /* ---------- 提示条 ---------- */

  function ensureHintBox() {
    var box = document.getElementById('artist-group-hint');
    if (box) return box;
    var stats = document.querySelector('.search-stats');
    if (!stats || !stats.parentNode) return null;
    box = document.createElement('div');
    box.id = 'artist-group-hint';
    box.setAttribute('role', 'status');
    box.style.cssText = [
      'display:none',
      'margin:-4px 0 10px',
      'padding:6px 10px',
      'border-radius:10px',
      'font-size:12px',
      'line-height:1.5',
      'color:#c9d2ff',
      'background:rgba(120,140,255,.12)',
      'border:1px solid rgba(120,140,255,.28)'
    ].join(';');
    stats.parentNode.insertBefore(box, stats.nextSibling);
    return box;
  }

  function showHint(artist, count) {
    var box = ensureHintBox();
    if (!box || !artist) return;
    box.textContent = currentLang() === 'en'
      ? '🎤 Artist mode: songs by "' + artist.name + '" moved to the top, ' + count + ' tracks in this group'
      : '🎤 歌手模式：已把「' + artist.name + '」的曲目排到最前，本组共 ' + count + ' 首';
    box.style.display = '';
    box.style.opacity = '1';
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(function () {
      box.style.transition = 'opacity .6s';
      box.style.opacity = '0';
      setTimeout(function () {
        if (box.style.opacity === '0') { box.style.display = 'none'; box.style.opacity = '1'; box.style.transition = ''; }
      }, 700);
    }, 12000);
  }

  function clearHint() {
    var box = document.getElementById('artist-group-hint');
    hintKw = '';
    if (!box) return;
    if (hintTimer) clearTimeout(hintTimer);
    box.style.display = 'none';
    box.style.opacity = '1';
    box.textContent = '';
  }

  function reportArtist(keyword, artist, listLen) {
    if (!artist) return;
    var k = norm(keyword) + '|' + artist.key;
    var rec = artistsSeen[k] || (artistsSeen[k] = { name: artist.name, count: artist.count });
    if (artist.count > rec.count) { rec.count = artist.count; rec.name = artist.name; }
    if (listLen > rec.count) rec.count = listLen;
    hintKw = keyword;
    showHint(rec, rec.count);
  }

  /* 换搜索词时清掉上一轮提示 */
  function hookSearchReset() {
    function maybeClear(kw) {
      if (hintKw && norm(kw) !== norm(hintKw)) clearHint();
    }
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#search-btn')) {
        var input = document.getElementById('search-input');
        if (input) maybeClear(input.value);
      } else if (t.closest('.lang-btn')) {
        if (!hintKw) return;
        var box = document.getElementById('artist-group-hint');
        if (!box || box.style.display === 'none') return;
        for (var k in artistsSeen) {
          if (k.indexOf(norm(hintKw) + '|') === 0) { showHint(artistsSeen[k], artistsSeen[k].count); break; }
        }
      }
    }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      if (e.target && e.target.id === 'search-input') maybeClear(e.target.value);
    }, true);
  }

  /* ---------- 包装搜索函数 ---------- */

  function wrapSearch(source, orig, buildArgs) {
    return function () {
      var args = Array.prototype.slice.call(arguments);
      var kw = args[0];
      var key = source + '|' + norm(kw);
      var wantBoost = !!boosted[key];
      var callArgs = wantBoost ? buildArgs(args, BOOST_LIMIT) : args;
      var self = this;

      return orig.apply(self, callArgs).then(function (list) {
        list = list || [];
        var det = detectArtist(kw, list);

        if (det && !wantBoost) {
          boosted[key] = true;
          return orig.apply(self, buildArgs(args, BOOST_LIMIT)).then(function (big) {
            big = big || [];
            var d2 = detectArtist(kw, big) || det;
            reportArtist(kw, d2, big.length);
            return groupByArtist(big, d2.key);
          }, function () {
            reportArtist(kw, det, list.length);
            return groupByArtist(list, det.key);
          });
        }

        if (det) reportArtist(kw, det, list.length);
        return groupByArtist(list, det ? det.key : null);
      });
    };
  }

  /* 网易云：orig(kw, page, num)，内部会做 page * num，所以这里只放大 num */
  if (typeof API.searchNetease === 'function') {
    var origNetease = API.searchNetease;
    API.searchNetease = wrapSearch('netease', origNetease, function (args, limit) {
      return [args[0], intOr(args[1], 1), Math.max(intOr(args[2], 10), limit)];
    });
  }

  /* QQ / 酷我 / JOOX：orig(kw, limit)，app 传的是累计 limit */
  [['searchQQ', 'qq'], ['searchKuwo', 'kuwo'], ['searchJoox', 'joox']].forEach(function (pair) {
    var name = pair[0];
    var src = pair[1];
    var orig = API[name];
    if (typeof orig !== 'function') return;
    API[name] = wrapSearch(src, orig, function (args, limit) {
      return [args[0], Math.max(intOr(args[1], 10), limit)];
    });
  });

  hookSearchReset();
})();
