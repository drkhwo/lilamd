// Bridge between the native app and Vditor. All messages go to window.webkit.messageHandlers.mdedit.
(function () {
  "use strict";
  const CDN = "mdedit://app/vditor";
  const post = (msg) => window.webkit.messageHandlers.mdedit.postMessage(msg);
  let vditor = null;
  let generation = 0;
  let dark = false;
  const latencies = [];
  let findQuery = "";
  let findRanges = [];
  let findIndex = -1;
  let findTimer = null;
  let findGeneration = 0;
  let nativeFindGeneration = 0;

  function hljsStyle() { return dark ? "github-dark" : "github"; }

  function applyBodyTheme() { document.body.classList.toggle("dark", dark); }

  function create(value, mode, scrollRatio, preserveFocus = false) {
    const gen = ++generation;
    // Debounce of Vditor's "input" (= whole-document Markdown conversion): longer for big files.
    const lines = (value.match(/\n/g) || []).length;
    const delay = lines > 2000 ? 800 : 150;
    if (vditor) { try { vditor.destroy(); } catch (e) {} vditor = null; }
    const el = document.getElementById("editor");
    el.innerHTML = "";
    const v = new Vditor(el, {
      mode: mode === "source" ? "sv" : "ir",
      value: value,
      cdn: CDN,
      lang: "en_US",
      icon: "ant",
      height: "100%",
      theme: dark ? "dark" : "classic",
      cache: { enable: false },
      counter: { enable: false },
      outline: { enable: false },
      resize: { enable: false },
      typewriterMode: false,
      undoDelay: delay,
      toolbarConfig: { hide: true, pin: false },
      // Hidden toolbar: kept only because Vditor routes Cmd+B/I/K/Z/Shift+Z through toolbar items.
      toolbar: ["bold", "italic", "link", "undo", { name: "redo", hotkey: "⇧⌘Z" }],
      link: { isOpen: false },
      image: { isPreview: false },
      preview: {
        mode: "editor",
        actions: [],
        delay: 0,
        markdown: { sanitize: true, linkBase: "mdedit://doc/", codeBlockPreview: true, mathBlockPreview: true },
        hljs: { enable: true, style: hljsStyle(), lineNumber: false },
        theme: { current: dark ? "dark" : "light" },
      },
      input: (md) => onInput(gen, md, delay),
      after: () => {
        if (gen !== generation) return;
        vditor = v;
        speedUp(v);
        v.clearStack(); // record the loaded state as the first undo step right away
        hideEmojiHint(v);
        const root = scroller();
        if (root && !preserveFocus) root.focus({ preventScroll: true });
        if (scrollRatio) restoreScroll(scrollRatio);
        observeFindRoot();
        markBareURLs();
        if (findQuery) updateFind(findQuery, findIndex, false);
        post({ type: "ready", baseline: v.getValue(), mode: mode });
      },
    });
  }

  // Vditor re-renders the whole outline (all headings through Lute) on every keystroke, even with the
  // outline panel disabled; only a [ToC] block needs it. And it converts the whole document to Markdown
  // synchronously inside some input events. Both are O(document) per key and make big files lag.
  const PREVIEW_RE = /<pre class="vditor-ir__preview"[^>]*>[\s\S]*?<\/pre>/g;
  const LAZY = "\u0000mdedit-lazy\u0000";
  // An IME composition is on (between compositionstart and compositionend).
  let composing = false;
  document.addEventListener("compositionstart", () => { composing = true; }, true);
  let compositionEndedAt = -Infinity;
  document.addEventListener("compositionend", () => { composing = false; compositionEndedAt = performance.now(); }, true);
  let inInputEvent = false;
  document.addEventListener("input", () => { inInputEvent = true; setTimeout(() => { inInputEvent = false; }, 0); }, true);
  window.addEventListener("input", () => { inInputEvent = false; });

  function speedUp(v) {
    const inner = v.vditor;
    if (inner.__mdeditPatched) return;
    inner.__mdeditPatched = true;
    const outline = inner.outline;
    const render = outline.render.bind(outline);
    outline.render = (vd) => (vd[vd.currentMode].element.querySelector("[data-type='toc-block']") ? render(vd) : "");
    // Undo baseline: Vditor records the loaded HTML before code highlighting finishes, so the first undo
    // diff spans every code block (~2 s on big files). Re-take it right before the first edit (Vditor
    // does the same in recordFirstPosition, but skips it on Safari/WebKit).
    const undo = inner.undo;
    // Undo snapshots: store code-block previews unrendered (as Vditor already does for charts), so a
    // snapshot does not depend on whether highlight.js has run yet. Otherwise one diff spans every code
    // block of the file. Undo re-renders previews marked data-render="2".
    undo.addCaret = function (vd, setFocus) {
      const el = vd[vd.currentMode].element;
      let cloneRange = null;
      const sel = getSelection();
      if (sel.rangeCount !== 0 && !el.querySelector("wbr")) {
        const range = sel.getRangeAt(0);
        if (el.contains(range.startContainer)) {
          cloneRange = range.cloneRange();
          const wbr = document.createElement("span");
          wbr.className = "vditor-wbr";
          range.insertNode(wbr);
        }
      }
      const clone = el.cloneNode(true);
      clone.querySelectorAll(".vditor-" + vd.currentMode + "__preview").forEach((item) => {
        const src = item.previousElementSibling && item.previousElementSibling.firstElementChild;
        const code = item.firstElementChild;
        if (!src || !code) return;
        if (code.classList.contains("language-math")) {
          code.textContent = code.getAttribute("data-math"); code.removeAttribute("data-math");
        } else {
          item.innerHTML = "";
          const fresh = document.createElement("code");
          fresh.className = src.className;
          fresh.innerHTML = src.innerHTML;
          item.appendChild(fresh);
        }
        item.setAttribute("data-render", "2");
      });
      const text = clone.innerHTML;
      el.querySelectorAll(".vditor-wbr").forEach((item) => item.remove());
      if (setFocus && cloneRange) { sel.removeAllRanges(); sel.addRange(cloneRange); }
      return text.replace('<span class="vditor-wbr"></span>', "<wbr>");
    };
    const refreshUndoBase = () => {
      const st = undo[inner.currentMode];
      if (!st || st.undoStack.length !== 1 || st.redoStack.length !== 0 || !st.undoStack[0][0]) return;
      const html = undo.addCaret(inner, true);
      st.undoStack[0][0].diffs[0][1] = html;
      st.lastText = html;
    };
    // Done while idle (after highlighting has settled) so the first keystroke does not pay for it;
    // the keydown hook covers typing that starts before that.
    // refreshUndoBase puts a marker node at the caret and restores the selection. That ends an IME composition
    // (WebKit drops the marked text and fires compositionend), so it never runs while one is on: the keys
    // of a composition (keydown 229, isComposing true) and the timers wait for the next idle moment.
    let refreshedIdle = false;
    for (const ms of [600, 2000]) setTimeout(() => { if (v === vditor && !composing) { refreshUndoBase(); refreshedIdle = true; } }, ms);
    for (const m of ["ir", "sv"]) {
      if (!inner[m]) continue;
      inner[m].element.addEventListener("keydown", (e) => { if (!refreshedIdle && !composing && !e.isComposing) refreshUndoBase(); }, true);
      // The Return that commits an IME composition (Japanese, Chinese): WebKit fires compositionend first, so the keydown
      // reports isComposing false (keyCode 229 still). Vditor would take it for a new line: <br> in a table cell.
      inner[m].element.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing && (e.keyCode === 229 || performance.now() - compositionEndedAt < 100)) e.stopImmediatePropagation();
      }, true);
    }
    // Typing with the caret directly in the editor root (e.g. after Cmd+Down past a final code block)
    // makes Vditor re-render the whole document through Lute on the next keystrokes (~1 s on big files).
    // Give such text a paragraph of its own first.
    if (inner.ir) {
      const root = inner.ir.element;
      root.addEventListener("keydown", (e) => {
        if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1 || e.isComposing) return;
        const sel = getSelection();
        if (!sel.rangeCount || !sel.isCollapsed) return;
        const r = sel.getRangeAt(0);
        const n = r.startContainer;
        if (n !== root && !(n.nodeType === 3 && n.parentNode === root)) return;
        const p = document.createElement("p");
        p.setAttribute("data-block", "0");
        let text, offset = 0;
        if (n.nodeType === 3) { root.insertBefore(p, n); p.appendChild(n); text = n; offset = r.startOffset; }
        else { root.insertBefore(p, root.childNodes[r.startOffset] || null); text = document.createTextNode(""); p.appendChild(text); }
        const nr = document.createRange(); nr.setStart(text, offset); nr.collapse(true);
        sel.removeAllRanges(); sel.addRange(nr);
      }, true);
    }
    // A caret directly in the editor root in front of a table (document start, Cmd+Up, initial focus)
    // is drawn on an empty line that does not exist in the file. Put it into the first cell instead.
    if (inner.ir) {
      const root = inner.ir.element;
      // Vditor itself inserts an empty paragraph above a table that starts the document when ArrowUp
      // (also Cmd+Up) or ArrowLeft is pressed in its first cell. Keep the native caret movement instead.
      root.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowUp" && e.key !== "ArrowLeft") return;
        const sel = getSelection();
        if (!sel.rangeCount) return;
        const n = sel.getRangeAt(0).startContainer;
        const cell = (n.nodeType === 3 ? n.parentElement : n).closest("th, td");
        const table = cell && cell.closest("table");
        if (!table || table.parentElement !== root || table.previousElementSibling) return;
        if (table.querySelector("th, td") !== cell) return;
        e.stopPropagation();
      }, true);
      document.addEventListener("selectionchange", () => {
        if (!vditor || vditor.vditor !== inner || inner.currentMode !== "ir") return;
        const sel = getSelection();
        if (!sel.rangeCount || !sel.isCollapsed) return;
        const r = sel.getRangeAt(0);
        if (r.startContainer !== root) return;
        const block = root.childNodes[r.startOffset];
        if (!block || block.nodeName !== "TABLE") return;
        const cell = block.querySelector("th, td");
        if (!cell) return;
        const nr = document.createRange();
        if (cell.firstChild && cell.firstChild.nodeType === 3) nr.setStart(cell.firstChild, 0); else nr.setStart(cell, 0);
        nr.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nr);
      });
    }
    const lute = inner.lute;
    // Warm up the JIT for the per-keystroke Lute path so the first keys are not slow.
    try { for (let i = 0; i < 30; i++) lute.SpinVditorIRDOM('<p data-block="0">warm *up* `x` [a](b)<wbr></p>'); } catch (e) {}
    for (const name of ["VditorIRDOM2Md", "VditorSVDOM2Md"]) {
      const real = lute[name];
      if (typeof real !== "function") continue;
      lute[name] = function (html) {
        if (inInputEvent) return LAZY;
        // Rendered code previews (highlighted copy + copy button) are not part of the Markdown; dropping
        // them more than halves what Lute has to parse.
        if (name === "VditorIRDOM2Md") html = html.replace(PREVIEW_RE, '<pre class="vditor-ir__preview" data-render="2"><code></code></pre>');
        return real.call(lute, html);
      };
    }
  }

  // `pre.vditor-reset:empty::before` (a placeholder we never use) makes WebKit restyle every block of the
  // editor whenever one block is replaced, i.e. on each keystroke: ~30 ms per key on a 6000-line file.
  function dropSlowCSS() {
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch (e) { continue; }
      for (let i = rules.length - 1; i >= 0; i--) {
        if (rules[i].selectorText && /pre\.vditor-reset:empty/.test(rules[i].selectorText)) sheet.deleteRule(i);
      }
    }
  }

  let lazyTimer = null;
  function onInput(gen, md, delay) {
    if (gen !== generation) return;
    if (md === LAZY) {
      clearTimeout(lazyTimer);
      lazyTimer = setTimeout(() => { if (gen === generation && vditor) post({ type: "input", value: vditor.getValue() }); }, delay);
      return;
    }
    clearTimeout(lazyTimer);
    post({ type: "input", value: md });
  }

  function hideEmojiHint(v) {
    const hint = v.vditor && v.vditor.hint;
    if (!hint || hint.__patched) return;
    const render = hint.render.bind(hint);
    hint.render = (inner) => { render(inner); if (hint.splitChar === ":") hint.element.style.display = "none"; };
    hint.__patched = true;
  }

  function scroller() {
    if (!vditor) return null;
    const v = vditor.vditor;
    return v.currentMode === "sv" ? v.sv.element : v.ir.element;
  }
  function scrollRatio() {
    const s = scroller();
    if (!s || s.scrollHeight <= s.clientHeight) return 0;
    return s.scrollTop / (s.scrollHeight - s.clientHeight);
  }
  function restoreScroll(r) {
    const s = scroller();
    if (s) s.scrollTop = r * (s.scrollHeight - s.clientHeight);
  }

  function findRoot() {
    return scroller();
  }

  function clearHighlights() {
    if (window.CSS && CSS.highlights) {
      CSS.highlights.delete("mdedit-find");
      CSS.highlights.delete("mdedit-find-current");
    }
    findRanges = [];
  }

  function updateFind(query, preferredIndex = findIndex, shouldScroll = true, selectFallback = false) {
    const retainedOffset = findRanges[findIndex]?.offset;
    findQuery = query;
    findGeneration++;
    clearHighlights();
    const root = findRoot();
    if (!root || !query) { findIndex = -1; return { count: 0, index: -1 }; }
    const matches = [];
    const styles = new Map();
    const displayFor = (element) => {
      if (!styles.has(element)) styles.set(element, getComputedStyle(element));
      return styles.get(element);
    };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (node.closest("[hidden], .katex-mathml, .sr-only, .visually-hidden")) return NodeFilter.FILTER_REJECT;
          for (let element = node; element; element = element.parentElement) {
            if (displayFor(element).display === "none") return NodeFilter.FILTER_REJECT;
            if (element === root) break;
          }
          if (node.matches("[data-type='newline']")) return NodeFilter.FILTER_SKIP;
          if (node.nodeName === "BR") return NodeFilter.FILTER_ACCEPT;
          return NodeFilter.FILTER_SKIP;
        }
        const parent = node.parentElement;
        if (!parent || parent.closest("script, style, .vditor-toolbar, .vditor-hint, .vditor-ir__marker")) return NodeFilter.FILTER_REJECT;
        if (parent.closest(".katex-mathml, .sr-only, .visually-hidden, [hidden]")) return NodeFilter.FILTER_REJECT;
        for (let element = parent; element; element = element.parentElement) {
          const style = displayFor(element);
          if (style.display === "none" || style.visibility === "hidden" || style.contentVisibility === "hidden" ||
              (style.position === "absolute" && (style.clip !== "auto" && style.clip !== "none" || style.clipPath !== "none" || element.offsetWidth <= 1 || element.offsetHeight <= 1))) return NodeFilter.FILTER_REJECT;
          if (element === root) break;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    let text = "";
    const blockFor = (node) => {
      for (let element = node.parentElement; element; element = element.parentElement) {
        const display = displayFor(element).display;
        if (!["inline", "inline-block", "inline-flex", "inline-grid", "contents"].includes(display)) return element;
        if (element === root) break;
      }
      return root;
    };
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeType === Node.ELEMENT_NODE) {
        text += "\n";
        continue;
      }
      const block = blockFor(node);
      if (nodes.length && block !== nodes[nodes.length - 1].block) text += "\n";
      const start = text.length;
      text += node.textContent;
      nodes.push({ node, start, end: text.length, block });
    }

    const locate = (offset) => {
      let low = 0, high = nodes.length - 1;
      while (low <= high) {
        const middle = (low + high) >> 1;
        const item = nodes[middle];
        if (offset < item.start) high = middle - 1;
        else if (offset > item.end || (offset === item.end && middle < nodes.length - 1)) low = middle + 1;
        else return { node: item.node, offset: Math.max(0, Math.min(item.end - item.start, offset - item.start)) };
      }
      return null;
    };
    const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
    let match;
    let count = 0;
    while ((match = expression.exec(text))) {
      count = Math.min(10000, count + 1);
      if (matches.length < 10000) {
        const start = locate(match.index), end = locate(match.index + match[0].length);
        if (start && end) {
          const range = document.createRange();
          range.setStart(start.node, start.offset);
          range.setEnd(end.node, end.offset);
          matches.push({ range, offset: match.index });
        }
      }
      if (!match[0].length) expression.lastIndex++;
    }
    findRanges = matches;
    findRanges.count = count;

    if (!matches.length) { findIndex = -1; return { count, index: -1 }; }
    if (!shouldScroll && retainedOffset !== undefined) {
      findIndex = matches.findIndex(item => item.offset >= retainedOffset);
      if (findIndex < 0) findIndex = matches.length - 1;
    } else {
      findIndex = ((preferredIndex % matches.length) + matches.length) % matches.length;
    }
    if (window.CSS && CSS.highlights && typeof Highlight === "function") {
      const highlight = new Highlight();
      for (const item of matches) highlight.add(item.range);
      CSS.highlights.set("mdedit-find", highlight);
      CSS.highlights.set("mdedit-find-current", new Highlight(matches[findIndex].range));
    } else if (shouldScroll || (selectFallback && !inInputEvent && !composing)) {
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(matches[findIndex].range);
    }
    if (shouldScroll) scrollToFind();
    return { count, index: findIndex };
  }

  function scrollToFind() {
    const current = findRanges[findIndex];
    if (!current) return;
    const rect = current.range.getBoundingClientRect();
    const root = scroller();
    const bounds = root && root.getBoundingClientRect();
    if (bounds && (rect.top < bounds.top || rect.bottom > bounds.bottom)) {
      current.range.startContainer.parentElement?.scrollIntoView({ block: "center" });
    }
  }

  function stepFind(delta) {
    if (!findRanges.length) return { count: findRanges.count || 0, index: -1 };
    findIndex = (findIndex + delta + findRanges.length) % findRanges.length;
    if (window.CSS && CSS.highlights && typeof Highlight === "function") CSS.highlights.set("mdedit-find-current", new Highlight(findRanges[findIndex].range));
    else { const selection = getSelection(); selection.removeAllRanges(); selection.addRange(findRanges[findIndex].range); }
    scrollToFind();
    return { count: findRanges.count || findRanges.length, index: findIndex };
  }

  function selectionText() {
    const root = scroller();
    const selection = getSelection();
    return selection && root && root.contains(selection.anchorNode) ? selection.toString() : "";
  }

  function closeFind() {
    const root = findRoot();
    if (findRanges[findIndex]) {
      const range = findRanges[findIndex].range;
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
    clearHighlights();
    if (root && root.focus) root.focus({ preventScroll: true });
  }

  function scheduleFindRecount() {
    const root = scroller();
    if (!findQuery || !root) return;
    clearTimeout(findTimer);
    const generation = findGeneration;
    findTimer = setTimeout(() => {
      if (generation !== findGeneration || !findQuery) return;
      const offset = findRanges[findIndex]?.offset || 0;
      const rootScrollTop = scroller()?.scrollTop;
      const result = updateFind(findQuery, 0, false);
      const recountGeneration = findGeneration;
      if (findRanges.length) {
        findIndex = findRanges.findIndex(item => item.offset >= offset);
        if (findIndex < 0) findIndex = findRanges.length - 1;
        if (window.CSS && CSS.highlights && typeof Highlight === "function") CSS.highlights.set("mdedit-find-current", new Highlight(findRanges[findIndex].range));
      }
      if (rootScrollTop !== undefined && scroller()) scroller().scrollTop = rootScrollTop;
      if (generation + 1 === recountGeneration && recountGeneration === findGeneration) {
        post({ type: "find", query: findQuery, count: result.count, index: findIndex, generation: nativeFindGeneration });
      }
    }, 180);
  }

  document.addEventListener("input", (event) => {
    const root = scroller();
    if (root === event.target || root?.contains(event.target)) scheduleFindRecount();
  }, true);
  let observedRoot = null;
  const findObserver = new MutationObserver(() => { scheduleFindRecount(); scheduleMarkBareURLs(); });
  function observeFindRoot() {
    const root = findRoot();
    if (root === observedRoot) return;
    findObserver.disconnect();
    observedRoot = root;
    if (root) findObserver.observe(root, { subtree: true, childList: true, characterData: true });
  }

  // Links (Visual mode). A click opens the link in the default browser and leaves the caret where it was.
  // While the caret is already inside the link, a click only moves the caret; Cmd+click opens it anyway.
  // Vditor renders a bare URL as plain text, so it is found by its text and painted with a CSS highlight.
  // One URL can span several nodes: Vditor splits text nodes at the caret and does not join them back, and it wraps
  // an escape (\_) and an entity (&amp;) in elements of their own. textRun reads them as one text.
  const URL_RE = /https?:\/\/[^\s<>"`\u200b\u3000-\u303f\uff00-\uffef]+/gi; // full-width punctuation ends a URL
  const WRAPPED = "[data-type='backslash'], [data-type='html-entity']";
  const isText = (node) => !!node && node.nodeType === Node.TEXT_NODE;
  const joins = (node) => isText(node) || (!!node && node.nodeType === Node.ELEMENT_NODE && node.matches(WRAPPED));
  function textRun(textNode) {
    let first = textNode.parentElement.closest(WRAPPED) || textNode;
    while (joins(first.previousSibling)) first = first.previousSibling;
    const nodes = [];
    let next = first;
    for (; joins(next); next = next.nextSibling) {
      if (isText(next)) { nodes.push(next); continue; }
      const walker = document.createTreeWalker(next, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) if (!walker.currentNode.parentElement.closest(".vditor-ir__marker")) nodes.push(walker.currentNode);
    }
    return { nodes, parent: first.parentElement, next };
  }

  function bareURLs({ nodes, parent, next }) {
    const text = nodes.map((n) => n.nodeValue).join("");
    if (!text.includes("://") || parent.closest("code, a, .vditor-ir__marker, .vditor-ir__preview, [data-type='a']")) return [];
    const boundary = (offset) => {
      let i = 0;
      while (offset > nodes[i].length) offset -= nodes[i++].length;
      return [nodes[i], offset];
    };
    const sel = getSelection();
    const at = nodes.indexOf(sel.focusNode);
    const caret = at < 0 || !sel.isCollapsed ? -1 : nodes.slice(0, at).reduce((sum, n) => sum + n.length, sel.focusOffset);
    const urls = [];
    for (const m of text.matchAll(URL_RE)) {
      // Cut by formatting (https://x.com/*a*/b): the rest of the URL is unknown, so it is not a link.
      if (m.index + m[0].length === text.length && next?.nodeType === Node.ELEMENT_NODE && !/^W?BR$/.test(next.tagName)) continue;
      let url = m[0];
      // Closing punctuation belongs to the sentence; ")" belongs to the URL only when it is paired there.
      while (/[?!.,:;*_~'\]»”’…]$/.test(url) || (url.endsWith(")") && url.split(")").length > url.split("(").length)) url = url.slice(0, -1);
      const end = m.index + url.length;
      const range = document.createRange();
      range.setStart(...boundary(m.index));
      range.setEnd(...boundary(end));
      urls.push({ url, range, editing: caret > m.index && caret < end });
    }
    return urls;
  }

  function referenceURL(node) {
    const marker = node.querySelector(":scope > .vditor-ir__marker--link"); // "[label]"; absent in the short form [label]
    const label = (marker || node).textContent.slice(1, -1).trim().toLowerCase();
    for (const block of scroller().querySelectorAll("[data-type='link-ref-defs-block']")) {
      for (const def of block.textContent.matchAll(/^\[([^\]]+)\]:\s*(\S+)/gm)) {
        if (def[1].trim().toLowerCase() === label) return def[2];
      }
    }
    return null;
  }

  // By the caret, not by Vditor's "expand" class alone: the class sits on the outermost node (a heading, bold text)
  // and goes away when the window loses the focus. A selection counts only while the link source is shown.
  function isEditing(node) {
    const sel = getSelection();
    if (!node.contains(sel.focusNode) || (!sel.isCollapsed && !node.closest(".vditor-ir__node--expand"))) return false;
    const before = document.createRange();
    before.setStart(node, 0);
    before.setEnd(sel.focusNode, sel.focusOffset);
    const length = before.toString().length;
    return length > 0 && length < node.textContent.length;
  }

  // The link under the mouse: its URL and whether the caret is inside it. Only links that the app opens count.
  function linkAt(e) {
    const link = findLink(e);
    return link && /^(https?|mailto):/i.test(link.url.trim()) ? link : null;
  }
  function findLink(e) {
    const root = scroller();
    if (!root || vditor.getCurrentMode() !== "ir" || !e.target.closest || !root.contains(e.target)) return null;
    const a = e.target.closest("a[href]");
    if (a) return { url: a.getAttribute("href"), editing: false };
    const node = e.target.closest("[data-type='a'], [data-type='link-ref']");
    if (node) {
      const url = node.dataset.type === "a" ? node.querySelector(":scope > .vditor-ir__marker--link")?.textContent : referenceURL(node);
      return url ? { url, editing: isEditing(node) } : null;
    }
    const text = document.caretRangeFromPoint(e.clientX, e.clientY)?.startContainer;
    if (!isText(text) || !root.contains(text)) return null;
    for (const { url, range, editing } of bareURLs(textRun(text))) {
      const hit = Array.from(range.getClientRects()).some((r) =>
        e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom);
      if (hit) return { url, editing };
    }
    return null;
  }

  let pressed = null; // state before the mouse button moved the caret
  document.addEventListener("mousedown", (e) => {
    const sel = getSelection();
    pressed = { x: e.clientX, y: e.clientY, editing: !!linkAt(e)?.editing, range: sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null };
  }, true);
  document.addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest("a[href]")) e.preventDefault();
    const link = linkAt(e);
    if (!link) return;
    // Not `isCollapsed`: a click on selected text arrives before WebKit clears the selection.
    const dragged = !!pressed && Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) > 3;
    const plain = e.detail <= 1 && !e.shiftKey && !e.altKey && !e.ctrlKey && !dragged && !pressed?.editing;
    if (!e.metaKey && !plain) return;
    e.preventDefault();
    e.stopPropagation();
    if (pressed?.range && scroller().contains(pressed.range.startContainer)) {
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(pressed.range);
    }
    post({ type: "openLink", url: link.url.trim() });
  }, true);
  document.addEventListener("mousemove", (e) => {
    const link = e.buttons ? null : linkAt(e);
    document.body.classList.toggle("link-hover", !!link && (e.metaKey || !link.editing));
  }, true);

  let linkTimer = null;
  function markBareURLs() {
    clearTimeout(linkTimer);
    linkTimer = null;
    if (!window.CSS || !CSS.highlights || typeof Highlight !== "function") return;
    CSS.highlights.delete("mdedit-url");
    const root = scroller();
    if (!root || vditor.getCurrentMode() !== "ir") return;
    const highlight = new Highlight();
    highlight.priority = -1; // under the find highlights
    const seen = new Set();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (seen.has(walker.currentNode)) continue;
      const run = textRun(walker.currentNode);
      run.nodes.forEach((n) => seen.add(n));
      for (const { range } of bareURLs(run)) highlight.add(range);
    }
    if (highlight.size) CSS.highlights.set("mdedit-url", highlight);
  }
  function scheduleMarkBareURLs() { clearTimeout(linkTimer); linkTimer = setTimeout(markBareURLs, 200); }

  // Cmd+= / Cmd+- belong to View > Zoom. Stop Vditor seeing them, then let AppKit route them to the menu. Vditor's own Cmd+= / Cmd+-
  // (table: add / delete row; heading: level up / down) move to Opt+Cmd+= / Opt+Cmd+-, re-sent here as
  // the keys Vditor matches. Matched by event.code: with Option, macOS reports event.key as "≠" / "–".
  // Shift+Cmd+= / Shift+Cmd+- (table: add / delete column) are re-sent the same way: the keyboard reports event.key as
  // "+" / "_", Vditor on macOS matches "=" / "-". preventDefault keeps WebKit from passing the key back to AppKit;
  // the app-wide key monitor forwards the physical key codes to this web view before the Zoom menu can see them.
  document.addEventListener("keydown", (e) => {
    const key = e.key.toLowerCase();
    if (e.metaKey && !e.altKey && !e.ctrlKey &&
        ((key === "g") || (key === "e" && !e.shiftKey))) {
      e.stopImmediatePropagation();
      return;
    }
    if (e.isTrusted && e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey &&
        (e.code === "Equal" || e.code === "Minus")) {
      e.stopImmediatePropagation();
      return;
    }
    if (!e.isTrusted || !e.metaKey || e.ctrlKey || e.altKey === e.shiftKey) return;
    if (e.code !== "Equal" && e.code !== "Minus") return;
    e.preventDefault();
    e.stopImmediatePropagation();
    e.target.dispatchEvent(new KeyboardEvent("keydown", {
      key: e.code === "Equal" ? "=" : "-", code: e.code, metaKey: true, shiftKey: e.shiftKey,
      bubbles: true, cancelable: true, composed: true,
    }));
  }, true);

  // Input latency per character: from the keydown event's timestamp (taken when the event was created,
  // so it includes queueing) until the editor has finished handling the resulting input event.
  let pendingKey = null;
  document.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.key.length !== 1) return;
    pendingKey = { stamp: e.timeStamp, seen: performance.now() };
  }, true);
  window.addEventListener("input", () => {
    const k = pendingKey;
    pendingKey = null;
    if (!k) return;
    setTimeout(() => {
      const now = performance.now();
      const ms = now - Math.min(k.stamp, k.seen);
      latencies.push(ms);
      if (latencies.length > 1000) latencies.shift();
      post({ type: "latency", ms: ms, queued: k.seen - k.stamp });
    }, 0);
  });

  document.addEventListener("securitypolicyviolation", (e) => {
    post({ type: "blocked", url: String(e.blockedURI) });
  });
  window.addEventListener("error", (e) => post({ type: "jsError", message: String(e.message) }));

  window.mdeditor = {
    init(opts) { dropSlowCSS(); dark = !!opts.dark; applyBodyTheme(); create(opts.value, opts.mode, 0); },
    setValue(value) {
      if (!vditor) return;
      const r = scrollRatio();
      vditor.setValue(value, true);
      restoreScroll(r);
      post({ type: "ready", baseline: vditor.getValue(), mode: vditor.getCurrentMode() === "sv" ? "source" : "visual" });
    },
    setMode(mode, value, preserveFocus = false) { const r = scrollRatio(); create(value, mode, r, preserveFocus); },
    setTheme(isDark) {
      dark = !!isDark; applyBodyTheme();
      if (vditor) vditor.setTheme(dark ? "dark" : "classic", dark ? "dark" : "light", hljsStyle());
    },
    undo() { if (vditor) vditor.vditor.undo.undo(vditor.vditor); },
    redo() { if (vditor) vditor.vditor.undo.redo(vditor.vditor); },
    find(query, index = 0, generation = 0, shouldScroll = true, selectFallback = false) { nativeFindGeneration = generation; observeFindRoot(); return updateFind(query, index, shouldScroll, selectFallback); },
    findNext(generation = nativeFindGeneration) { nativeFindGeneration = generation; return stepFind(1); },
    findPrevious(generation = nativeFindGeneration) { nativeFindGeneration = generation; return stepFind(-1); },
    clearFind() { findQuery = ""; closeFind(); findIndex = -1; },
    selectionText,
    markBareURLs,
    getValue() { return vditor ? vditor.getValue() : null; },
    get instance() { return vditor; },
    root() { return scroller(); },
    latencies: latencies,
  };
  window.addEventListener("DOMContentLoaded", () => post({ type: "loaded" }));
})();
