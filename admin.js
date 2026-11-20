/* Hi-Fi Portfolio — admin dashboard.
 * Talks only to the existing /api endpoints. Authentication is the server's HttpOnly
 * session cookie; nothing credential-like is ever stored in JavaScript or web storage.
 * Hiding UI is not security: every admin call is re-checked by the server (requireAdmin). */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Mirrors the server-side rules (server/validate.js, routes/upload.js); the server stays authoritative.
  const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp'];
  const AUDIO_EXT = ['mp3', 'ogg', 'wav', 'flac', 'm4a'];
  const MAX_MB = { image: 5, audio: 20 };
  const STREAMING = /(youtube\.com|youtu\.be|spotify\.com|soundcloud\.com|music\.apple\.com|deezer\.com|tidal\.com)/i;
  const LETTERBOXD = /^https:\/\/(www\.)?(letterboxd\.com|boxd\.it)\/\S+$/i;

  const view = $('#view');
  let authed = false;
  let dirty = false;
  let currentHash = '';
  let ignoreNextHash = false;

  /* ---------- API helper ---------- */
  class ApiError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  }

  async function api(method, url, body, isForm = false) {
    const opts = { method, credentials: 'same-origin', cache: 'no-store', headers: {} };
    if (isForm) opts.body = body;
    else if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    let res;
    try { res = await fetch(url, opts); }
    catch { throw new ApiError('Network error — is the server running?', 0); }
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON body */ }
    // 401 on a data call = session expired. Auth endpoints report their own 401s (e.g. wrong password).
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      showLogin('Your session has expired. Please sign in again.');
      throw new ApiError('Not authenticated', 401);
    }
    if (!res.ok) throw new ApiError((data && data.error) || `Request failed (${res.status})`, res.status);
    return data;
  }

  /* ---------- UI helpers ---------- */
  function toast(msg, type = 'ok') {
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'error' ? ' error' : '');
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), type === 'error' ? 8000 : 4000);
  }
  function toastError(e) {
    if (e && e.status === 401) return; // login screen already shown
    toast(e && e.message ? e.message : 'Something went wrong', 'error');
  }
  async function busy(btn, fn) {
    if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
    try { return await fn(); }
    finally { if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); } }
  }
  // Wrap an event handler so failures show a toast instead of an unhandled rejection
  const guard = fn => async (...a) => { try { await fn(...a); } catch (e) { toastError(e); } };

  function confirmDialog({ title, message, confirmText = 'Delete' }) {
    return new Promise(resolve => {
      const d = $('#confirm-dialog');
      $('#confirm-title').textContent = title;
      $('#confirm-msg').textContent = message;
      $('#confirm-ok').textContent = confirmText;
      d.returnValue = '';
      d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true });
      d.showModal();
    });
  }

  const fmtDate = s => {
    if (!s) return '—';
    const str = String(s).trim().replace(' ', 'T');
    const d = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(str) ? str : str + 'Z');
    return isNaN(d) ? s : d.toLocaleString();
  };
  const starText = r => {
    const full = Math.floor(r / 2), half = r % 2 === 1;
    return '★'.repeat(full) + (half ? '½' : '') + '☆'.repeat(5 - full - (half ? 1 : 0));
  };

  /* ---------- Image positioning helpers & reusable editor ---------- */
  const clampNum = (n, min, max) => Math.max(min, Math.min(max, Math.round(Number(n) * 100) / 100));

  function resolvePos(posData, contextKey) {
    const def = { x: 50, y: 50, zoom: 1 };
    if (!posData) return def;
    let obj = posData;
    if (typeof obj === 'string') {
      try { obj = JSON.parse(obj); } catch { return def; }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return def;

    let target = null;
    if ('x' in obj || 'y' in obj || 'zoom' in obj) {
      target = obj;
    } else if (contextKey && obj[contextKey] && typeof obj[contextKey] === 'object') {
      target = obj[contextKey];
    } else {
      const firstKey = Object.keys(obj).find(k => obj[k] && typeof obj[k] === 'object');
      if (firstKey) target = obj[firstKey];
    }
    if (!target) return def;
    const x = Number.isFinite(Number(target.x)) ? clampNum(target.x, 0, 100) : 50;
    const y = Number.isFinite(Number(target.y)) ? clampNum(target.y, 0, 100) : 50;
    const zoom = Number.isFinite(Number(target.zoom)) ? clampNum(target.zoom, 1, 5) : 1;
    return { x, y, zoom };
  }

  function posStyle(posData, contextKey) {
    const { x, y, zoom } = resolvePos(posData, contextKey);
    return `width:100%;height:100%;display:block;object-fit:cover;object-position:${x}% ${y}%;transform-origin:${x}% ${y}%;${zoom > 1 ? `transform:scale(${zoom});` : ''}`;
  }

  const thumb = (src, icon = 'fa-film', label = '', posData = null, contextKey = null) => src
    ? `<img src="${esc(src)}" alt="${esc(label)}" loading="lazy" style="${posStyle(posData, contextKey)}">`
    : `<div class="ph"><i class="fa-solid ${icon}" aria-hidden="true"></i></div>`;

  const IMAGE_CONTEXT_CONFIGS = {
    film_poster: {
      title: 'Position Film Poster',
      multi: true,
      contexts: [
        {
          key: 'card',
          label: 'Film Card (Grid)',
          ratioLabel: '3:4',
          desc: 'Film Reviews grid card · 3:4 aspect ratio (144×192 px)',
          frameW: 210,
          frameH: 280,
          prevW: 84,
          prevH: 112,
          radius: '12px'
        },
        {
          key: 'modal',
          label: 'Review Bubble (Expanded)',
          ratioLabel: '2:3',
          desc: 'Expanded film review bubble · 2:3 aspect ratio (240×360 px)',
          frameW: 200,
          frameH: 300,
          prevW: 76,
          prevH: 114,
          radius: '12px'
        }
      ]
    },
    film_still: {
      title: 'Position Still Image',
      multi: false,
      contexts: [
        {
          key: 'still',
          label: 'Review Still',
          ratioLabel: '16:10',
          desc: 'Film review still frame · 16:10 aspect ratio',
          frameW: 320,
          frameH: 200,
          prevW: 128,
          prevH: 80,
          radius: '6px'
        }
      ]
    },
    project_image: {
      title: 'Position Project Image',
      multi: false,
      contexts: [
        {
          key: 'card',
          label: 'Project Thumbnail',
          ratioLabel: '1:1',
          desc: 'Featured project card thumbnail · 1:1 square (80×80 px)',
          frameW: 240,
          frameH: 240,
          prevW: 80,
          prevH: 80,
          radius: '8px'
        }
      ]
    },
    about_avatar: {
      title: 'Position Profile Avatar',
      multi: false,
      contexts: [
        {
          key: 'avatar',
          label: 'Profile Avatar',
          ratioLabel: '1:1',
          desc: 'About Me profile avatar · 1:1 square (96×96 px)',
          frameW: 240,
          frameH: 240,
          prevW: 96,
          prevH: 96,
          radius: '12px'
        }
      ]
    },
    track_art: {
      title: 'Position Album Artwork',
      multi: true,
      contexts: [
        {
          key: 'player',
          label: 'Turntable Cover',
          ratioLabel: '1:1 Square',
          desc: 'Turntable "Listening to" cover · 1:1 rounded square (68×68 px)',
          frameW: 240,
          frameH: 240,
          prevW: 68,
          prevH: 68,
          radius: '12px'
        },
        {
          key: 'disc',
          label: 'Library Disc',
          ratioLabel: '1:1 Circle',
          desc: 'Music library circular disc thumbnail · 1:1 circle (64×64 px)',
          frameW: 240,
          frameH: 240,
          prevW: 64,
          prevH: 64,
          radius: '50%'
        }
      ]
    }
  };

  function defaultPosForConfig(configKey) {
    const cfg = IMAGE_CONTEXT_CONFIGS[configKey];
    if (!cfg) return { x: 50, y: 50, zoom: 1 };
    if (!cfg.multi) return { x: 50, y: 50, zoom: 1 };
    const out = {};
    cfg.contexts.forEach(c => { out[c.key] = { x: 50, y: 50, zoom: 1 }; });
    return out;
  }

  function normalizePosForConfig(configKey, posData) {
    const cfg = IMAGE_CONTEXT_CONFIGS[configKey];
    if (!cfg) return resolvePos(posData);
    if (!cfg.multi) return resolvePos(posData, cfg.contexts[0].key);
    const out = {};
    cfg.contexts.forEach(c => { out[c.key] = resolvePos(posData, c.key); });
    return out;
  }

  function openPositionEditor({ configKey, src, initialPosition = null, initialContext = null, onLiveChange = null }) {
    const cfg = IMAGE_CONTEXT_CONFIGS[configKey] || IMAGE_CONTEXT_CONFIGS.project_image;
    const dialog = $('#crop-dialog');
    if (!dialog || !src) return Promise.resolve({ applied: false, position: initialPosition });

    const stateMap = {};
    cfg.contexts.forEach(c => {
      stateMap[c.key] = { ...resolvePos(initialPosition, c.key) };
    });

    const exportPosition = () => {
      if (!cfg.multi) return { ...stateMap[cfg.contexts[0].key] };
      const out = {};
      cfg.contexts.forEach(c => { out[c.key] = { ...stateMap[c.key] }; });
      return out;
    };

    const snapshot = JSON.parse(JSON.stringify(exportPosition()));
    let activeCtxKey = (initialContext && stateMap[initialContext]) ? initialContext : cfg.contexts[0].key;
    const activeCtx = () => cfg.contexts.find(c => c.key === activeCtxKey) || cfg.contexts[0];

    const titleEl = $('#crop-title');
    const subEl = $('#crop-sub');
    const tabsEl = $('#crop-tabs');
    const stageEl = $('#crop-stage');
    const frameEl = $('#crop-frame');
    const imgEl = $('#crop-img');
    const zoomInput = $('#crop-zoom');
    const zoomValEl = $('#crop-zoom-val');
    const zoomInBtn = $('#crop-zoom-in');
    const zoomOutBtn = $('#crop-zoom-out');
    const coordsEl = $('#crop-coords');
    const resetBtn = $('#crop-reset');
    const syncBtn = $('#crop-sync');
    const previewsEl = $('#crop-previews');
    const cancelBtn = $('#crop-cancel');
    const closeXBtn = $('#crop-close-x');
    const formEl = $('#crop-form');

    titleEl.textContent = cfg.title;
    syncBtn.hidden = !cfg.multi;

    // Build context tabs if multi-context
    if (cfg.multi) {
      tabsEl.hidden = false;
      tabsEl.innerHTML = cfg.contexts.map(c => `
        <button type="button" role="tab" class="crop-tab" data-ctx-tab="${esc(c.key)}" aria-selected="${c.key === activeCtxKey ? 'true' : 'false'}">
          <span>${esc(c.label)}</span>
          <span class="ctx-ratio">${esc(c.ratioLabel)}</span>
        </button>`).join('');
    } else {
      tabsEl.hidden = true;
      tabsEl.innerHTML = '';
    }

    // Build live preview items
    previewsEl.innerHTML = cfg.contexts.map(c => `
      <div class="crop-preview-item ${c.key === activeCtxKey ? 'is-active' : ''}" data-ctx-preview="${esc(c.key)}">
        <div class="crop-preview-box" style="width:${c.prevW}px;height:${c.prevH}px;border-radius:${c.radius}">
          <img src="${esc(src)}" alt="${esc(c.label)} preview" data-ctx-img="${esc(c.key)}" draggable="false">
        </div>
        <span class="crop-preview-lbl">${esc(c.label)}</span>
        <span class="crop-preview-sub">${esc(c.ratioLabel)}</span>
      </div>`).join('');

    imgEl.src = src;

    function computeMetrics(ctx, zoom) {
      const natW = imgEl.naturalWidth || ctx.frameW;
      const natH = imgEl.naturalHeight || ctx.frameH;
      const W_c = frameEl.clientWidth || ctx.frameW;
      const H_c = frameEl.clientHeight || ctx.frameH;
      const scaleCover = Math.max(W_c / natW, H_c / natH);
      const W_base = natW * scaleCover;
      const H_base = natH * scaleCover;
      const overflowX = Math.max(0, zoom * W_base - W_c);
      const overflowY = Math.max(0, zoom * H_base - H_c);
      return { W_c, H_c, W_base, H_base, overflowX, overflowY };
    }

    function applyCtxLayout() {
      const ctx = activeCtx();
      subEl.textContent = ctx.desc;
      frameEl.style.width = `${ctx.frameW}px`;
      frameEl.style.height = `${ctx.frameH}px`;
      frameEl.style.borderRadius = ctx.radius;
      $$('[data-ctx-tab]', tabsEl).forEach(btn => {
        btn.setAttribute('aria-selected', btn.dataset.ctxTab === activeCtxKey ? 'true' : 'false');
      });
      $$('[data-ctx-preview]', previewsEl).forEach(el => {
        el.classList.toggle('is-active', el.dataset.ctxPreview === activeCtxKey);
      });
      renderStage();
    }

    function renderStage() {
      const cur = stateMap[activeCtxKey];
      imgEl.style.cssText = posStyle(cur);
      zoomInput.value = String(cur.zoom);
      zoomValEl.textContent = `${Math.round(cur.zoom * 100)}%`;
      coordsEl.textContent = `Position: ${Math.round(cur.x)}% · ${Math.round(cur.y)}%`;

      cfg.contexts.forEach(c => {
        const pImg = $(`[data-ctx-img="${c.key}"]`, previewsEl);
        if (pImg) pImg.style.cssText = posStyle(stateMap[c.key]);
      });

      if (typeof onLiveChange === 'function') {
        onLiveChange(exportPosition());
      }
    }

    function setZoom(newZoom) {
      const cur = stateMap[activeCtxKey];
      const oldZoom = cur.zoom;
      const z = clampNum(newZoom, 1, 3);
      if (Math.abs(z - oldZoom) < 0.0001) return;

      const ctx = activeCtx();
      const { W_c, H_c, W_base, H_base, overflowX: oldOvX, overflowY: oldOvY } = computeMetrics(ctx, oldZoom);
      const { overflowX: newOvX, overflowY: newOvY } = computeMetrics(ctx, z);

      if (oldOvX > 1 && newOvX > 1) {
        const pCenter = (0.5 * W_c + (cur.x / 100) * oldOvX) / (oldZoom * W_base);
        cur.x = clampNum(((pCenter * z * W_base - 0.5 * W_c) / newOvX) * 100, 0, 100);
      }
      if (oldOvY > 1 && newOvY > 1) {
        const qCenter = (0.5 * H_c + (cur.y / 100) * oldOvY) / (oldZoom * H_base);
        cur.y = clampNum(((qCenter * z * H_base - 0.5 * H_c) / newOvY) * 100, 0, 100);
      }
      cur.zoom = z;
      renderStage();
    }

    return new Promise(resolve => {
      const ac = new AbortController();
      const sig = { signal: ac.signal };
      let dragState = null;
      let settled = false;

      const finish = applied => {
        if (settled) return;
        settled = true;
        ac.abort();
        frameEl.classList.remove('is-dragging');
        if (dialog.open) dialog.close();
        if (!applied && typeof onLiveChange === 'function') {
          onLiveChange(snapshot);
        }
        resolve({
          applied,
          position: applied ? exportPosition() : snapshot
        });
      };

      imgEl.addEventListener('load', () => renderStage(), sig);

      tabsEl.addEventListener('click', e => {
        const b = e.target.closest('[data-ctx-tab]');
        if (!b || !stateMap[b.dataset.ctxTab]) return;
        activeCtxKey = b.dataset.ctxTab;
        applyCtxLayout();
      }, sig);

      previewsEl.addEventListener('click', e => {
        const item = e.target.closest('[data-ctx-preview]');
        if (!item || !stateMap[item.dataset.ctxPreview]) return;
        activeCtxKey = item.dataset.ctxPreview;
        applyCtxLayout();
      }, sig);

      // Pointer drag inside the frame
      frameEl.addEventListener('pointerdown', e => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        frameEl.focus({ preventScroll: true });
        try { frameEl.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        frameEl.classList.add('is-dragging');
        const cur = stateMap[activeCtxKey];
        dragState = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          origX: cur.x,
          origY: cur.y
        };
      }, sig);

      frameEl.addEventListener('pointermove', e => {
        if (!dragState || e.pointerId !== dragState.pointerId) return;
        e.preventDefault();
        const cur = stateMap[activeCtxKey];
        const dx = e.clientX - dragState.startX;
        const dy = e.clientY - dragState.startY;
        const { W_c, H_c, overflowX, overflowY } = computeMetrics(activeCtx(), cur.zoom);
        const effX = overflowX > 1 ? overflowX : W_c;
        const effY = overflowY > 1 ? overflowY : H_c;
        cur.x = clampNum(dragState.origX - (dx / effX) * 100, 0, 100);
        cur.y = clampNum(dragState.origY - (dy / effY) * 100, 0, 100);
        renderStage();
      }, sig);

      const endDrag = e => {
        if (!dragState || (e && e.pointerId !== undefined && e.pointerId !== dragState.pointerId)) return;
        try { frameEl.releasePointerCapture(dragState.pointerId); } catch { /* ignore */ }
        dragState = null;
        frameEl.classList.remove('is-dragging');
      };
      frameEl.addEventListener('pointerup', endDrag, sig);
      frameEl.addEventListener('pointercancel', endDrag, sig);

      // Mouse wheel zoom over stage
      stageEl.addEventListener('wheel', e => {
        e.preventDefault();
        const delta = -e.deltaY * 0.0018;
        setZoom(stateMap[activeCtxKey].zoom + delta);
      }, { passive: false, signal: ac.signal });

      // Keyboard nudging & zoom when frame is focused
      frameEl.addEventListener('keydown', e => {
        const cur = stateMap[activeCtxKey];
        const step = e.shiftKey ? 5 : 1;
        if (e.key === 'ArrowLeft') { e.preventDefault(); cur.x = clampNum(cur.x - step, 0, 100); renderStage(); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); cur.x = clampNum(cur.x + step, 0, 100); renderStage(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); cur.y = clampNum(cur.y - step, 0, 100); renderStage(); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); cur.y = clampNum(cur.y + step, 0, 100); renderStage(); }
        else if (e.key === '+' || e.key === '=') { e.preventDefault(); setZoom(cur.zoom + 0.1); }
        else if (e.key === '-' || e.key === '_') { e.preventDefault(); setZoom(cur.zoom - 0.1); }
        else if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      }, sig);

      // Slider & +/- controls
      zoomInput.addEventListener('input', e => setZoom(Number(e.target.value)), sig);
      zoomInBtn.addEventListener('click', () => setZoom(stateMap[activeCtxKey].zoom + 0.1), sig);
      zoomOutBtn.addEventListener('click', () => setZoom(stateMap[activeCtxKey].zoom - 0.1), sig);

      // Reset current context
      resetBtn.addEventListener('click', () => {
        stateMap[activeCtxKey] = { x: 50, y: 50, zoom: 1 };
        renderStage();
      }, sig);

      // Sync to other context(s)
      syncBtn.addEventListener('click', () => {
        const cur = stateMap[activeCtxKey];
        cfg.contexts.forEach(c => {
          stateMap[c.key] = { ...cur };
        });
        renderStage();
        toast('Position copied to all display views.');
      }, sig);

      const applyBtn = $('#crop-apply');
      if (applyBtn) {
        applyBtn.addEventListener('click', e => {
          e.preventDefault();
          finish(true);
        }, sig);
      }
      cancelBtn.addEventListener('click', () => finish(false), sig);
      closeXBtn.addEventListener('click', () => finish(false), sig);
      formEl.addEventListener('submit', e => {
        e.preventDefault();
        finish(true);
      }, sig);
      dialog.addEventListener('close', () => finish(false), sig);

      applyCtxLayout();
      dialog.showModal();
      frameEl.focus({ preventScroll: true });
    });
  }

  // Broken image URLs fall back to a neutral placeholder
  document.addEventListener('error', e => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && t.closest('#view')) {
      const ph = document.createElement('div');
      ph.className = 'ph';
      ph.innerHTML = '<i class="fa-solid fa-image-slash" aria-hidden="true"></i><span>Image unavailable</span>';
      t.replaceWith(ph);
    }
  }, true);

  function setDirty(v) { dirty = v; const n = $('#dirty-note'); if (n) n.hidden = !v; }
  window.addEventListener('beforeunload', e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

  function pageHead(title, sub = '', actionsHtml = '') {
    return `<div class="page-head"><div><h1 tabindex="-1">${esc(title)}</h1>${sub ? `<p class="muted">${esc(sub)}</p>` : ''}</div><div class="actions" style="margin:0">${actionsHtml}</div></div>`;
  }
  const loading = () => { view.innerHTML = '<p class="muted" role="status">Loading…</p>'; };
  const focusHeading = () => { const h = $('h1', view); if (h) h.focus({ preventScroll: true }); };

  function renderError(e) {
    if (e && e.status === 401) return;
    view.innerHTML = `${pageHead('Something went wrong')}<div class="alert error" role="alert">${esc(e.message || 'Unexpected error')}</div>
      <div class="actions"><button class="btn" id="retry">Try again</button> <a class="btn" href="#/overview">Back to overview</a></div>`;
    $('#retry').onclick = route;
    focusHeading();
  }

  /* ---------- Upload ---------- */
  async function uploadFile(kind, file) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const allowed = kind === 'audio' ? AUDIO_EXT : IMAGE_EXT;
    if (!allowed.includes(ext)) throw new ApiError(`Unsupported ${kind} file. Allowed: ${allowed.join(', ')}.`, 0);
    if (file.size > MAX_MB[kind] * 1024 * 1024) throw new ApiError(`File is too large (max ${MAX_MB[kind]} MB for ${kind} files).`, 0);
    const fd = new FormData();
    fd.append('file', file);
    return api('POST', `/api/admin/upload/${kind}`, fd, true);
  }

  /* ---------- Auth flow ---------- */
  function showLogin(message = '', type = 'error') {
    authed = false;
    dirty = false;
    $('#boot').hidden = true;
    $('#app-view').hidden = true;
    $('#login-view').hidden = false;
    const box = $('#login-msg');
    box.textContent = message;
    box.hidden = !message;
    box.className = 'alert ' + type;
    $('#login-pass').value = '';
    (message ? $('#login-pass') : $('#login-user')).focus();
  }

  function showApp(username) {
    authed = true;
    $('#boot').hidden = true;
    $('#login-view').hidden = true;
    $('#app-view').hidden = false;
    $('#who').textContent = `Signed in as ${username}`;
  }

  $('#login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const username = $('#login-user').value.trim();
    const password = $('#login-pass').value;
    if (!username || !password) return showLogin('Enter your username and password.', 'error');
    const btn = $('button[type="submit"]', e.target);
    await busy(btn, async () => {
      try {
        const r = await api('POST', '/api/auth/login', { username, password });
        showApp(r.username);
        currentHash = location.hash;
        route();
      } catch (err) {
        showLogin(err.message || 'Login failed');
      }
    });
  });

  $('#logout-btn').addEventListener('click', guard(async () => {
    if (dirty && !window.confirm('You have unsaved changes. Log out anyway?')) return;
    try { await api('POST', '/api/auth/logout'); } catch (e) { if (e.status !== 401) throw e; }
    showLogin('You have been signed out.', 'info');
    view.innerHTML = '';
  }));

  /* ---------- Router ---------- */
  function setActiveNav(name) {
    $$('[data-nav]').forEach(a => {
      if (a.dataset.nav === name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
  }

  async function route() {
    if (!authed) return;
    const [a = 'overview', b] = location.hash.replace(/^#\/?/, '').split('/');
    setActiveNav(a || 'overview');
    setDirty(false);
    try {
      if (!a || a === 'overview') await renderOverview();
      else if (a === 'films' && !b) await renderFilmList();
      else if (a === 'films' && b === 'new') await renderFilmForm(null);
      else if (a === 'films' && Number.isInteger(Number(b)) && Number(b) > 0) await renderFilmForm(Number(b));
      else if (a === 'projects' && !b) await renderProjects();
      else if (a === 'projects' && b === 'new') await renderProjects('new');
      else if (a === 'projects' && Number.isInteger(Number(b)) && Number(b) > 0) await renderProjects(Number(b));
      else if (a === 'music') await renderMusic();
      else if (a === 'about') await renderAbout();
      else if (a === 'settings') await renderSettings();
      else { location.hash = '#/overview'; return; }
      focusHeading();
    } catch (e) { renderError(e); }
  }

  window.addEventListener('hashchange', () => {
    if (ignoreNextHash) { ignoreNextHash = false; return; }
    if (!authed) return;
    if (dirty && !window.confirm('You have unsaved changes. Leave without saving?')) {
      ignoreNextHash = true;
      location.hash = currentHash;
      return;
    }
    dirty = false;
    currentHash = location.hash;
    route();
  });

  /* ---------- Overview ---------- */
  async function renderOverview() {
    loading();
    const [films, projects, tracks, settings] = await Promise.all([
      api('GET', '/api/admin/films'), api('GET', '/api/admin/projects'), api('GET', '/api/tracks'), api('GET', '/api/settings')
    ]);
    const pub = films.filter(f => f.status === 'published').length;
    const pubProjects = projects.filter(p => p.status === 'published').length;
    const cur = tracks.find(t => t.is_current);
    const recent = films.slice(0, 5);
    view.innerHTML = `
      ${pageHead('Overview', 'A quick look at what is on your site.',
        '<a class="btn primary" href="#/films/new"><i class="fa-solid fa-plus" aria-hidden="true"></i> New review</a> <a class="btn" href="#/projects"><i class="fa-solid fa-diagram-project" aria-hidden="true"></i> Projects</a> <a class="btn" href="#/about"><i class="fa-solid fa-user-pen" aria-hidden="true"></i> About Me</a>')}
      <div class="stats">
        <div class="stat"><div class="num">${pub}</div><div class="lbl">Published reviews</div></div>
        <div class="stat"><div class="num">${films.length - pub}</div><div class="lbl">Draft reviews</div></div>
        <div class="stat"><div class="num">${pubProjects}</div><div class="lbl">Published projects</div></div>
        <div class="stat"><div class="num">${tracks.length}</div><div class="lbl">Tracks</div></div>
        <div class="stat"><div class="num text">${cur ? esc(cur.title) : 'None selected'}</div><div class="lbl">Current track</div></div>
        <div class="stat"><div class="num text">${settings.crackle_enabled ? 'On' : 'Off'} · ${Math.round(settings.crackle_volume * 100)}%</div><div class="lbl">Vinyl crackle default</div></div>
      </div>
      <section class="panel"><h2>Recently edited reviews</h2>
        ${recent.length ? `<ul class="list">${recent.map(f => `
          <li><span><a href="#/films/${f.id}">${esc(f.title)}</a> <span class="muted small">${esc(f.year || '')}</span></span>
          <span class="badge ${f.status}">${f.status}</span></li>`).join('')}</ul>`
          : '<p class="muted">No reviews yet. Create your first one.</p>'}
      </section>
      ${!cur ? '<div class="alert info">No current track is selected, so the site will play no music. Add one in <a href="#/music">Music library</a>.</div>' : ''}`;
  }

  /* ---------- Film list ---------- */
  const filmUI = { q: '', status: 'all', genre: 'all', sort: 'updated' };
  let allFilms = [];

  async function renderFilmList() {
    loading();
    allFilms = await api('GET', '/api/admin/films');
    const genres = [...new Set(allFilms.flatMap(f => f.genres))].sort();
    if (filmUI.genre !== 'all' && !genres.includes(filmUI.genre)) filmUI.genre = 'all';
    view.innerHTML = `
      ${pageHead('Film reviews', 'Create, edit, publish and remove reviews.',
        '<a class="btn primary" href="#/films/new"><i class="fa-solid fa-plus" aria-hidden="true"></i> New review</a>')}
      <div class="toolbar" role="search">
        <input type="search" id="f-q" placeholder="Search title, director, cast…" aria-label="Search reviews" value="${esc(filmUI.q)}">
        <select id="f-status" aria-label="Filter by status">
          ${[['all', 'All statuses'], ['published', 'Published'], ['draft', 'Drafts']].map(([v, l]) => `<option value="${v}" ${filmUI.status === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <select id="f-genre" aria-label="Filter by genre">
          <option value="all">All genres</option>
          ${genres.map(g => `<option ${filmUI.genre === g ? 'selected' : ''}>${esc(g)}</option>`).join('')}
        </select>
        <select id="f-sort" aria-label="Sort reviews">
          ${[['updated', 'Recently edited'], ['title', 'Title A–Z'], ['rating', 'Highest rated'], ['year', 'Newest film']].map(([v, l]) => `<option value="${v}" ${filmUI.sort === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </div>
      <p id="f-count" class="muted small" role="status"></p>
      <div id="f-grid" class="cards"></div>`;

    $('#f-q').addEventListener('input', e => { filmUI.q = e.target.value; drawFilmGrid(); });
    $('#f-status').addEventListener('change', e => { filmUI.status = e.target.value; drawFilmGrid(); });
    $('#f-genre').addEventListener('change', e => { filmUI.genre = e.target.value; drawFilmGrid(); });
    $('#f-sort').addEventListener('change', e => { filmUI.sort = e.target.value; drawFilmGrid(); });
    $('#f-grid').addEventListener('click', guard(onFilmGridClick));
    drawFilmGrid();
  }

  function drawFilmGrid() {
    const q = filmUI.q.trim().toLowerCase();
    let list = allFilms.filter(f =>
      (filmUI.status === 'all' || f.status === filmUI.status) &&
      (filmUI.genre === 'all' || f.genres.includes(filmUI.genre)) &&
      (!q || [f.title, f.director, f.cast_members, f.genre].some(x => (x || '').toLowerCase().includes(q))));
    const s = filmUI.sort;
    if (s === 'title') list.sort((a, b) => a.title.localeCompare(b.title));
    else if (s === 'rating') list.sort((a, b) => b.rating - a.rating);
    else if (s === 'year') list.sort((a, b) => (b.year || '').localeCompare(a.year || ''));
    $('#f-count').textContent = `Showing ${list.length} of ${allFilms.length} review${allFilms.length === 1 ? '' : 's'}`;
    const grid = $('#f-grid');
    if (!allFilms.length) {
      grid.innerHTML = '<div class="empty" style="grid-column:1/-1">No reviews yet.<br><br><a class="btn primary" href="#/films/new">Write your first review</a></div>';
    } else if (!list.length) {
      grid.innerHTML = '<div class="empty" style="grid-column:1/-1">No reviews match your filters.</div>';
    } else {
      grid.innerHTML = list.map(filmCard).join('');
    }
  }

  const filmCard = f => `
    <article class="film-card">
      <a class="poster" href="#/films/${f.id}" tabindex="-1" aria-hidden="true">${thumb(f.poster_path, 'fa-film', '', f.poster_position, 'card')}</a>
      <div class="card-body">
        <div class="row between"><span class="badge ${f.status}">${f.status}</span><span class="stars" title="${f.stars} of 5 stars">${starText(f.rating)}</span></div>
        <h3><a href="#/films/${f.id}">${esc(f.title)}</a></h3>
        <p class="muted small">${esc([f.year, f.director].filter(Boolean).join(' · '))}</p>
        <p class="muted small">${esc(f.genres.join(' / '))}</p>
        <div class="actions">
          <a class="btn small" href="#/films/${f.id}">Edit</a>
          <button class="btn small" data-action="${f.status === 'published' ? 'unpublish' : 'publish'}" data-id="${f.id}">${f.status === 'published' ? 'Unpublish' : 'Publish'}</button>
          <button class="btn small danger" data-action="delete" data-id="${f.id}">Delete</button>
        </div>
      </div>
    </article>`;

  async function onFilmGridClick(e) {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const film = allFilms.find(f => f.id === id);
    const action = btn.dataset.action;
    if (action === 'delete') {
      if (!await confirmDialog({ title: 'Delete review?', message: `“${film.title}” and its images will be permanently removed. This cannot be undone.` })) return;
      await busy(btn, () => api('DELETE', `/api/admin/films/${id}`));
      allFilms = allFilms.filter(f => f.id !== id);
      toast('Review deleted.');
    } else {
      const updated = await busy(btn, () => api('POST', `/api/admin/films/${id}/${action}`));
      allFilms = allFilms.map(f => f.id === id ? updated : f);
      toast(action === 'publish' ? 'Review published.' : 'Review moved back to drafts.');
    }
    drawFilmGrid();
  }

  /* ---------- Film form ---------- */
  let ff = null; // working state: { id, status, poster, posterPosition, images, pendingStill }

  async function renderFilmForm(id) {
    loading();
    const film = id ? await api('GET', `/api/admin/films/${id}`) : null;
    const f = film || { title: '', year: '', director: '', genre: '', cast_members: '', rating: 0, teaser: '', review: '', letterboxd_url: '', status: 'draft', metadata: null, poster_path: null, poster_position: null, images: [] };
    if (ff && ff.pendingStill && ff.pendingStill.previewUrl) {
      try { URL.revokeObjectURL(ff.pendingStill.previewUrl); } catch { /* ignore */ }
    }
    ff = {
      id: film ? film.id : null,
      status: f.status,
      poster: f.poster_path || null,
      posterPosition: f.poster_position ? normalizePosForConfig('film_poster', f.poster_position) : null,
      images: f.images || [],
      pendingStill: null
    };
    const meta = f.metadata && typeof f.metadata === 'object' ? Object.entries(f.metadata) : [];

    view.innerHTML = `
      <div class="crumbs"><a href="#/films">← All reviews</a></div>
      ${pageHead(film ? `Edit: ${film.title}` : 'New review',
        film ? `Created ${fmtDate(f.created_at)} · Last edited ${fmtDate(f.updated_at)}` : 'New reviews start as drafts and stay private until you publish them.',
        `<span id="status-badge" class="badge ${ff.status}">${ff.status}</span>`)}
      <form id="film-form" novalidate>
        <div id="form-errors" class="alert error" role="alert" hidden></div>
        ${film ? '' : tmdbPanelHtml()}
        <section class="panel"><h2>Details</h2>
          <div class="grid-2">
            <div class="field"><label for="ff-title">Title *</label><input id="ff-title" maxlength="200" required value="${esc(f.title)}"></div>
            <div class="field"><label for="ff-year">Release year</label><input id="ff-year" inputmode="numeric" maxlength="4" placeholder="1984" value="${esc(f.year || '')}"></div>
            <div class="field"><label for="ff-director">Director</label><input id="ff-director" maxlength="200" value="${esc(f.director || '')}"></div>
            <div class="field"><label for="ff-rating">Rating</label>
              <select id="ff-rating">${Array.from({ length: 11 }, (_, i) => `<option value="${i}" ${i === f.rating ? 'selected' : ''}>${i === 0 ? 'Unrated' : `${i / 2} ★  ${starText(i)}`}</option>`).join('')}</select></div>
            <div class="field"><label for="ff-genre">Genres</label><input id="ff-genre" aria-describedby="ff-genre-h" value="${esc(f.genre || '')}"><p class="hint" id="ff-genre-h">Comma-separated, e.g. Drama, Road movie</p></div>
            <div class="field"><label for="ff-cast">Cast</label><input id="ff-cast" aria-describedby="ff-cast-h" value="${esc(f.cast_members || '')}"><p class="hint" id="ff-cast-h">Comma-separated names</p></div>
          </div>
          <div class="field"><label for="ff-lb">Letterboxd link</label><input id="ff-lb" type="url" placeholder="https://letterboxd.com/film/…" value="${esc(f.letterboxd_url || '')}"></div>
          <div class="field"><label for="ff-teaser">Short teaser</label><textarea id="ff-teaser" rows="2" maxlength="500">${esc(f.teaser || '')}</textarea><p class="hint">Shown on the review card (max 500 characters).</p></div>
          <div class="field"><label for="ff-review">Full review</label><textarea id="ff-review" rows="12" maxlength="20000">${esc(f.review || '')}</textarea></div>
        </section>

        <section class="panel"><h2>Poster</h2>
          <div class="media-row">
            <div class="preview-pair">
              <div class="preview-slot">
                <div class="poster-box" id="poster-box" style="width:120px;height:160px" title="Click to position Film Card view"></div>
                <span class="preview-slot-lbl">Card (3:4)</span>
              </div>
              <div class="preview-slot">
                <div class="poster-box" id="poster-box-modal" style="width:107px;height:160px" title="Click to position Review Bubble view"></div>
                <span class="preview-slot-lbl">Bubble (2:3)</span>
              </div>
            </div>
            <div class="media-ctrl">
              <label class="label" for="poster-file">Upload poster (jpg, png, webp · max ${MAX_MB.image} MB)</label>
              <input type="file" id="poster-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp">
              <div class="actions">
                <button type="button" class="btn small" id="poster-pos"><i class="fa-solid fa-crop-simple" aria-hidden="true"></i> Adjust position</button>
                <button type="button" class="btn small danger" id="poster-remove">Remove poster</button>
              </div>
              <p class="hint">Uploading opens the positioning editor for both the Film Card (3:4) and Expanded Review Bubble (2:3). Save the review to keep changes.</p>
            </div>
          </div>
        </section>

        <section class="panel"><h2>Additional metadata <span class="muted small">(optional)</span></h2>
          <div id="meta-rows"></div>
          <button type="button" class="btn small" id="meta-add"><i class="fa-solid fa-plus" aria-hidden="true"></i> Add field</button>
          <p class="hint">Free-form details such as runtime or where you watched it.</p>
        </section>
      </form>

      <section class="panel" id="stills-panel"><h2>Still images</h2><div id="stills-body"></div></section>

      <div class="sticky-bar">
        <button class="btn primary" type="submit" form="film-form" id="btn-save">Save</button>
        <button class="btn" type="button" id="btn-publish"></button>
        <span id="dirty-note" class="dirty-note" hidden>● Unsaved changes</span>
        <span class="spacer"></span>
        ${film ? '<button class="btn danger" type="button" id="btn-delete">Delete</button>' : ''}
      </div>`;

    metaRows(meta);
    drawPoster();
    drawStills();
    drawPublishBtn();
    if (!film) initTmdb();

    const form = $('#film-form');
    form.addEventListener('input', () => setDirty(true));
    form.addEventListener('change', () => setDirty(true));
    form.addEventListener('submit', e => { e.preventDefault(); guard(() => saveFilm(false))(); });
    $('#btn-publish').addEventListener('click', guard(() => ff.status === 'published' ? unpublishFilm() : saveFilm(true)));
    if (film) $('#btn-delete').addEventListener('click', guard(deleteFilm));

    const editPosterPos = guard(async (initialContext = 'card', isNewUpload = false) => {
      if (!ff.poster) return;
      const wasDirty = dirty;
      const res = await openPositionEditor({
        configKey: 'film_poster',
        src: ff.poster,
        initialPosition: ff.posterPosition || defaultPosForConfig('film_poster'),
        initialContext,
        onLiveChange: pos => { ff.posterPosition = pos; drawPoster(); }
      });
      ff.posterPosition = res.position;
      drawPoster();
      if (res.applied || isNewUpload) {
        if (ff.id) {
          const updated = await api('PUT', `/api/admin/films/${ff.id}`, {
            poster_path: ff.poster,
            poster_position: ff.posterPosition
          });
          ff.poster = updated.poster_path;
          ff.posterPosition = updated.poster_position ? normalizePosForConfig('film_poster', updated.poster_position) : ff.posterPosition;
          drawPoster();
          if (!wasDirty) setDirty(false);
          toast('Poster and position saved.');
        } else {
          setDirty(true);
        }
      }
    });

    $('#poster-file').addEventListener('change', guard(async e => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const r = await uploadFile('image', file);
        ff.poster = r.path;
        ff.posterPosition = defaultPosForConfig('film_poster');
        drawPoster();
        setDirty(true);
        await editPosterPos('card', true);
      } finally { e.target.value = ''; }
    }));
    $('#poster-pos').addEventListener('click', () => editPosterPos('card'));
    $('#poster-box').addEventListener('click', () => { if (ff.poster) editPosterPos('card'); });
    $('#poster-box-modal').addEventListener('click', () => { if (ff.poster) editPosterPos('modal'); });
    $('#poster-remove').addEventListener('click', () => { ff.poster = null; ff.posterPosition = null; drawPoster(); setDirty(true); });
    $('#meta-add').addEventListener('click', () => { addMetaRow('', '', false); setDirty(true); });
    $('#meta-rows').addEventListener('click', e => {
      const b = e.target.closest('[data-meta-remove]');
      if (b) { b.closest('.meta-row').remove(); setDirty(true); }
    });
  }

  /* ---------- Optional TMDB import (new reviews only) ----------
   * Talks to the server's /api/admin/movies endpoints (the TMDB key never reaches the browser).
   * It only fills movie facts; rating, teaser, review and the Letterboxd link are never touched,
   * and nothing is saved until the normal Save button is pressed. */
  const TMDB_IMG = 'https://image.tmdb.org/';

  function tmdbPanelHtml() {
    return `<section class="panel" id="tmdb-panel"><h2>Import from TMDB <span class="muted small">(optional)</span></h2>
          <div class="field tmdb-box">
            <label for="tmdb-q">Search for a movie</label>
            <input id="tmdb-q" type="search" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="tmdb-list" aria-describedby="tmdb-hint" autocomplete="off" spellcheck="false" maxlength="100" placeholder="Start typing a title, e.g. Blade Runner">
            <ul id="tmdb-list" class="tmdb-list" role="listbox" aria-label="TMDB search results" hidden></ul>
            <p class="hint" id="tmdb-hint">Fills the fields below from TMDB. Your rating, teaser, review and Letterboxd link are never touched, and nothing is saved until you press Save.</p>
          </div>
          <div id="tmdb-status" class="alert" role="status" hidden></div>
          <p class="hint">This product uses the TMDB API but is not endorsed or certified by <a href="https://www.themoviedb.org/" target="_blank" rel="noopener">TMDB</a>.</p>
        </section>
`;
  }

  // Copy TMDB data into the existing form fields and Additional metadata rows.
  function applyTmdb(d) {
    const film = d.film || {};
    const filled = [];
    const kept = [];
    const put = (sel, label, v) => { if (v) { $(sel).value = v; filled.push(label); } };
    put('#ff-title', 'title', film.title);
    put('#ff-year', 'year', film.year);
    put('#ff-director', 'director', film.director);
    put('#ff-genre', 'genres', film.genre);
    put('#ff-cast', 'cast', film.cast_members);

    // A poster you uploaded yourself is never replaced by the TMDB one.
    if (film.poster_path) {
      if (!ff.poster || ff.poster.startsWith(TMDB_IMG)) {
        ff.poster = film.poster_path;
        ff.posterPosition = defaultPosForConfig('film_poster');
        drawPoster();
        filled.push('poster');
      } else kept.push('your own poster');
    }

    // Additional metadata: drop rows from an earlier import, then add/update by name (no duplicates).
    const nameOf = row => row.querySelector('input').value.trim();
    const previous = new Set(ff.tmdbMetaKeys || []);
    $$('.meta-row').forEach(row => { if (previous.has(nameOf(row))) row.remove(); });
    const entries = Object.entries(d.metadata || {}).filter(([, v]) => typeof v === 'string' && v.trim());
    entries.forEach(([k, v]) => {
      const existing = $$('.meta-row').find(row => nameOf(row) === k);
      if (existing) { $$('input', existing)[1].value = v; existing.dataset.json = ''; }
      else addMetaRow(k, v, false);
    });
    ff.tmdbMetaKeys = entries.map(([k]) => k);

    setDirty(true);
    return { filled, kept, metaCount: entries.length };
  }

  function initTmdb() {
    const input = $('#tmdb-q');
    const list = $('#tmdb-list');
    const status = $('#tmdb-status');
    const box = input.closest('.tmdb-box');
    let timer = null;
    let seq = 0;          // invalidates responses that arrive after newer input
    let results = [];
    let active = -1;
    let importing = false;

    // Typing in the search box is not a review edit: keep it out of the form's dirty tracking.
    ['input', 'change'].forEach(t => input.addEventListener(t, e => e.stopPropagation()));

    const showStatus = (kind, text) => {
      status.className = `alert ${kind}`;
      status.textContent = text;
      status.hidden = false;
    };
    const hideErrorStatus = () => { if (status.classList.contains('error')) status.hidden = true; };

    function openList(html) {
      list.innerHTML = html;
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
    }
    function closeList() {
      list.hidden = true;
      list.innerHTML = '';
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      active = -1;
    }
    function setActive(i) {
      active = i;
      $$('.tmdb-opt', list).forEach((li, idx) => {
        li.classList.toggle('is-active', idx === i);
        li.setAttribute('aria-selected', idx === i ? 'true' : 'false');
      });
      if (i >= 0) {
        input.setAttribute('aria-activedescendant', `tmdb-opt-${i}`);
        $(`#tmdb-opt-${i}`).scrollIntoView({ block: 'nearest' });
      } else input.removeAttribute('aria-activedescendant');
    }
    function drawResults() {
      if (!results.length) {
        openList('<li class="tmdb-msg" role="presentation">No matches on TMDB. You can still fill the form in manually.</li>');
        return;
      }
      openList(results.map((r, i) => `
        <li id="tmdb-opt-${i}" class="tmdb-opt" role="option" aria-selected="false" data-i="${i}">
          <span class="tmdb-thumb">${r.poster ? `<img src="${esc(r.poster)}" alt="" loading="lazy">` : '<i class="fa-solid fa-film" aria-hidden="true"></i>'}</span>
          <span class="tmdb-txt">
            <span><strong>${esc(r.title)}</strong> <span class="muted">${r.year ? `(${esc(r.year)})` : '(year unknown)'}</span></span>
            ${r.original_title && r.original_title !== r.title ? `<span class="muted small">${esc(r.original_title)}</span>` : ''}
          </span>
        </li>`).join(''));
    }

    async function search(q) {
      const mine = ++seq;
      hideErrorStatus();
      openList('<li class="tmdb-msg" role="presentation">Searching…</li>');
      try {
        const data = await api('GET', `/api/admin/movies/search?q=${encodeURIComponent(q)}`);
        if (mine !== seq || !$('#tmdb-q')) return;
        results = Array.isArray(data.results) ? data.results : [];
        drawResults();
        setActive(-1);
      } catch (e) {
        if (mine !== seq || e.status === 401) return;
        results = [];
        closeList();
        showStatus('error', `${e.message} (The manual form below still works.)`);
      }
    }

    async function choose(r) {
      if (importing || !r) return;
      importing = true;
      clearTimeout(timer);
      seq++;
      closeList();
      $('#tmdb-panel').setAttribute('aria-busy', 'true');
      showStatus('info', `Importing “${r.title}”…`);
      try {
        const d = await api('GET', `/api/admin/movies/${r.id}`);
        if (!$('#tmdb-panel')) return; // navigated away meanwhile
        const out = applyTmdb(d);
        const f = d.film || {};
        input.value = f.title ? `${f.title}${f.year ? ` (${f.year})` : ''}` : r.title;
        results = [];
        showStatus('info',
          `✓ Imported “${f.title || r.title}”${f.year ? ` (${f.year})` : ''} from TMDB: filled ${out.filled.join(', ') || 'no fields'}` +
          ` and ${out.metaCount} additional metadata ${out.metaCount === 1 ? 'entry' : 'entries'}.` +
          (out.kept.length ? ` Kept ${out.kept.join(' and ')}.` : '') +
          ' Review and edit everything below, then press Save — nothing has been saved yet.');
      } catch (e) {
        if (e.status === 401) return;
        showStatus('error', `Import failed: ${e.message} Nothing in the form was changed.`);
      } finally {
        importing = false;
        const p = $('#tmdb-panel');
        if (p) p.removeAttribute('aria-busy');
      }
    }

    input.addEventListener('input', () => {
      clearTimeout(timer);
      seq++;
      const q = input.value.trim().replace(/\s+/g, ' ');
      if (q.length < 2) { results = []; closeList(); hideErrorStatus(); return; }
      timer = setTimeout(() => search(q), 300); // debounce
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault(); // Enter must never submit (save) the review form
        if (!list.hidden && active >= 0) choose(results[active]);
        else if (input.value.trim().length >= 2) { clearTimeout(timer); search(input.value.trim().replace(/\s+/g, ' ')); }
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!results.length) return;
        e.preventDefault();
        if (list.hidden) drawResults();
        const n = results.length;
        setActive(e.key === 'ArrowDown' ? (active + 1) % n : (active <= 0 ? n - 1 : active - 1));
      } else if (e.key === 'Escape' && !list.hidden) {
        e.preventDefault();
        closeList();
      }
    });
    input.addEventListener('focus', () => {
      if (results.length && input.value.trim().length >= 2 && list.hidden) { drawResults(); setActive(-1); }
    });
    list.addEventListener('mousedown', e => e.preventDefault()); // keep focus in the input
    list.addEventListener('click', e => {
      const li = e.target.closest('.tmdb-opt');
      if (li) choose(results[Number(li.dataset.i)]);
    });
    box.addEventListener('focusout', e => { if (!box.contains(e.relatedTarget)) closeList(); });
  }

  function drawPoster() {
    const cardBox = $('#poster-box');
    const modalBox = $('#poster-box-modal');
    if (cardBox) {
      cardBox.innerHTML = thumb(ff.poster, 'fa-film', 'Poster card preview', ff.posterPosition, 'card');
      cardBox.classList.toggle('is-clickable', !!ff.poster);
    }
    if (modalBox) {
      modalBox.innerHTML = thumb(ff.poster, 'fa-film', 'Poster bubble preview', ff.posterPosition, 'modal');
      modalBox.classList.toggle('is-clickable', !!ff.poster);
    }
    if ($('#poster-pos')) $('#poster-pos').hidden = !ff.poster;
    if ($('#poster-remove')) $('#poster-remove').hidden = !ff.poster;
  }
  function drawPublishBtn() {
    const b = $('#btn-publish');
    b.textContent = ff.status === 'published' ? 'Unpublish (back to draft)' : 'Save & publish';
    const badge = $('#status-badge');
    badge.className = `badge ${ff.status}`; badge.textContent = ff.status;
  }

  function metaRows(entries) {
    $('#meta-rows').innerHTML = '';
    entries.forEach(([k, v]) => addMetaRow(k, typeof v === 'string' ? v : JSON.stringify(v), typeof v !== 'string'));
  }
  function addMetaRow(k, v, isJson) {
    const row = document.createElement('div');
    row.className = 'meta-row';
    row.dataset.json = isJson ? '1' : '';
    row.innerHTML = `<input aria-label="Field name" placeholder="Name (e.g. runtime)" maxlength="60" value="${esc(k)}">
      <input aria-label="Field value" placeholder="Value" maxlength="1500" value="${esc(v)}">
      <button type="button" class="btn small danger" data-meta-remove aria-label="Remove field">Remove</button>`;
    $('#meta-rows').appendChild(row);
  }

  function collectFilm() {
    const val = id => $(id).value.trim();
    const meta = {};
    const metaErrors = [];
    $$('.meta-row').forEach(row => {
      const [kEl, vEl] = $$('input', row);
      const k = kEl.value.trim(), v = vEl.value.trim();
      if (!k && !v) return;
      if (!k) return metaErrors.push('Every additional metadata value needs a name.');
      if (k in meta) return metaErrors.push(`Metadata name “${k}” is used twice.`);
      if (row.dataset.json) { try { meta[k] = JSON.parse(v); return; } catch { /* keep as text */ } }
      meta[k] = v;
    });
    return {
      metaErrors,
      data: {
        title: val('#ff-title'),
        year: val('#ff-year') || null,
        director: val('#ff-director') || null,
        genre: val('#ff-genre') || null,
        cast_members: val('#ff-cast') || null,
        rating: Number($('#ff-rating').value),
        teaser: val('#ff-teaser') || null,
        review: val('#ff-review') || null,
        letterboxd_url: val('#ff-lb') || null,
        poster_path: ff.poster,
        poster_position: ff.poster ? (ff.posterPosition || defaultPosForConfig('film_poster')) : null,
        metadata: Object.keys(meta).length ? meta : null
      }
    };
  }

  function validateFilm({ data, metaErrors }) {
    const errs = [...metaErrors];
    if (!data.title) errs.push('Title is required.');
    if (data.year && (!/^\d{4}$/.test(data.year) || +data.year < 1870 || +data.year > 2100)) errs.push('Release year must be a 4-digit year (1870–2100).');
    if (data.letterboxd_url && !LETTERBOXD.test(data.letterboxd_url)) errs.push('Letterboxd link must start with https://letterboxd.com/ or https://boxd.it/.');
    if (data.teaser && data.teaser.length > 500) errs.push('Teaser is limited to 500 characters.');
    return errs;
  }
  function showFormErrors(errs) {
    const box = $('#form-errors');
    if (!errs.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.innerHTML = `Please fix the following:<ul>${errs.map(e => `<li>${esc(e)}</li>`).join('')}</ul>`;
    box.hidden = false;
    box.scrollIntoView({ block: 'center' });
  }

  async function saveFilm(publish) {
    const collected = collectFilm();
    const errs = validateFilm(collected);
    showFormErrors(errs);
    if (errs.length) return;
    const btns = [$('#btn-save'), $('#btn-publish')];
    btns.forEach(b => b.disabled = true);
    try {
      const wasNew = !ff.id;
      let saved;
      try {
        saved = wasNew ? await api('POST', '/api/admin/films', collected.data)
          : await api('PUT', `/api/admin/films/${ff.id}`, collected.data);
      } catch (e) {
        if (e.status !== 401) showFormErrors([e.message]);
        throw e;
      }
      ff.id = saved.id;
      if (ff.pendingStill && ff.pendingStill.file) {
        try {
          const up = await uploadFile('image', ff.pendingStill.file);
          const capEl = $('#still-cap');
          const im = await api('POST', `/api/admin/films/${saved.id}/images`, {
            image_path: up.path,
            image_position: ff.pendingStill.position || defaultPosForConfig('film_still'),
            caption: (capEl && capEl.value.trim()) || null,
            sort_order: Array.isArray(ff.images) ? ff.images.length : 0
          });
          if (Array.isArray(ff.images)) ff.images.push(im);
          if (ff.pendingStill.previewUrl) {
            try { URL.revokeObjectURL(ff.pendingStill.previewUrl); } catch { /* ignore */ }
          }
          ff.pendingStill = null;
        } catch (stillErr) {
          toastError(stillErr);
        }
      }
      if (publish) {
        try { saved = await api('POST', `/api/admin/films/${saved.id}/publish`); toast('Review saved and published.'); }
        catch (e) { toastError(new ApiError(`Saved, but publishing failed: ${e.message}`, e.status)); }
      } else {
        toast(wasNew ? 'Draft created.' : 'Review saved.');
      }
      setDirty(false);
      if (wasNew) { currentHash = `#/films/${saved.id}`; location.hash = currentHash; }
      else await renderFilmForm(saved.id);
    } finally { btns.forEach(b => { b.disabled = false; }); }
  }

  async function unpublishFilm() {
    if (!await confirmDialog({ title: 'Unpublish review?', message: 'It will disappear from the public site and become a draft. Unsaved edits on this page are not saved by this action.', confirmText: 'Unpublish' })) return;
    const r = await busy($('#btn-publish'), () => api('POST', `/api/admin/films/${ff.id}/unpublish`));
    ff.status = r.status; drawPublishBtn(); toast('Review moved back to drafts.');
  }

  async function deleteFilm() {
    const title = $('#ff-title').value || 'this review';
    if (!await confirmDialog({ title: 'Delete review?', message: `“${title}” and its still images will be permanently removed. This cannot be undone.` })) return;
    await busy($('#btn-delete'), () => api('DELETE', `/api/admin/films/${ff.id}`));
    setDirty(false); toast('Review deleted.');
    currentHash = '#/films'; location.hash = '#/films';
  }

  /* ---------- Stills (immediate actions, independent of the form's Save) ---------- */
  function drawPendingStill() {
    const wrap = $('#still-pending-wrap');
    if (!wrap) return;
    const ps = ff && ff.pendingStill;
    if (!ps || !ps.previewUrl) {
      wrap.hidden = true;
      wrap.innerHTML = '';
      return;
    }
    wrap.hidden = false;
    wrap.innerHTML = `
      <div class="pending-still-thumb is-clickable" id="still-pending-thumb" title="Click to adjust still position">
        <img src="${esc(ps.previewUrl)}" alt="Selected still preview" style="${posStyle(ps.position, 'still')}">
      </div>
      <div style="flex:1;min-width:160px">
        <div class="small"><strong>${esc(ps.file.name)}</strong> <span class="muted">ready to upload</span></div>
        <div class="actions" style="margin-top:.4rem">
          <button type="button" class="btn small" id="still-pending-pos"><i class="fa-solid fa-crop-simple" aria-hidden="true"></i> Adjust position</button>
        </div>
      </div>`;
    const openPendingEditor = guard(async () => {
      if (!ff.pendingStill) return;
      const res = await openPositionEditor({
        configKey: 'film_still',
        src: ff.pendingStill.previewUrl,
        initialPosition: ff.pendingStill.position,
        onLiveChange: pos => {
          if (ff.pendingStill) {
            ff.pendingStill.position = pos;
            const img = $('#still-pending-thumb img');
            if (img) img.style.cssText = posStyle(pos, 'still');
          }
        }
      });
      if (ff.pendingStill) {
        ff.pendingStill.position = res.position;
        drawPendingStill();
      }
    });
    $('#still-pending-pos').addEventListener('click', openPendingEditor);
    $('#still-pending-thumb').addEventListener('click', openPendingEditor);
  }

  function drawStills() {
    const body = $('#stills-body');
    if (!ff.id) {
      body.innerHTML = '<p class="muted">Save the review first, then you can add still images.</p>';
      return;
    }
    body.innerHTML = `
      ${ff.images.length ? `<div class="stills">${ff.images.map(im => `
        <figure class="still" style="margin:0">
          <div class="thumb is-clickable" data-still-pos="${im.id}" title="Click to adjust position">${thumb(im.image_path, 'fa-image', im.caption || 'Still image', im.image_position, 'still')}</div>
          <p>${esc(im.caption || 'No caption')}</p>
          <div class="still-actions">
            <button type="button" class="btn small" data-still-pos="${im.id}"><i class="fa-solid fa-crop-simple" aria-hidden="true"></i> Position</button>
            <button type="button" class="btn small danger" data-still="${im.id}">Remove</button>
          </div>
        </figure>`).join('')}</div>` : '<p class="muted">No still images yet.</p>'}
      <div class="grid-2">
        <div class="field"><label for="still-file">Add still (jpg, png, webp · max ${MAX_MB.image} MB)</label><input type="file" id="still-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"></div>
        <div class="field"><label for="still-cap">Caption (optional)</label><input id="still-cap" maxlength="200"></div>
      </div>
      <div id="still-pending-wrap" class="pending-still-bar" hidden></div>
      <button type="button" class="btn" id="still-add">Upload still</button>
      <p class="hint">Selecting an image lets you position it before uploading. Stills are added or removed immediately — you don't need to press Save.</p>`;

    drawPendingStill();

    $('#still-file').addEventListener('change', guard(async e => {
      const file = e.target.files[0];
      if (!file) return;
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      if (!IMAGE_EXT.includes(ext)) {
        e.target.value = '';
        throw new ApiError(`Unsupported image file. Allowed: ${IMAGE_EXT.join(', ')}.`, 0);
      }
      if (file.size > MAX_MB.image * 1024 * 1024) {
        e.target.value = '';
        throw new ApiError(`File is too large (max ${MAX_MB.image} MB for image files).`, 0);
      }
      if (ff.pendingStill && ff.pendingStill.previewUrl) {
        try { URL.revokeObjectURL(ff.pendingStill.previewUrl); } catch { /* ignore */ }
      }
      const previewUrl = URL.createObjectURL(file);
      ff.pendingStill = { file, previewUrl, position: defaultPosForConfig('film_still') };
      drawPendingStill();
      const res = await openPositionEditor({
        configKey: 'film_still',
        src: previewUrl,
        initialPosition: ff.pendingStill.position,
        onLiveChange: pos => {
          if (ff.pendingStill) {
            ff.pendingStill.position = pos;
            const img = $('#still-pending-thumb img');
            if (img) img.style.cssText = posStyle(pos, 'still');
          }
        }
      });
      if (ff.pendingStill) {
        ff.pendingStill.position = res.position;
        drawPendingStill();
      }
    }));

    $('#still-add').addEventListener('click', guard(async e => {
      const file = (ff.pendingStill && ff.pendingStill.file) || $('#still-file').files[0];
      if (!file) throw new ApiError('Choose an image file first.', 0);
      const pos = ff.pendingStill ? ff.pendingStill.position : defaultPosForConfig('film_still');
      await busy(e.currentTarget, async () => {
        const up = await uploadFile('image', file);
        const im = await api('POST', `/api/admin/films/${ff.id}/images`, {
          image_path: up.path,
          image_position: pos,
          caption: $('#still-cap').value.trim() || null,
          sort_order: ff.images.length
        });
        ff.images.push(im);
      });
      if (ff.pendingStill && ff.pendingStill.previewUrl) {
        try { URL.revokeObjectURL(ff.pendingStill.previewUrl); } catch { /* ignore */ }
      }
      ff.pendingStill = null;
      toast('Still added.'); drawStills();
    }));

    body.querySelectorAll('[data-still-pos]').forEach(el => el.addEventListener('click', guard(async () => {
      const im = ff.images.find(i => String(i.id) === el.dataset.stillPos);
      if (!im) return;
      const res = await openPositionEditor({
        configKey: 'film_still',
        src: im.image_path,
        initialPosition: im.image_position || defaultPosForConfig('film_still'),
        onLiveChange: pos => {
          const thumbImg = body.querySelector(`.thumb[data-still-pos="${im.id}"] img`);
          if (thumbImg) thumbImg.style.cssText = posStyle(pos, 'still');
        }
      });
      if (!res.applied) {
        drawStills();
        return;
      }
      const updated = await api('PUT', `/api/admin/films/images/${im.id}`, {
        image_position: res.position
      });
      im.image_position = updated.image_position;
      toast('Still position saved.');
      drawStills();
    })));

    body.querySelectorAll('[data-still]').forEach(b => b.addEventListener('click', guard(async () => {
      if (!await confirmDialog({ title: 'Remove still?', message: 'This image will be detached from the review.', confirmText: 'Remove' })) return;
      await api('DELETE', `/api/admin/films/images/${b.dataset.still}`);
      ff.images = ff.images.filter(i => String(i.id) !== b.dataset.still);
      toast('Still removed.'); drawStills();
    })));
  }

  /* ---------- Music ---------- */
  let tracks = [];
  let tf = null; // track form state: { id, art, audioOpen }

  async function renderMusic() {
    loading();
    tracks = await api('GET', '/api/tracks');
    tf = null;
    view.innerHTML = `
      ${pageHead('Music library', 'Tracks the turntable can play. The selected track is what visitors hear.',
        '<button class="btn primary" id="track-new"><i class="fa-solid fa-plus" aria-hidden="true"></i> Add track</button>')}
      <div class="alert info"><strong>Playable sources only.</strong> Upload an audio file (mp3, ogg, wav, flac, m4a · max ${MAX_MB.audio} MB) or give a direct https link to such a file.
        YouTube, Spotify and SoundCloud page links are not audio files and are rejected. Only publish music you have the rights to share.</div>
      <div id="track-form-wrap"></div>
      <div id="track-list"></div>`;
    $('#track-new').addEventListener('click', () => openTrackForm(null));
    $('#track-list').addEventListener('click', guard(onTrackListClick));
    drawTracks();
  }

  function drawTracks() {
    const el = $('#track-list');
    if (!tracks.length) { el.innerHTML = '<div class="empty">No tracks yet. Add your first track to give the turntable something to play.</div>'; return; }
    el.innerHTML = tracks.map(t => `
      <article class="track ${t.is_current ? 'is-current' : ''}">
        <div class="thumb">${thumb(t.album_art_path, 'fa-compact-disc', t.album ? `${t.album} artwork` : '', t.album_art_position, 'disc')}</div>
        <div class="info">
          <h3>${esc(t.title)} ${t.is_current ? '<span class="badge current">Current</span>' : ''}</h3>
          <p class="muted small">${esc([t.artist, t.album].filter(Boolean).join(' — ') || 'Unknown artist')}${t.audio_format ? ` · ${esc(t.audio_format.toUpperCase())}` : ''}</p>
        </div>
        <audio controls preload="none" src="${esc(t.audio_path || '')}" aria-label="Preview ${esc(t.title)}"></audio>
        <div class="actions">
          ${t.is_current ? '' : `<button class="btn small" data-act="current" data-id="${t.id}">Set as current</button>`}
          <button class="btn small" data-act="edit" data-id="${t.id}">Edit</button>
          <button class="btn small danger" data-act="delete" data-id="${t.id}">Delete</button>
        </div>
      </article>`).join('');
  }

  async function onTrackListClick(e) {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const id = Number(b.dataset.id), t = tracks.find(x => x.id === id);
    if (b.dataset.act === 'edit') return openTrackForm(t);
    if (b.dataset.act === 'current') {
      await busy(b, () => api('PUT', `/api/admin/tracks/${id}/set-current`));
      toast(`“${t.title}” is now the current track.`);
    } else if (b.dataset.act === 'delete') {
      const msg = t.is_current ? `“${t.title}” is the current track — no music will play until you select another. Delete it permanently?` : `“${t.title}” will be permanently removed.`;
      if (!await confirmDialog({ title: 'Delete track?', message: msg })) return;
      await busy(b, () => api('DELETE', `/api/admin/tracks/${id}`));
      toast('Track deleted.');
    }
    tracks = await api('GET', '/api/tracks');
    drawTracks();
  }

  function closeTrackForm(force = false) {
    if (!force && dirty && !window.confirm('Discard your unsaved track changes?')) return false;
    $('#track-form-wrap').innerHTML = ''; tf = null; setDirty(false); return true;
  }

  function openTrackForm(t) {
    if (tf && !closeTrackForm()) return;
    tf = {
      id: t ? t.id : null,
      art: t ? t.album_art_path : null,
      artPosition: t ? (t.album_art_position ? normalizePosForConfig('track_art', t.album_art_position) : null) : null
    };
    $('#track-form-wrap').innerHTML = `
      <form id="track-form" class="panel" novalidate aria-labelledby="tf-h">
        <h2 id="tf-h">${t ? 'Edit track' : 'Add track'}</h2>
        <div id="tf-errors" class="alert error" role="alert" hidden></div>
        <div class="grid-2">
          <div class="field"><label for="tf-title">Title *</label><input id="tf-title" maxlength="200" required value="${esc(t ? t.title : '')}"></div>
          <div class="field"><label for="tf-artist">Artist</label><input id="tf-artist" maxlength="200" value="${esc(t ? t.artist || '' : '')}"></div>
          <div class="field"><label for="tf-album">Album</label><input id="tf-album" maxlength="200" value="${esc(t ? t.album || '' : '')}"></div>
        </div>
        <div class="field"><label for="tf-audio">Audio source *</label>
          <input id="tf-audio" aria-describedby="tf-audio-h" placeholder="Upload a file below, or paste a direct https link to an .mp3/.ogg/.wav/.flac/.m4a file" value="${esc(t ? t.audio_path || '' : '')}">
          <p class="hint" id="tf-audio-h">Uploaded files appear here as /uploads/audio/…</p>
          <input type="file" id="tf-audio-file" accept=".mp3,.ogg,.wav,.flac,.m4a,audio/*" style="margin-top:.4rem" aria-label="Upload audio file">
          <div id="tf-audio-prev" style="margin-top:.5rem"></div></div>
        <div class="field"><span class="label">Album artwork</span>
          <div class="media-row">
            <div class="preview-pair">
              <div class="preview-slot">
                <div class="poster-box" id="tf-art-player-box" style="width:96px;height:96px;border-radius:10px" title="Turntable cover preview (1:1)"></div>
                <span class="preview-slot-label">Player cover</span>
              </div>
              <div class="preview-slot">
                <div class="poster-box" id="tf-art-box" style="width:96px;height:96px;border-radius:50%" title="Disc thumbnail preview (circle)"></div>
                <span class="preview-slot-label">Disc thumb</span>
              </div>
            </div>
            <div class="media-ctrl"><input type="file" id="tf-art-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" aria-label="Upload artwork">
              <div class="actions">
                <button type="button" class="btn small" id="tf-art-pos">Adjust position</button>
                <button type="button" class="btn small danger" id="tf-art-remove">Remove artwork</button>
              </div></div></div></div>
        <div class="actions"><button class="btn primary" type="submit">${t ? 'Save track' : 'Add track'}</button>
          <button class="btn" type="button" id="tf-cancel">Cancel</button><span id="dirty-note" class="dirty-note" hidden>● Unsaved changes</span></div>
      </form>`;
    const form = $('#track-form');
    drawTrackArt(); drawAudioPreview();
    form.addEventListener('input', () => setDirty(true));
    form.addEventListener('submit', e => { e.preventDefault(); guard(saveTrack)(); });
    $('#tf-cancel').addEventListener('click', () => closeTrackForm());
    $('#tf-audio').addEventListener('input', drawAudioPreview);
    $('#tf-audio-file').addEventListener('change', guard(async e => {
      const file = e.target.files[0]; if (!file) return;
      try {
        const r = await uploadFile('audio', file);
        $('#tf-audio').value = r.path; drawAudioPreview(); setDirty(true); toast('Audio uploaded — save the track to keep it.');
      } finally { e.target.value = ''; }
    }));

    async function editTrackArtPos(startCtx = 'player', isNewUpload = false) {
      if (!tf.art) return;
      const wasDirty = dirty;
      const res = await openPositionEditor({
        configKey: 'track_art',
        src: tf.art,
        initialPosition: tf.artPosition || defaultPosForConfig('track_art'),
        initialContext: typeof startCtx === 'string' ? startCtx : 'player',
        onLiveChange: pos => { tf.artPosition = pos; drawTrackArt(); }
      });
      tf.artPosition = res.position;
      drawTrackArt();
      if (res.applied || isNewUpload === true) {
        if (tf.id) {
          const updated = await api('PUT', `/api/admin/tracks/${tf.id}`, {
            album_art_path: tf.art,
            album_art_position: tf.artPosition
          });
          tf.art = updated.album_art_path;
          tf.artPosition = updated.album_art_position ? normalizePosForConfig('track_art', updated.album_art_position) : tf.artPosition;
          drawTrackArt();
          tracks = await api('GET', '/api/tracks');
          drawTracks();
          if (!wasDirty) setDirty(false);
          toast('Artwork and position saved.');
        } else {
          setDirty(true);
        }
      }
    }

    $('#tf-art-file').addEventListener('change', guard(async e => {
      const file = e.target.files[0]; if (!file) return;
      try {
        const r = await uploadFile('image', file);
        tf.art = r.path;
        tf.artPosition = defaultPosForConfig('track_art');
        drawTrackArt();
        setDirty(true);
        await editTrackArtPos('player', true);
      }
      finally { e.target.value = ''; }
    }));
    $('#tf-art-pos').addEventListener('click', guard(() => editTrackArtPos('player')));
    $('#tf-art-player-box').addEventListener('click', guard(() => { if (tf.art) editTrackArtPos('player'); }));
    $('#tf-art-box').addEventListener('click', guard(() => { if (tf.art) editTrackArtPos('disc'); }));
    $('#tf-art-remove').addEventListener('click', () => { tf.art = null; tf.artPosition = null; drawTrackArt(); setDirty(true); });
    $('#tf-title').focus();
  }

  function drawTrackArt() {
    const playerBox = $('#tf-art-player-box');
    const discBox = $('#tf-art-box');
    if (playerBox) {
      playerBox.innerHTML = thumb(tf.art, 'fa-compact-disc', 'Player cover preview', tf.artPosition, 'player');
      playerBox.classList.toggle('is-clickable', !!tf.art);
    }
    if (discBox) {
      discBox.innerHTML = thumb(tf.art, 'fa-compact-disc', 'Artwork preview', tf.artPosition, 'disc');
      discBox.classList.toggle('is-clickable', !!tf.art);
    }
    const posBtn = $('#tf-art-pos');
    if (posBtn) posBtn.hidden = !tf.art;
    $('#tf-art-remove').hidden = !tf.art;
  }
  function drawAudioPreview() {
    const v = $('#tf-audio').value.trim();
    $('#tf-audio-prev').innerHTML = v && !audioError(v) ? `<audio controls preload="none" src="${esc(v)}" aria-label="Audio preview"></audio>` : '';
  }

  // Returns an error message, or '' if the audio source looks acceptable
  function audioError(v) {
    if (!v) return 'An audio source is required.';
    if (/^\/uploads\/audio\/[a-f0-9]{16}\.[a-z0-9]{2,5}$/.test(v)) return '';
    if (!/^https:\/\/[^\s"'<>]+$/i.test(v)) return 'Audio source must be an uploaded file or an https:// link.';
    if (STREAMING.test(v)) return 'Streaming page links (YouTube, Spotify, SoundCloud…) are not playable audio files. Upload a file or link directly to an audio file.';
    let ext = '';
    try { ext = new URL(v).pathname.split('.').pop().toLowerCase(); } catch { return 'That link is not a valid URL.'; }
    return AUDIO_EXT.includes(ext) ? '' : `The link must point to an audio file (${AUDIO_EXT.join(', ')}).`;
  }

  async function saveTrack() {
    const v = id => $(id).value.trim();
    const data = {
      title: v('#tf-title'),
      artist: v('#tf-artist') || null,
      album: v('#tf-album') || null,
      audio_path: v('#tf-audio'),
      album_art_path: tf.art,
      album_art_position: tf.art ? (tf.artPosition || defaultPosForConfig('track_art')) : null
    };
    const errs = [];
    if (!data.title) errs.push('Title is required.');
    const ae = audioError(data.audio_path); if (ae) errs.push(ae);
    const box = $('#tf-errors');
    box.hidden = !errs.length;
    box.innerHTML = errs.length ? `<ul>${errs.map(e => `<li>${esc(e)}</li>`).join('')}</ul>` : '';
    if (errs.length) return;
    const btn = $('#track-form button[type="submit"]');
    try {
      await busy(btn, () => tf.id ? api('PUT', `/api/admin/tracks/${tf.id}`, data) : api('POST', '/api/admin/tracks', data));
    } catch (e) { if (e.status !== 401) { box.hidden = false; box.innerHTML = esc(e.message); } throw e; }
    toast(tf.id ? 'Track saved.' : 'Track added.');
    closeTrackForm(true);
    tracks = await api('GET', '/api/tracks');
    drawTracks();
  }

  /* ---------- Projects ---------- */
  let projects = [];
  let pf = null; // project form state: { id, image, imagePosition }

  async function renderProjects(openTarget = null) {
    loading();
    projects = await api('GET', '/api/admin/projects');
    pf = null;
    view.innerHTML = `
      ${pageHead('Projects', 'Create, edit, publish and remove featured portfolio projects.',
        '<button class="btn primary" id="project-new"><i class="fa-solid fa-plus" aria-hidden="true"></i> Add project</button>')}
      <div id="project-form-wrap"></div>
      <div id="project-list"></div>`;
    $('#project-new').addEventListener('click', () => openProjectForm(null));
    $('#project-list').addEventListener('click', guard(onProjectListClick));
    drawProjects();
    if (openTarget === 'new') openProjectForm(null);
    else if (typeof openTarget === 'number') {
      const found = projects.find(x => x.id === openTarget);
      if (found) openProjectForm(found);
    }
  }

  function getLinkIconClass(title, url, explicitIcon) {
    if (explicitIcon && typeof explicitIcon === 'string' && explicitIcon.trim()) {
      return explicitIcon.trim();
    }
    const t = (title || '').toLowerCase();
    const u = (url || '').toLowerCase();
    if (t.includes('github') || u.includes('github.com')) return 'fa-brands fa-github';
    if (t.includes('gitlab') || u.includes('gitlab.com')) return 'fa-brands fa-gitlab';
    if (t.includes('bitbucket') || u.includes('bitbucket.org')) return 'fa-brands fa-bitbucket';
    if (t.includes('itch.io') || t.includes('itch') || u.includes('itch.io')) return 'fa-brands fa-itch-io';
    if (t.includes('youtube') || u.includes('youtube.com') || u.includes('youtu.be')) return 'fa-brands fa-youtube';
    if (t.includes('instagram') || u.includes('instagram.com')) return 'fa-brands fa-instagram';
    if (t.includes('steam') || u.includes('steampowered.com') || u.includes('steamcommunity.com')) return 'fa-brands fa-steam';
    if (t.includes('twitter') || t.includes('x.com') || u.includes('twitter.com') || u.includes('x.com')) return 'fa-brands fa-x-twitter';
    if (t.includes('linkedin') || u.includes('linkedin.com')) return 'fa-brands fa-linkedin';
    if (t.includes('doc') || u.includes('docs.google.com') || t.includes('pdf') || t.includes('paper')) return 'fa-solid fa-file-lines';
    if (t.includes('code') || t.includes('repo') || t.includes('source') || t.includes('git')) return 'fa-solid fa-code';
    if (t.includes('demo') || t.includes('play') || t.includes('game') || t.includes('live') || t.includes('app')) return 'fa-solid fa-play';
    if (t.includes('download') || t.includes('release')) return 'fa-solid fa-download';
    if (t.includes('store') || t.includes('shop') || t.includes('buy')) return 'fa-solid fa-bag-shopping';
    if (t.includes('audio') || t.includes('music') || t.includes('sound') || u.includes('soundcloud.com') || u.includes('spotify.com')) return 'fa-solid fa-music';
    return 'fa-solid fa-arrow-up-right-from-square';
  }

  function drawProjects() {
    const el = $('#project-list');
    if (!projects.length) {
      el.innerHTML = '<div class="empty">No projects yet. Add your first project to display it on the portfolio.</div>';
      return;
    }
    el.innerHTML = projects.map(p => `
      <article class="project-card" data-project-id="${p.id}">
        <div class="thumb">${thumb(p.image_path, 'fa-diagram-project', p.title, p.image_position, 'card')}</div>
        <div class="info">
          <h3>
            <span>${esc(p.title)}</span>
            <span class="badge ${p.status}">${esc(p.status)}</span>
            ${p.tech_stack ? `<span class="badge tech">${esc(p.tech_stack)}</span>` : ''}
          </h3>
          <p class="muted small">${esc(p.description || 'No description')}</p>
          ${(p.links && p.links.length) ? `
            <div class="links">
              ${p.links.map(l => `
                <a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer"><i class="${esc(getLinkIconClass(l.title, l.url, l.icon))}" aria-hidden="true"></i> ${esc(l.title)}</a>
              `).join('')}
            </div>` : ((p.source_url || p.live_url) ? `
            <div class="links">
              ${p.source_url ? `<a href="${esc(p.source_url)}" target="_blank" rel="noopener noreferrer"><i class="fa-solid fa-code" aria-hidden="true"></i> Source Code</a>` : ''}
              ${p.live_url ? `<a href="${esc(p.live_url)}" target="_blank" rel="noopener noreferrer"><i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i> Live Demo</a>` : ''}
            </div>` : '')}
        </div>
        <div class="actions">
          <button class="btn small" data-pact="${p.status === 'published' ? 'unpublish' : 'publish'}" data-id="${p.id}">${p.status === 'published' ? 'Unpublish' : 'Publish'}</button>
          <button class="btn small" data-pact="edit" data-id="${p.id}">Edit</button>
          <button class="btn small danger" data-pact="delete" data-id="${p.id}">Delete</button>
        </div>
      </article>`).join('');
  }

  async function onProjectListClick(e) {
    const b = e.target.closest('button[data-pact]');
    if (!b) return;
    const id = Number(b.dataset.id);
    const p = projects.find(x => x.id === id);
    if (!p) return;
    const act = b.dataset.pact;
    if (act === 'edit') return openProjectForm(p);
    if (act === 'delete') {
      if (!await confirmDialog({ title: 'Delete project?', message: `“${p.title}” will be permanently removed. This cannot be undone.` })) return;
      await busy(b, () => api('DELETE', `/api/admin/projects/${id}`));
      if (pf && pf.id === id) closeProjectForm(true);
      toast('Project deleted.');
    } else if (act === 'publish' || act === 'unpublish') {
      await busy(b, () => api('POST', `/api/admin/projects/${id}/${act}`));
      toast(act === 'publish' ? 'Project published.' : 'Project moved to drafts.');
    }
    projects = await api('GET', '/api/admin/projects');
    drawProjects();
  }

  function closeProjectForm(force = false) {
    if (!force && dirty && !window.confirm('Discard your unsaved project changes?')) return false;
    $('#project-form-wrap').innerHTML = '';
    pf = null;
    setDirty(false);
    return true;
  }

  function openProjectForm(p) {
    if (pf && !closeProjectForm()) return;
    let initialLinks = [];
    if (p && Array.isArray(p.links) && p.links.length) {
      initialLinks = p.links.map(l => ({ title: l.title || '', url: l.url || '' }));
    } else if (p && (p.source_url || p.live_url)) {
      if (p.source_url) initialLinks.push({ title: 'Source Code', url: p.source_url });
      if (p.live_url) initialLinks.push({ title: 'Live Demo', url: p.live_url });
    }
    pf = {
      id: p ? p.id : null,
      image: p ? (p.image_path || null) : null,
      imagePosition: p ? (p.image_position ? normalizePosForConfig('project_image', p.image_position) : null) : null,
      links: initialLinks
    };
    $('#project-form-wrap').innerHTML = `
      <form id="project-form" class="panel" novalidate aria-labelledby="pf-h">
        <h2 id="pf-h">${p ? `Edit project: ${esc(p.title)}` : 'Add project'}</h2>
        <div id="pf-errors" class="alert error" role="alert" hidden></div>
        <div class="grid-2">
          <div class="field"><label for="pf-title">Title *</label><input id="pf-title" maxlength="200" required value="${esc(p ? p.title : '')}"></div>
          <div class="field"><label for="pf-tech">Tech stack / Tag</label><input id="pf-tech" maxlength="200" placeholder="e.g. JS / Web Audio API" value="${esc(p ? p.tech_stack || '' : '')}"></div>
          <div class="field"><label for="pf-status">Status</label>
            <select id="pf-status">
              <option value="published" ${(!p || p.status === 'published') ? 'selected' : ''}>Published (visible on site)</option>
              <option value="draft" ${(p && p.status === 'draft') ? 'selected' : ''}>Draft (hidden from site)</option>
            </select>
          </div>
          <div class="field"><label for="pf-order">Display order</label><input id="pf-order" type="number" step="1" value="${esc(p && p.sort_order != null ? p.sort_order : projects.length + 1)}"><p class="hint">Lower numbers appear first.</p></div>
        </div>
        <div class="field">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:.4rem;">
            <label style="margin:0; font-weight:600;">Project Links</label>
            <button type="button" class="btn small" id="pf-add-link"><i class="fa-solid fa-plus" aria-hidden="true"></i> Add link</button>
          </div>
          <p class="hint" style="margin-top:0; margin-bottom:.65rem;">Add external project links (e.g. Source Code, Live Demo, Documentation, YouTube Demo, itch.io Page).</p>
          <div id="pf-links-list" class="project-links-list"></div>
        </div>
        <div class="field"><label for="pf-desc">Description</label><textarea id="pf-desc" rows="4" maxlength="20000">${esc(p ? p.description || '' : '')}</textarea></div>
        <div class="field"><span class="label">Project image <span class="muted small">(optional)</span></span>
          <div class="media-row">
            <div class="poster-box" id="pf-img-box" style="width:110px;height:110px" title="Project card image preview (1:1)"></div>
            <div class="media-ctrl">
              <input type="file" id="pf-img-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" aria-label="Upload project image">
              <div class="actions">
                <button type="button" class="btn small" id="pf-img-pos">Adjust position</button>
                <button type="button" class="btn small danger" id="pf-img-remove">Remove image</button>
              </div>
              <p class="hint">Optional thumbnail (jpg, png, webp · max ${MAX_MB.image} MB).</p>
            </div>
          </div>
        </div>
        <div class="actions">
          <button class="btn primary" type="submit">${p ? 'Save project' : 'Add project'}</button>
          <button class="btn" type="button" id="pf-cancel">Cancel</button>
          <span id="dirty-note" class="dirty-note" hidden>● Unsaved changes</span>
        </div>
      </form>`;
    const form = $('#project-form');
    drawProjectImage();
    drawProjectLinks();
    form.addEventListener('input', () => setDirty(true));
    form.addEventListener('change', () => setDirty(true));
    form.addEventListener('submit', e => { e.preventDefault(); guard(saveProject)(); });
    $('#pf-cancel').addEventListener('click', () => closeProjectForm());

    function syncLinksFromDom() {
      const rows = $$('#pf-links-list .project-link-row');
      const updated = [];
      rows.forEach(r => {
        const titleEl = r.querySelector('.link-title');
        const urlEl = r.querySelector('.link-url');
        updated.push({
          title: titleEl ? titleEl.value : '',
          url: urlEl ? urlEl.value : ''
        });
      });
      pf.links = updated;
    }

    function drawProjectLinks() {
      const container = $('#pf-links-list');
      if (!container) return;
      if (!pf.links.length) {
        container.innerHTML = `
          <div class="empty muted small" style="padding:.75rem; border:1px dashed var(--line); border-radius:var(--radius); text-align:center;">
            No links added yet. Click &ldquo;+ Add link&rdquo; above to attach links to this project.
          </div>`;
        return;
      }
      container.innerHTML = pf.links.map((link, i) => `
        <div class="project-link-row" data-idx="${i}">
          <div class="field" style="margin:0;">
            <label class="small" for="pf-link-title-${i}">Label / Title</label>
            <input type="text" id="pf-link-title-${i}" class="link-title" maxlength="200" placeholder="e.g. Documentation" value="${esc(link.title)}">
          </div>
          <div class="field" style="margin:0;">
            <label class="small" for="pf-link-url-${i}">URL</label>
            <input type="url" id="pf-link-url-${i}" class="link-url" maxlength="2000" placeholder="https://..." value="${esc(link.url)}">
          </div>
          <div class="link-actions">
            <button type="button" class="btn small icon" data-link-act="up" data-idx="${i}" title="Move up" ${i === 0 ? 'disabled' : ''} aria-label="Move link up"><i class="fa-solid fa-arrow-up" aria-hidden="true"></i></button>
            <button type="button" class="btn small icon" data-link-act="down" data-idx="${i}" title="Move down" ${i === pf.links.length - 1 ? 'disabled' : ''} aria-label="Move link down"><i class="fa-solid fa-arrow-down" aria-hidden="true"></i></button>
            <button type="button" class="btn small danger icon" data-link-act="remove" data-idx="${i}" title="Remove link" aria-label="Remove link"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>
          </div>
        </div>
      `).join('');
    }

    $('#pf-add-link').addEventListener('click', () => {
      syncLinksFromDom();
      pf.links.push({ title: '', url: '' });
      setDirty(true);
      drawProjectLinks();
      const lastInput = $(`#pf-link-title-${pf.links.length - 1}`);
      if (lastInput) lastInput.focus();
    });

    $('#pf-links-list').addEventListener('click', e => {
      const btn = e.target.closest('button[data-link-act]');
      if (!btn) return;
      const act = btn.getAttribute('data-link-act');
      const idx = Number(btn.getAttribute('data-idx'));
      if (Number.isNaN(idx) || idx < 0 || idx >= pf.links.length) return;

      syncLinksFromDom();
      if (act === 'up' && idx > 0) {
        const tmp = pf.links[idx];
        pf.links[idx] = pf.links[idx - 1];
        pf.links[idx - 1] = tmp;
        setDirty(true);
        drawProjectLinks();
        const focusInput = $(`#pf-link-title-${idx - 1}`);
        if (focusInput) focusInput.focus();
      } else if (act === 'down' && idx < pf.links.length - 1) {
        const tmp = pf.links[idx];
        pf.links[idx] = pf.links[idx + 1];
        pf.links[idx + 1] = tmp;
        setDirty(true);
        drawProjectLinks();
        const focusInput = $(`#pf-link-title-${idx + 1}`);
        if (focusInput) focusInput.focus();
      } else if (act === 'remove') {
        pf.links.splice(idx, 1);
        setDirty(true);
        drawProjectLinks();
      }
    });

    async function editProjectImgPos(isNewUpload = false) {
      if (!pf.image) return;
      const wasDirty = dirty;
      const res = await openPositionEditor({
        configKey: 'project_image',
        src: pf.image,
        initialPosition: pf.imagePosition || defaultPosForConfig('project_image'),
        onLiveChange: pos => { pf.imagePosition = pos; drawProjectImage(); }
      });
      pf.imagePosition = res.position;
      drawProjectImage();
      if (res.applied || isNewUpload === true) {
        if (pf.id) {
          const updated = await api('PUT', `/api/admin/projects/${pf.id}`, {
            image_path: pf.image,
            image_position: pf.imagePosition
          });
          pf.image = updated.image_path;
          pf.imagePosition = updated.image_position ? normalizePosForConfig('project_image', updated.image_position) : pf.imagePosition;
          drawProjectImage();
          projects = await api('GET', '/api/admin/projects');
          drawProjects();
          if (!wasDirty) setDirty(false);
          toast('Project image and position saved.');
        } else {
          setDirty(true);
        }
      }
    }

    $('#pf-img-file').addEventListener('change', guard(async e => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const r = await uploadFile('image', file);
        pf.image = r.path;
        pf.imagePosition = defaultPosForConfig('project_image');
        drawProjectImage();
        setDirty(true);
        await editProjectImgPos(true);
      } finally { e.target.value = ''; }
    }));
    $('#pf-img-pos').addEventListener('click', guard(() => editProjectImgPos(false)));
    $('#pf-img-box').addEventListener('click', guard(() => { if (pf.image) editProjectImgPos(false); }));
    $('#pf-img-remove').addEventListener('click', () => { pf.image = null; pf.imagePosition = null; drawProjectImage(); setDirty(true); });
    $('#pf-title').focus();
  }

  function drawProjectImage() {
    const box = $('#pf-img-box');
    if (box) {
      box.innerHTML = thumb(pf.image, 'fa-diagram-project', 'Project image preview', pf.imagePosition, 'card');
      box.classList.toggle('is-clickable', !!pf.image);
    }
    const posBtn = $('#pf-img-pos');
    if (posBtn) posBtn.hidden = !pf.image;
    $('#pf-img-remove').hidden = !pf.image;
  }

  function validHttpUrl(u) {
    if (!u) return false;
    try {
      const parsed = new URL(u);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch { return false; }
  }

  async function saveProject() {
    const v = id => $(id).value.trim();
    const orderVal = v('#pf-order');

    const linkRows = $$('#pf-links-list .project-link-row');
    const links = [];
    const linkErrors = [];
    linkRows.forEach((row, i) => {
      const titleInput = row.querySelector('.link-title');
      const urlInput = row.querySelector('.link-url');
      const title = titleInput ? titleInput.value.trim() : '';
      const url = urlInput ? urlInput.value.trim() : '';

      // Skip completely blank rows if user added a row but entered nothing
      if (!title && !url) return;

      if (!title) {
        linkErrors.push(`Link #${i + 1} requires a label/title.`);
      } else if (title.length > 200) {
        linkErrors.push(`Link #${i + 1} label must be at most 200 characters.`);
      }

      if (!url) {
        linkErrors.push(`Link #${i + 1} ("${title || 'Untitled'}") requires a URL.`);
      } else if (/^javascript:/i.test(url.trim())) {
        linkErrors.push(`Link #${i + 1} ("${title}") uses an unsafe javascript: URL.`);
      } else if (!validHttpUrl(url)) {
        linkErrors.push(`Link #${i + 1} ("${title}") must be a valid http:// or https:// URL.`);
      }

      links.push({ title, url, sort_order: links.length });
    });

    const src = links.find(l => /source|code|repo/i.test(l.title)) || (links.length ? links[0] : null);
    const demo = links.find(l => /demo|live|site|game|page|app|video|showcase/i.test(l.title)) || (links.length > 1 ? links[1] : null);

    const data = {
      title: v('#pf-title'),
      tech_stack: v('#pf-tech') || null,
      status: $('#pf-status').value,
      sort_order: orderVal === '' ? 0 : Number(orderVal),
      source_url: src ? src.url : null,
      live_url: demo ? demo.url : null,
      description: v('#pf-desc') || null,
      image_path: pf.image,
      image_position: pf.image ? (pf.imagePosition || defaultPosForConfig('project_image')) : null,
      links
    };
    const errs = [];
    if (!data.title) errs.push('Title is required.');
    if (!Number.isInteger(data.sort_order)) errs.push('Display order must be a whole number.');
    if (linkErrors.length) errs.push(...linkErrors);

    const box = $('#pf-errors');
    box.hidden = !errs.length;
    box.innerHTML = errs.length ? `<ul>${errs.map(e => `<li>${esc(e)}</li>`).join('')}</ul>` : '';
    if (errs.length) return;

    const btn = $('#project-form button[type="submit"]');
    try {
      await busy(btn, () => pf.id
        ? api('PUT', `/api/admin/projects/${pf.id}`, data)
        : api('POST', '/api/admin/projects', data));
    } catch (e) {
      if (e.status !== 401) { box.hidden = false; box.innerHTML = esc(e.message); }
      throw e;
    }
    toast(pf.id ? 'Project saved.' : 'Project added.');
    closeProjectForm(true);
    projects = await api('GET', '/api/admin/projects');
    drawProjects();
  }

  /* ---------- About Me ---------- */
  let af = null; // about form state: { avatar, avatarPosition }

  async function renderAbout() {
    loading();
    const a = await api('GET', '/api/admin/about');
    af = {
      avatar: a.avatar_path || null,
      avatarPosition: a.avatar_position ? normalizePosForConfig('about_avatar', a.avatar_position) : null
    };
    const skillsStr = Array.isArray(a.skills) ? a.skills.join(', ') : (a.skills_text || '');
    view.innerHTML = `
      ${pageHead('About Me', 'Edit your profile, bio, skills and avatar displayed on the public site.',
        a.updated_at ? `<span class="muted small">Last updated ${esc(fmtDate(a.updated_at))}</span>` : '')}
      <form id="about-form" novalidate>
        <div id="about-errors" class="alert error" role="alert" hidden></div>
        <section class="panel"><h2>Profile details</h2>
          <div class="grid-2">
            <div class="field"><label for="ab-name">Name / Heading *</label><input id="ab-name" maxlength="200" required value="${esc(a.name || '')}"></div>
            <div class="field"><label for="ab-headline">Headline / Role</label><input id="ab-headline" maxlength="200" placeholder="Digital Creator & Cinephile" value="${esc(a.headline || '')}"></div>
          </div>
          <div class="field"><label for="ab-location">Location</label><input id="ab-location" maxlength="200" placeholder="Based in Bucharest, Romania" value="${esc(a.location || '')}"></div>
          <div class="field"><label for="ab-bio">Bio *</label><textarea id="ab-bio" rows="6" maxlength="20000" required>${esc(a.bio || '')}</textarea></div>
          <div class="field"><label for="ab-skills">Core skills & tools</label>
            <input id="ab-skills" aria-describedby="ab-skills-h" maxlength="1000" value="${esc(skillsStr)}">
            <p class="hint" id="ab-skills-h">Comma-separated list of skills and tools shown as badges on your profile.</p>
          </div>
        </section>

        <section class="panel"><h2>Avatar image</h2>
          <div class="media-row">
            <div class="poster-box" id="ab-avatar-box" style="width:110px;height:110px;border-radius:16px" title="About Me avatar preview (1:1)"></div>
            <div class="media-ctrl">
              <label class="label" for="ab-avatar-file">Upload new avatar (jpg, png, webp · max ${MAX_MB.image} MB)</label>
              <input type="file" id="ab-avatar-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp">
              <div class="actions">
                <button type="button" class="btn small" id="ab-avatar-pos">Adjust position</button>
                <button type="button" class="btn small" id="ab-avatar-default">Use default photo</button>
                <button type="button" class="btn small danger" id="ab-avatar-remove">Remove avatar</button>
              </div>
              <p class="hint">Uploading replaces the current avatar once you save.</p>
            </div>
          </div>
        </section>

        <div class="sticky-bar">
          <button class="btn primary" type="submit" id="ab-save">Save profile</button>
          <button class="btn" type="button" id="ab-reset">Reset changes</button>
          <span id="dirty-note" class="dirty-note" hidden>● Unsaved changes</span>
        </div>
      </form>`;

    drawAboutAvatar();
    const form = $('#about-form');
    form.addEventListener('input', () => setDirty(true));
    form.addEventListener('change', () => setDirty(true));
    $('#ab-reset').addEventListener('click', () => { setDirty(false); renderAbout().then(focusHeading); });

    async function editAboutAvatarPos(isNewUpload = false) {
      if (!af.avatar) return;
      const wasDirty = dirty;
      const res = await openPositionEditor({
        configKey: 'about_avatar',
        src: af.avatar,
        initialPosition: af.avatarPosition || defaultPosForConfig('about_avatar'),
        onLiveChange: pos => { af.avatarPosition = pos; drawAboutAvatar(); }
      });
      af.avatarPosition = res.position;
      drawAboutAvatar();
      if (res.applied || isNewUpload === true) {
        const updated = await api('PUT', '/api/admin/about', {
          avatar_path: af.avatar,
          avatar_position: af.avatarPosition
        });
        af.avatar = updated.avatar_path;
        af.avatarPosition = updated.avatar_position ? normalizePosForConfig('about_avatar', updated.avatar_position) : af.avatarPosition;
        drawAboutAvatar();
        if (!wasDirty) setDirty(false);
        toast('Avatar and position saved.');
      }
    }

    $('#ab-avatar-file').addEventListener('change', guard(async e => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const r = await uploadFile('image', file);
        af.avatar = r.path;
        af.avatarPosition = defaultPosForConfig('about_avatar');
        drawAboutAvatar();
        setDirty(true);
        await editAboutAvatarPos(true);
      } finally { e.target.value = ''; }
    }));
    $('#ab-avatar-pos').addEventListener('click', guard(() => editAboutAvatarPos(false)));
    $('#ab-avatar-box').addEventListener('click', guard(() => { if (af.avatar) editAboutAvatarPos(false); }));
    $('#ab-avatar-default').addEventListener('click', () => {
      af.avatar = '/images/iancu.jpeg';
      af.avatarPosition = defaultPosForConfig('about_avatar');
      drawAboutAvatar();
      setDirty(true);
    });
    $('#ab-avatar-remove').addEventListener('click', () => {
      af.avatar = null;
      af.avatarPosition = null;
      drawAboutAvatar();
      setDirty(true);
    });
    form.addEventListener('submit', e => {
      e.preventDefault();
      guard(saveAbout)();
    });
  }

  function drawAboutAvatar() {
    const box = $('#ab-avatar-box');
    if (box) {
      box.innerHTML = thumb(af.avatar, 'fa-user', 'Avatar preview', af.avatarPosition, 'avatar');
      box.classList.toggle('is-clickable', !!af.avatar);
    }
    const posBtn = $('#ab-avatar-pos');
    if (posBtn) posBtn.hidden = !af.avatar;
    $('#ab-avatar-remove').hidden = !af.avatar;
  }

  async function saveAbout() {
    const v = id => $(id).value.trim();
    const payload = {
      name: v('#ab-name'),
      headline: v('#ab-headline') || null,
      location: v('#ab-location') || null,
      bio: v('#ab-bio'),
      skills: v('#ab-skills') || null,
      avatar_path: af.avatar,
      avatar_position: af.avatar ? (af.avatarPosition || defaultPosForConfig('about_avatar')) : null
    };
    const errs = [];
    if (!payload.name) errs.push('Name / Heading is required.');
    if (!payload.bio) errs.push('Bio is required.');
    const box = $('#about-errors');
    box.hidden = !errs.length;
    box.innerHTML = errs.length ? `Please fix the following:<ul>${errs.map(e => `<li>${esc(e)}</li>`).join('')}</ul>` : '';
    if (errs.length) {
      box.scrollIntoView({ block: 'center' });
      return;
    }
    try {
      await busy($('#ab-save'), () => api('PUT', '/api/admin/about', payload));
    } catch (e) {
      if (e.status !== 401) {
        box.hidden = false;
        box.innerHTML = esc(e.message);
        box.scrollIntoView({ block: 'center' });
      }
      throw e;
    }
    setDirty(false);
    await renderAbout();
    toast('About Me profile saved.');
    focusHeading();
  }

  /* ---------- Manual backup (server runs the existing backup tool; see docs/BACKUP_GUIDE.md) ---------- */
  let backupRunning = false;
  function renderBackupStatus(st) {
    const statusEl = $('#backup-status');
    const btn = $('#backup-btn');
    if (!statusEl || !btn) return;
    if (!st) {
      statusEl.textContent = 'Backup status could not be loaded.';
      statusEl.className = 'muted small';
      return;
    }
    if (!st.enabled) {
      statusEl.textContent = 'Dashboard backups are disabled on this server (ADMIN_BACKUP_MODE is not set).';
      statusEl.className = 'muted small';
      btn.disabled = true;
      return;
    }
    if (!st.available) {
      statusEl.textContent = 'Backup service is currently unavailable. Check the server configuration.';
      statusEl.className = 'alert error';
      btn.disabled = true;
      return;
    }
    const isRunning = backupRunning || Boolean(st.running);
    const parts = [`Mode: ${st.mode}`];
    if (isRunning) {
      parts.push('Status: backup currently running…');
    } else if (st.last_result) {
      const labelMap = { ok: 'succeeded', failed: 'failed', timeout: 'timed out', unavailable: 'unavailable', busy: 'busy' };
      const label = labelMap[st.last_result] || st.last_result;
      const when = st.last_finished_at ? ` (${fmtDate(st.last_finished_at)})` : '';
      const idText = st.last_backup_id ? ` · ID: ${st.last_backup_id}` : '';
      parts.push(`Last run: ${label}${when}${idText}`);
    } else {
      parts.push('Last run: none recorded yet');
    }
    if (!isRunning && st.cooldown_remaining_seconds > 0) {
      parts.push(`Cooldown: ${st.cooldown_remaining_seconds}s remaining`);
    }
    statusEl.textContent = parts.join(' · ');
    statusEl.className = (!isRunning && st.last_result === 'failed') ? 'alert error' : 'muted small';
    btn.disabled = isRunning;
  }

  async function createBackup() {
    if (backupRunning) return;          // ignore repeated clicks while a request is in flight
    backupRunning = true;
    const btn = $('#backup-btn');
    const msg = $('#backup-msg');
    const show = (text, kind) => { msg.className = 'alert' + (kind ? ' ' + kind : ''); msg.textContent = text; msg.hidden = false; };
    const label = btn.innerHTML;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> Backing up…';
    show('Backup running… this can take a minute. Please keep this page open.', 'info');
    try {
      await busy(btn, async () => {
        const { token } = await api('GET', '/api/admin/backup/csrf');
        const res = await fetch('/api/admin/backup', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'X-CSRF-Token': token }
        });
        let data = null;
        try { data = await res.json(); } catch { /* non-JSON body */ }
        if (res.status === 401) { showLogin('Your session has expired. Please sign in again.'); return; }
        if (res.ok) {
          show(((data && data.message) || 'Backup completed.') + (data && data.backup_id ? ` ID: ${data.backup_id}` : ''));
          toast('Backup completed.');
        } else if (res.status === 409) {
          show((data && data.error) || 'A backup is already running.', 'info');
        } else if (res.status === 429) {
          show((data && data.error) || 'A backup ran recently. Please wait before starting another.', 'info');
        } else if (res.status === 504) {
          show((data && data.error) || 'The request timed out while waiting for the server. The backup may still be running in the background — check server status or logs before trying again.', 'info');
        } else {
          show((data && data.error) || `Backup failed (${res.status}).`, 'error');
          toast('Backup failed.', 'error');
        }
      });
    } catch (e) {
      if (!(e && e.status === 401)) show(e && e.status === 0 ? e.message : 'Backup could not be started. Please try again.', 'error');
    } finally {
      const b = $('#backup-btn');
      if (b) b.innerHTML = label;
      backupRunning = false;
      api('GET', '/api/admin/backup/status').then(renderBackupStatus).catch(() => {});
    }
  }

  /* ---------- Settings ---------- */
  async function renderSettings() {
    loading();
    const [s, backupSt] = await Promise.all([
      api('GET', '/api/settings'),
      api('GET', '/api/admin/backup/status').catch(() => null)
    ]);
    view.innerHTML = `
      ${pageHead('Settings', 'Site-wide defaults, stored separately from your music.')}
      <form id="settings-form" class="panel" novalidate>
        <h2>Vinyl crackle</h2>
        <div id="set-errors" class="alert error" role="alert" hidden></div>
        <div class="field switch-row"><input type="checkbox" id="s-enabled" ${s.crackle_enabled ? 'checked' : ''}>
          <label for="s-enabled" style="margin:0">Turn crackle on by default for visitors</label></div>
        <div class="field"><label for="s-vol">Crackle volume</label>
          <div class="range-row"><input type="range" id="s-vol" min="0" max="1" step="0.05" value="${s.crackle_volume}" aria-describedby="s-vol-out">
            <output id="s-vol-out" for="s-vol">${Math.round(s.crackle_volume * 100)}%</output></div>
          <p class="hint">Visitors can still toggle the effect on the turntable. Browsers only start audio after a click.</p></div>
        <div class="actions"><button class="btn primary" type="submit">Save settings</button>
          <button class="btn" type="button" id="s-reset">Reset changes</button><span id="dirty-note" class="dirty-note" hidden>● Unsaved changes</span></div>
      </form>
      <section class="panel" id="backup-panel" aria-labelledby="backup-title">
        <h2 id="backup-title">Backup</h2>
        <p class="hint">Creates the same verified backup as the nightly scheduled one (database and uploads). It is stored on the server only; it is not an off-site copy.</p>
        <p id="backup-status" class="muted small" role="status" aria-live="polite"></p>
        <div id="backup-msg" class="alert" role="status" aria-live="polite" hidden></div>
        <div class="actions"><button class="btn primary" type="button" id="backup-btn"><i class="fa-solid fa-database" aria-hidden="true"></i> Create Backup</button></div>
      </section>`;
    const form = $('#settings-form');
    $('#s-vol').addEventListener('input', e => { $('#s-vol-out').textContent = `${Math.round(e.target.value * 100)}%`; });
    form.addEventListener('input', () => setDirty(true));
    form.addEventListener('change', () => setDirty(true));
    $('#s-reset').addEventListener('click', () => { setDirty(false); renderSettings().then(focusHeading); });
    $('#backup-btn').addEventListener('click', () => createBackup());
    renderBackupStatus(backupSt);
    form.addEventListener('submit', e => {
      e.preventDefault();
      guard(async () => {
        const vol = Number($('#s-vol').value);
        const box = $('#set-errors');
        if (!(vol >= 0 && vol <= 1)) { box.textContent = 'Volume must be between 0 and 100%.'; box.hidden = false; return; }
        box.hidden = true;
        await busy($('button[type="submit"]', form), () => api('PUT', '/api/admin/settings', { crackle_enabled: $('#s-enabled').checked, crackle_volume: vol }));
        setDirty(false);
        await renderSettings();   // reload to show the persisted state
        toast('Settings saved.');
        focusHeading();
      })();
    });
  }

  /* ---------- Boot: verify the session before showing anything ---------- */
  (async function boot() {
    try {
      const res = await fetch('/api/auth/check', { credentials: 'same-origin' });
      if (res.ok) {
        const me = await res.json();
        showApp(me.username);
        currentHash = location.hash;
        route();
      } else {
        showLogin();
      }
    } catch {
      $('#boot').textContent = 'Cannot reach the server. Start it with “npm start” and open http://localhost:3000/admin.';
    }
  })();
})();
