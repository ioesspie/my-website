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
    const opts = { method, credentials: 'same-origin', headers: {} };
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
    const d = new Date(String(s).replace(' ', 'T') + 'Z');
    return isNaN(d) ? s : d.toLocaleString();
  };
  const starText = r => {
    const full = Math.floor(r / 2), half = r % 2 === 1;
    return '★'.repeat(full) + (half ? '½' : '') + '☆'.repeat(5 - full - (half ? 1 : 0));
  };
  const thumb = (src, icon = 'fa-film', label = '') => src
    ? `<img src="${esc(src)}" alt="${esc(label)}" loading="lazy">`
    : `<div class="ph"><i class="fa-solid ${icon}" aria-hidden="true"></i></div>`;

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
      <a class="poster" href="#/films/${f.id}" tabindex="-1" aria-hidden="true">${thumb(f.poster_path, 'fa-film')}</a>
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
  let ff = null; // working state: { id, status, poster, images }

  async function renderFilmForm(id) {
    loading();
    const film = id ? await api('GET', `/api/admin/films/${id}`) : null;
    const f = film || { title: '', year: '', director: '', genre: '', cast_members: '', rating: 0, teaser: '', review: '', letterboxd_url: '', status: 'draft', metadata: null, poster_path: null, images: [] };
    ff = { id: film ? film.id : null, status: f.status, poster: f.poster_path || null, images: f.images || [] };
    const meta = f.metadata && typeof f.metadata === 'object' ? Object.entries(f.metadata) : [];

    view.innerHTML = `
      <div class="crumbs"><a href="#/films">← All reviews</a></div>
      ${pageHead(film ? `Edit: ${film.title}` : 'New review',
        film ? `Created ${fmtDate(f.created_at)} · Last edited ${fmtDate(f.updated_at)}` : 'New reviews start as drafts and stay private until you publish them.',
        `<span id="status-badge" class="badge ${ff.status}">${ff.status}</span>`)}
      <form id="film-form" novalidate>
        <div id="form-errors" class="alert error" role="alert" hidden></div>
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
            <div class="poster-box" id="poster-box"></div>
            <div class="media-ctrl">
              <label class="label" for="poster-file">Upload poster (jpg, png, webp · max ${MAX_MB.image} MB)</label>
              <input type="file" id="poster-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp">
              <div class="actions"><button type="button" class="btn small danger" id="poster-remove">Remove poster</button></div>
              <p class="hint">Uploading replaces the current poster once you save the review.</p>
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

    const form = $('#film-form');
    form.addEventListener('input', () => setDirty(true));
    form.addEventListener('change', () => setDirty(true));
    form.addEventListener('submit', e => { e.preventDefault(); guard(() => saveFilm(false))(); });
    $('#btn-publish').addEventListener('click', guard(() => ff.status === 'published' ? unpublishFilm() : saveFilm(true)));
    if (film) $('#btn-delete').addEventListener('click', guard(deleteFilm));

    $('#poster-file').addEventListener('change', guard(async e => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const r = await uploadFile('image', file);
        ff.poster = r.path; drawPoster(); setDirty(true); toast('Poster uploaded — save the review to keep it.');
      } finally { e.target.value = ''; }
    }));
    $('#poster-remove').addEventListener('click', () => { ff.poster = null; drawPoster(); setDirty(true); });
    $('#meta-add').addEventListener('click', () => { addMetaRow('', '', false); setDirty(true); });
    $('#meta-rows').addEventListener('click', e => {
      const b = e.target.closest('[data-meta-remove]');
      if (b) { b.closest('.meta-row').remove(); setDirty(true); }
    });
  }

  function drawPoster() {
    $('#poster-box').innerHTML = thumb(ff.poster, 'fa-film', 'Poster preview');
    $('#poster-remove').hidden = !ff.poster;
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
      <input aria-label="Field value" placeholder="Value" maxlength="500" value="${esc(v)}">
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
  function drawStills() {
    const body = $('#stills-body');
    if (!ff.id) {
      body.innerHTML = '<p class="muted">Save the review first, then you can add still images.</p>';
      return;
    }
    body.innerHTML = `
      ${ff.images.length ? `<div class="stills">${ff.images.map(im => `
        <figure class="still" style="margin:0">
          <div class="thumb">${thumb(im.image_path, 'fa-image', im.caption || 'Still image')}</div>
          <p>${esc(im.caption || 'No caption')}</p>
          <button type="button" class="btn small danger" data-still="${im.id}">Remove</button>
        </figure>`).join('')}</div>` : '<p class="muted">No still images yet.</p>'}
      <div class="grid-2">
        <div class="field"><label for="still-file">Add still (jpg, png, webp · max ${MAX_MB.image} MB)</label><input type="file" id="still-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"></div>
        <div class="field"><label for="still-cap">Caption (optional)</label><input id="still-cap" maxlength="200"></div>
      </div>
      <button type="button" class="btn" id="still-add">Upload still</button>
      <p class="hint">Stills are added or removed immediately — you don't need to press Save.</p>`;

    $('#still-add').addEventListener('click', guard(async e => {
      const file = $('#still-file').files[0];
      if (!file) throw new ApiError('Choose an image file first.', 0);
      await busy(e.currentTarget, async () => {
        const up = await uploadFile('image', file);
        const im = await api('POST', `/api/admin/films/${ff.id}/images`, {
          image_path: up.path, caption: $('#still-cap').value.trim() || null, sort_order: ff.images.length
        });
        ff.images.push(im);
      });
      toast('Still added.'); drawStills();
    }));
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
        <div class="thumb">${thumb(t.album_art_path, 'fa-compact-disc', t.album ? `${t.album} artwork` : '')}</div>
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
    tf = { id: t ? t.id : null, art: t ? t.album_art_path : null };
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
          <div class="media-row"><div class="poster-box" id="tf-art-box" style="width:100px;height:100px;border-radius:50%"></div>
            <div class="media-ctrl"><input type="file" id="tf-art-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" aria-label="Upload artwork">
              <div class="actions"><button type="button" class="btn small danger" id="tf-art-remove">Remove artwork</button></div></div></div></div>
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
    $('#tf-art-file').addEventListener('change', guard(async e => {
      const file = e.target.files[0]; if (!file) return;
      try { const r = await uploadFile('image', file); tf.art = r.path; drawTrackArt(); setDirty(true); }
      finally { e.target.value = ''; }
    }));
    $('#tf-art-remove').addEventListener('click', () => { tf.art = null; drawTrackArt(); setDirty(true); });
    $('#tf-title').focus();
  }

  function drawTrackArt() {
    $('#tf-art-box').innerHTML = thumb(tf.art, 'fa-compact-disc', 'Artwork preview');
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
    const data = { title: v('#tf-title'), artist: v('#tf-artist') || null, album: v('#tf-album') || null, audio_path: v('#tf-audio'), album_art_path: tf.art };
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
  let pf = null; // project form state: { id, image }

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

  function drawProjects() {
    const el = $('#project-list');
    if (!projects.length) {
      el.innerHTML = '<div class="empty">No projects yet. Add your first project to display it on the portfolio.</div>';
      return;
    }
    el.innerHTML = projects.map(p => `
      <article class="project-card" data-project-id="${p.id}">
        <div class="thumb">${thumb(p.image_path, 'fa-diagram-project', p.title)}</div>
        <div class="info">
          <h3>
            <span>${esc(p.title)}</span>
            <span class="badge ${p.status}">${esc(p.status)}</span>
            ${p.tech_stack ? `<span class="badge tech">${esc(p.tech_stack)}</span>` : ''}
          </h3>
          <p class="muted small">${esc(p.description || 'No description')}</p>
          ${(p.source_url || p.live_url) ? `
            <div class="links">
              ${p.source_url ? `<a href="${esc(p.source_url)}" target="_blank" rel="noopener noreferrer"><i class="fa-solid fa-code" aria-hidden="true"></i> Source Code</a>` : ''}
              ${p.live_url ? `<a href="${esc(p.live_url)}" target="_blank" rel="noopener noreferrer"><i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i> Live Demo</a>` : ''}
            </div>` : ''}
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
    pf = { id: p ? p.id : null, image: p ? (p.image_path || null) : null };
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
          <div class="field"><label for="pf-source">Source code URL</label><input id="pf-source" type="url" placeholder="https://github.com/…" value="${esc(p ? p.source_url || '' : '')}"></div>
          <div class="field"><label for="pf-live">Live demo URL</label><input id="pf-live" type="url" placeholder="https://…" value="${esc(p ? p.live_url || '' : '')}"></div>
        </div>
        <div class="field"><label for="pf-desc">Description</label><textarea id="pf-desc" rows="4" maxlength="20000">${esc(p ? p.description || '' : '')}</textarea></div>
        <div class="field"><span class="label">Project image <span class="muted small">(optional)</span></span>
          <div class="media-row">
            <div class="poster-box" id="pf-img-box" style="width:110px;height:110px"></div>
            <div class="media-ctrl">
              <input type="file" id="pf-img-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" aria-label="Upload project image">
              <div class="actions"><button type="button" class="btn small danger" id="pf-img-remove">Remove image</button></div>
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
    form.addEventListener('input', () => setDirty(true));
    form.addEventListener('change', () => setDirty(true));
    form.addEventListener('submit', e => { e.preventDefault(); guard(saveProject)(); });
    $('#pf-cancel').addEventListener('click', () => closeProjectForm());
    $('#pf-img-file').addEventListener('change', guard(async e => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const r = await uploadFile('image', file);
        pf.image = r.path;
        drawProjectImage();
        setDirty(true);
        toast('Image uploaded — save the project to keep it.');
      } finally { e.target.value = ''; }
    }));
    $('#pf-img-remove').addEventListener('click', () => { pf.image = null; drawProjectImage(); setDirty(true); });
    $('#pf-title').focus();
  }

  function drawProjectImage() {
    $('#pf-img-box').innerHTML = thumb(pf.image, 'fa-diagram-project', 'Project image preview');
    $('#pf-img-remove').hidden = !pf.image;
  }

  function validHttpUrl(u) {
    if (!u) return true;
    try {
      const parsed = new URL(u);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch { return false; }
  }

  async function saveProject() {
    const v = id => $(id).value.trim();
    const orderVal = v('#pf-order');
    const data = {
      title: v('#pf-title'),
      tech_stack: v('#pf-tech') || null,
      status: $('#pf-status').value,
      sort_order: orderVal === '' ? 0 : Number(orderVal),
      source_url: v('#pf-source') || null,
      live_url: v('#pf-live') || null,
      description: v('#pf-desc') || null,
      image_path: pf.image
    };
    const errs = [];
    if (!data.title) errs.push('Title is required.');
    if (!Number.isInteger(data.sort_order)) errs.push('Display order must be a whole number.');
    if (data.source_url && !validHttpUrl(data.source_url)) errs.push('Source code URL must be a valid http:// or https:// URL.');
    if (data.live_url && !validHttpUrl(data.live_url)) errs.push('Live demo URL must be a valid http:// or https:// URL.');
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
  let af = null; // about form state: { avatar }

  async function renderAbout() {
    loading();
    const a = await api('GET', '/api/admin/about');
    af = { avatar: a.avatar_path || null };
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
            <div class="poster-box" id="ab-avatar-box" style="width:110px;height:110px;border-radius:16px"></div>
            <div class="media-ctrl">
              <label class="label" for="ab-avatar-file">Upload new avatar (jpg, png, webp · max ${MAX_MB.image} MB)</label>
              <input type="file" id="ab-avatar-file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp">
              <div class="actions">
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
    $('#ab-avatar-file').addEventListener('change', guard(async e => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const r = await uploadFile('image', file);
        af.avatar = r.path;
        drawAboutAvatar();
        setDirty(true);
        toast('Avatar uploaded — save the profile to keep it.');
      } finally { e.target.value = ''; }
    }));
    $('#ab-avatar-default').addEventListener('click', () => {
      af.avatar = '/images/iancu.jpeg';
      drawAboutAvatar();
      setDirty(true);
    });
    $('#ab-avatar-remove').addEventListener('click', () => {
      af.avatar = null;
      drawAboutAvatar();
      setDirty(true);
    });
    form.addEventListener('submit', e => {
      e.preventDefault();
      guard(saveAbout)();
    });
  }

  function drawAboutAvatar() {
    $('#ab-avatar-box').innerHTML = thumb(af.avatar, 'fa-user', 'Avatar preview');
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
      avatar_path: af.avatar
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

  /* ---------- Settings ---------- */
  async function renderSettings() {
    loading();
    const s = await api('GET', '/api/settings');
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
      </form>`;
    const form = $('#settings-form');
    $('#s-vol').addEventListener('input', e => { $('#s-vol-out').textContent = `${Math.round(e.target.value * 100)}%`; });
    form.addEventListener('input', () => setDirty(true));
    form.addEventListener('change', () => setDirty(true));
    $('#s-reset').addEventListener('click', () => { setDirty(false); renderSettings().then(focusHeading); });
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
