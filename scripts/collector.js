(() => {
  "use strict";
  const config = __ROOM_CONFIG__;
  const accepted = config.domains.some(d => location.hostname === d || location.hostname.endsWith("." + d));
  if (!accepted || window !== window.top || globalThis.__changji) return;
  const send = (type, fields = {}) => window.changjiEvent(JSON.stringify({
    type, time: Math.round(performance.timeOrigin + performance.now()), ...fields
  }));
  const clean = s => (s || "").replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();
  const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const content = el => {
    if (!el) return "";
    if (!el.querySelector("img")) return clean(el.textContent);
    const copy = el.cloneNode(true);
    for (const img of copy.querySelectorAll("img")) img.replaceWith(img.alt || "[表情]");
    return clean(copy.textContent);
  };
  const labels = {
    online: /(?:当前在线(?:人数)?|在线(?:观众|人数)?|人在线|人正在看|正在观看)/,
    likes: /(?:本场点赞(?:数)?|点赞(?:数)?|获赞|收到的赞|人次点赞)/,
    views: /(?:累计观看(?:人数|人次)?|观看人次|累计观众|人次观看|人次看过|人看过|总观看(?:人数)?|本场观看)/
  };
  const counts = /\d[\d,]*(?:\.\d+)?\s*(?:万|亿|[wWkK])?\+?/g;
  const rowSelectors = config.platform === "dy"
    ? ['[data-e2e="chat-message"]', '[data-e2e="chatroom-message"]', '.webcast-chatroom___item', '[class*="ChatMessageItem"]', '[class*="chat-message-item"]', '[class*="webcast-chatroom__item"]']
    : ['.chat-item', '.chat-message', '.comment-item', '.chat-history .chat-info', '.chat-list .chat-info', '[class*="commentItem"]', '[class*="CommentItem"]', '[class*="chat-item"]'];
  const rootSelector = ['[data-e2e*="chatroom"]', '[role="log"]', '#chatroom', '[class*="chatroom"]',
    '[class*="chat-list"]', '[class*="chatList"]', '[class*="comment-list"]', '[class*="message-list"]',
    '[class*="chat-history"]', '[class*="chat-container"]', '[class*="commentList"]'].join(",");
  const rowSelector = rowSelectors.join(",");
  const authorSelector = '[data-e2e*="nick"],[data-e2e*="user-name"],.username,.nickname,.user-name,[class*="user-name"],[class*="nickname"],[class*="userName"],[class*="user-info"],[class*="username"]';
  const hints = {
    online: ['[data-e2e="live-room-audience"]', '[data-e2e="live-room-user-count"]', '[data-e2e="live-room-online-user-count"]', '.online-count', '[class*="online-count"]', '[class*="onlineCount"]', '.watching-count'],
    likes: ['[data-e2e="live-room-like-count"]', '[data-e2e="live-room-like"]', '.like-count', '[class*="like-count"]', '[class*="likeCount"]'],
    views: ['[data-e2e="live-room-total-user"]', '[data-e2e="live-room-total-view"]', '[class*="totalView"]', '[class*="total-view"]']
  };
  const picked = {};
  let matched = false, cancelPicker = null;
  const seen = new WeakMap();
  const stamp = el => content(el).slice(0, 1600);
  function parseRow(row, structured) {
    const text = stamp(row);
    if (!text || text.length > 900) return null;
    const authorEl = row.querySelector(authorSelector);
    let author = content(authorEl).replace(/[：:]$/, "").trim();
    let message = "";
    if (author && text.includes(author)) {
      message = text.slice(text.indexOf(author) + author.length).replace(/^\s*[：:]\s*/, "").trim();
      if (!/[：:]/.test(text) && /^(来了|加入了直播间|送出|点亮了|关注了主播)/.test(message)) return null;
    } else {
      const split = text.match(/^(.{1,65}?)\s*[：:]\s*(.+)$/u);
      if (!split) return null;
      [, author, message] = split;
      author = author.replace(/^(?:\d{1,2}\s+|Lv\.?\d+\s*)/i, "").trim();
    }
    if (/^(?:为主播点赞了|为主播点了赞|来了|进入了直播间|关注了主播|加入了粉丝团|点亮了灯牌)[！!。]?$/.test(message)) return null;
    if (!author || !message || /^(系统(?:公告|提示)?|直播间公告|温馨提示|直播提示|公告)$/.test(author)) return null;
    if (!structured && /[。！？\n]/.test(author)) return null;
    return {author, text: message, raw: text};
  }
  function inspect(el, baseline) {
    if (el?.nodeType !== 1) return;
    const rows = new Set();
    const manual = resolve("chat");
    // A selected chat row identifies its sibling rows, including rows appended later.
    const root = manual?.parentElement || picked.chat?.parent;
    if (root?.isConnected) {
      let item = el;
      if (root === el || el.contains(root)) {
        for (const row of root.children) rows.add(row);
      } else {
        while (item && item.parentElement !== root) item = item.parentElement;
        if (item) rows.add(item);
      }
    } else {
      const near = el.closest(rowSelector);
      if (near) rows.add(near);
      for (const item of el.querySelectorAll(rowSelector)) rows.add(item);
      if (!rows.size) {
        let area = el.closest(rootSelector);
        if (area && area !== el && area.matches(rowSelector)) area = area.parentElement;
        if (area && area !== el) {
          let item = el;
          while (item && item !== area) {
            const parent = item.parentElement;
            if ((item.matches("li,[role=listitem]") || parent?.children.length > 1 || parent === area) && parseRow(item,false)) {
              rows.add(item); break;
            }
            item = parent;
          }
        }
      }
    }
    for (const row of rows) {
      if (!visible(row)) continue;
      let parsed = parseRow(row, !!root || row.matches(rowSelector));
      if (!parsed && root?.isConnected && picked.chat?.rawRows) {
        const raw = stamp(row);
        if (raw && raw.length <= 700) parsed = {author:"", text:raw, raw};
      }
      if (!parsed) continue;
      matched = true;
      if (seen.get(row) === parsed.raw) continue;
      seen.set(row, parsed.raw);
      if (!baseline) send("chat", parsed);
    }
  }
  function locator(el) {
    const parts = [];
    while (el && el !== document.body && parts.length < 20) {
      if (el.id && document.querySelectorAll("#" + CSS.escape(el.id)).length === 1) {
        parts.unshift("#" + CSS.escape(el.id)); break;
      }
      const p = el.parentElement;
      if (!p) break;
      parts.unshift(el.localName + ":nth-child(" + (Array.from(p.children).indexOf(el) + 1) + ")");
      el = p;
    }
    return parts.join(" > ");
  }
  function resolve(key) {
    const field = picked[key];
    if (!field) return null;
    if (field.node.isConnected) return field.node;
    return document.querySelector(field.path);
  }
  function valueFrom(text, key, selected = false) {
    text = clean(text);
    if (!text || text.length > 85) return null;
    const label = text.match(labels[key]);
    if (label) {
      const before = text.slice(0, label.index).trim();
      const after = text.slice(label.index + label[0].length).replace(/^\s*[：:·•]?\s*/, "");
      const afterVal = after.match(/^([\d,.]+\s*(?:万|亿|[wWkK])?\+?)/);
      const beforeVal = before.match(/([\d,.]+\s*(?:万|亿|[wWkK])?\+?)\s*(?:人|人次)?$/);
      // Adjacent counters require a separate label/value element or manual selection.
      if (beforeVal && afterVal) return null;
      return clean(afterVal?.[1] || beforeVal?.[1]) || null;
    }
    if (selected) {
      const values = text.match(counts) || [];
      if (values.length === 1) return clean(values[0]);
    }
    return null;
  }
  function metrics() {
    const result = {online:null, likes:null, views:null};
    let candidates;
    for (const key of Object.keys(result)) {
      const field = resolve(key);
      if (field && visible(field)) {
        result[key] = valueFrom(content(field), key, true);
        continue;
      }
      for (const el of document.querySelectorAll(hints[key].join(","))) {
        if (visible(el) && (result[key] = valueFrom(content(el), key, true))) break;
      }
      if (result[key]) continue;
      if (!candidates) {
        candidates = [];
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walk.nextNode())) {
          const s = node.nodeValue.trim();
          if (s && s.length < 65 && Object.values(labels).some(re => re.test(s))) {
            const par = node.parentElement;
            if (par && !par.closest(rootSelector + "," + rowSelector + ",script,style") && visible(par)) candidates.push(par);
          }
        }
      }
      for (const el of candidates) {
        if (!labels[key].test(el.textContent)) continue;
        for (const node of [el, el.parentElement]) {
          if (node && (result[key] = valueFrom(content(node), key))) break;
        }
        if (result[key]) break;
      }
    }
    const media = Array.from(document.querySelectorAll("video,audio")).filter(m => m.readyState >= 2 && !m.paused);
    const player = media.some(v => v.videoWidth > 0);
    const muted = player && media.every(m => m.muted || m.volume === 0);
    const pageText = config.metricsOnly || player ? "" : document.body.innerText.slice(0,650);
    const feedback = ["请求过快，请稍后重试","直播间不存在","本场直播已结束","该直播已结束"].find(s => pageText.includes(s)) || "";
    send("metrics", {values:result, chatMatched:matched, playing:player, muted, feedback,
      title:document.title || document.querySelector('[data-e2e="live-room-nickname"]')?.textContent || location.pathname});
  }
  function pick(key) {
    if (cancelPicker) cancelPicker();
    const box = document.createElement("div");
    box.style.cssText = "z-index:2147483647;position:fixed;pointer-events:none;border:2px solid #ffcc13;background:#ffcc1322;border-radius:3px;display:none";
    const note = document.createElement("div");
    const names = {online:"在线人数", likes:"点赞", views:"累计观看", chat:"一整条带昵称的弹幕"};
    note.textContent = "场记 · 请点选" + names[key] + "　｜　Esc 取消";
    note.style.cssText = "position:fixed;z-index:2147483647;left:50%;top:12px;transform:translateX(-50%);background:#ffcf22;color:#161616;font:600 14px sans-serif;padding:10px 18px;border-radius:6px;pointer-events:none";
    document.documentElement.append(box,note);
    function target(e) {
      let el = e.target;
      if (key === "chat") {
        let rawRow = null;
        while (el && el !== document.body) {
          const siblings = el.parentElement?.children;
          if (siblings?.length > 1) {
            if (parseRow(el, true)) break;
            // On unlabelled lists, preserve the selected row verbatim.
            if (!rawRow && el.textContent.trim() && Array.from(siblings).some(other =>
                other !== el && el.tagName === other.tagName && el.className === other.className)) rawRow = el;
          }
          el = el.parentElement;
        }
        if (!el || el === document.body) el = rawRow;
      }
      return el && el !== document.body && el !== document.documentElement ? el : null;
    }
    function hover(e) {
      const el = target(e);
      if (!el) { box.style.display = "none"; return; }
      const r = el.getBoundingClientRect();
      Object.assign(box.style,{display:"block",left:r.x+"px",top:r.y+"px",width:r.width+"px",height:r.height+"px"});
    }
    function click(e) {
      e.preventDefault(); e.stopImmediatePropagation();
      const node = target(e);
      if (!node || (key !== "chat" && !valueFrom(content(node),key,true))) {
        note.textContent = "没有识别到" + names[key] + "，请重新点选　｜　Esc 取消"; return;
      }
      picked[key] = {node, path:locator(node), parent:node.parentElement, rawRows:key === "chat" && !parseRow(node,true)};
      if (key === "chat") inspect(node.parentElement, true);
      cancelPicker(); metrics(); send("picked",{key});
    }
    function esc(e) { if(e.key === "Escape") { cancelPicker(); send("picked",{key:null}); } }
    cancelPicker = () => {
      window.removeEventListener("mousemove",hover,true); window.removeEventListener("click",click,true);
      window.removeEventListener("keydown",esc,true); box.remove(); note.remove(); cancelPicker=null;
    };
    window.addEventListener("mousemove",hover,true); window.addEventListener("click",click,true); window.addEventListener("keydown",esc,true);
  }
  function ready() {
    if (!document.body) return;
    if (config.metricsOnly) {
      send("ready",{url:location.origin+location.pathname,title:document.title});
      metrics(); setInterval(metrics,5000); return;
    }
    if (navigator.mediaDevices?.setCaptureHandleConfig) {
      navigator.mediaDevices.setCaptureHandleConfig({handle:config.handle, permittedOrigins:[config.origin]});
    }
    document.addEventListener("click", event => {
      if (!event.isTrusted || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
      const anchor = event.target.closest?.("a[href]");
      if (!anchor || !["_blank","_new"].includes(anchor.target)) return;
      const dest = new URL(anchor.href);
      const directRoom = (dest.hostname === "live.douyin.com" && /^\/\d+/.test(dest.pathname))
        || (dest.hostname === "live.kuaishou.com" && dest.pathname.startsWith("/u/"));
      if (directRoom) anchor.target = "_self";
    }, true);
    inspect(document.body, true);
    for (const area of document.querySelectorAll(rootSelector)) {
      for (const child of area.children) inspect(child, true);
    }
    new MutationObserver(records => {
      const targets = new Set();
      for (const r of records) {
        if (r.type === "characterData") targets.add(r.target.parentElement);
        for (const el of r.addedNodes) targets.add(el.nodeType === 1 ? el : el.parentElement);
      }
      for (const el of targets) inspect(el, false);
    }).observe(document.body,{subtree:true,childList:true,characterData:true});
    send("ready", {url:location.origin + location.pathname, title:document.title});
    metrics(); setInterval(metrics, 5000);
  }
  globalThis.__changji = {pick, metrics};
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded",ready,{once:true});
  else ready();
})();
