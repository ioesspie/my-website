 // --- RECORD DATA DEFINITIONS ---
    const recordData = {
      about: {
        title: "ABOUT ME",
        color: "bg-amber-600",
        border: "border-amber-400",
        badge: "About Me"
      },
      films: {
        title: "FILM REVIEWS",
        color: "bg-red-600",
        border: "border-red-400",
        badge: "Film Reviews"
      },
      projects: {
        title: "PROJECTS",
        color: "bg-blue-600",
        border: "border-blue-400",
        badge: "Projects"
      },
      contact: {
        title: "CONTACT ME",
        color: "bg-emerald-600",
        border: "border-emerald-400",
        badge: "Contact"
      }
    };

    // --- FILM REVIEWS & PROJECTS (loaded from API instead of hardcoded) ---
    let filmReviews = [];
    let projectsList = [];

    // --- STATE MANAGEMENT ---
    let currentRecord = "about";
    let isPlaying = false;
    let audioSFXEnabled = false;
    let audioCtx = null;
    let noiseNode = null;
    let audioElement = null;
    let crackleVolume = 0.5;
    let soundtrackVolume = 0.8;
    let previousVolume = 0.8;
    let isMuted = false;

    // --- DESKTOP PANEL ZOOM & DIRECTIONAL DOCKING STATE ---
    const panelZoomState = {
      activePanel: null, // null | 'turntable' | 'info'
      slots: {
        left: 'turntable',
        right: 'info'
      }
    };

    // Escape API-provided text before inserting it into HTML
    function escapeHTML(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // --- IMAGE POSITIONING & ZOOM HELPERS ---
    function resolveImagePosition(posData, contextKey) {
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

      const x = Number.isFinite(Number(target.x)) ? Math.max(0, Math.min(100, Number(target.x))) : 50;
      const y = Number.isFinite(Number(target.y)) ? Math.max(0, Math.min(100, Number(target.y))) : 50;
      const zoom = Number.isFinite(Number(target.zoom)) ? Math.max(1, Math.min(5, Number(target.zoom))) : 1;
      return { x, y, zoom };
    }

    function getImagePositionStyle(posData, contextKey) {
      const { x, y, zoom } = resolveImagePosition(posData, contextKey);
      return `object-fit: cover; object-position: ${x}% ${y}%; transform-origin: ${x}% ${y}%;${zoom > 1 ? ` transform: scale(${zoom});` : ''}`;
    }

    function applyImagePosition(imgEl, posData, contextKey) {
      if (!imgEl || !imgEl.style) return;
      const { x, y, zoom } = resolveImagePosition(posData, contextKey);
      imgEl.style.objectFit = 'cover';
      imgEl.style.objectPosition = `${x}% ${y}%`;
      imgEl.style.transformOrigin = `${x}% ${y}%`;
      imgEl.style.transform = zoom > 1 ? `scale(${zoom})` : '';
    }

    function resetImagePosition(imgEl) {
      if (!imgEl || !imgEl.style) return;
      imgEl.style.objectPosition = '50% 50%';
      imgEl.style.transformOrigin = '50% 50%';
      imgEl.style.transform = '';
    }

    // --- INITIALIZATION ---
    function refreshPublicData() {
      loadAbout();
      loadFilms();
      loadProjects();
      loadCurrentTrack();
    }

    window.onload = function() {
      if (location.protocol === 'file:') {
        console.warn('Opened via file:// — reviews and music need the server. Run `npm start` and open http://localhost:3000');
      }
      initAudio();
      refreshPublicData();
      loadSettings();
      setupDragAndDrop();
      updateVolumeUI();
      setupVolumeSliderTouch();
      setupContactDraft();
      setupPanelZoomAndDocking();
      setupBubbleHeightSync();

      if (typeof window.addEventListener === 'function') {
        window.addEventListener('focus', refreshPublicData);
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) refreshPublicData();
        });
      }
    };

    function initAudio() {
      audioElement = document.getElementById('music-player');
      if (audioElement && !audioElement._hasInit) {
        audioElement._hasInit = true;
        audioElement.volume = isMuted ? 0 : soundtrackVolume;
        audioElement.addEventListener('ended', () => {
          stopPlayback();
        });
      }
    }

    // --- LOAD SITE SETTINGS (vinyl crackle defaults) FROM API ---
    async function loadSettings() {
      try {
        const res = await fetch('/api/settings', { cache: 'no-store' });
        if (!res.ok) return;
        const s = await res.json();
        if (typeof s.crackle_volume === 'number') crackleVolume = s.crackle_volume;
        if (s.crackle_enabled && !audioSFXEnabled) toggleAudioCrackle();
      } catch (err) {
        console.log('Could not load settings.');
      }
    }

    // --- LOAD ABOUT ME PROFILE FROM API ---
    async function loadAbout() {
      try {
        const res = await fetch('/api/about', { cache: 'no-store' });
        if (!res.ok) return;
        const about = await res.json();
        if (!about) return;

        const nameEl = document.getElementById('about-name');
        const headlineEl = document.getElementById('about-headline');
        const locEl = document.getElementById('about-location');
        const locTextEl = document.getElementById('about-location-text');
        const bioEl = document.getElementById('about-bio');
        const avatarWrap = document.getElementById('about-avatar-wrap');
        const avatarImg = document.getElementById('about-avatar');
        const skillsSec = document.getElementById('about-skills-section');
        const skillsEl = document.getElementById('about-skills');

        if (nameEl && about.name) nameEl.textContent = about.name;
        if (headlineEl) {
          headlineEl.textContent = about.headline || '';
          headlineEl.classList.toggle('hidden', !about.headline);
        }
        if (locEl && locTextEl) {
          locTextEl.textContent = about.location || '';
          locEl.classList.toggle('hidden', !about.location);
        }
        if (bioEl && about.bio !== undefined) {
          bioEl.textContent = about.bio || '';
        }
        if (avatarImg && avatarWrap) {
          const fallback = `https://placehold.co/100x100/3a2010/e5dada?text=${encodeURIComponent(about.name || 'Profile')}`;
          if (about.avatar_path) {
            avatarImg.onerror = () => { avatarImg.onerror = null; resetImagePosition(avatarImg); avatarImg.src = fallback; };
            applyImagePosition(avatarImg, about.avatar_position, 'avatar');
            avatarImg.src = about.avatar_path;
            avatarImg.alt = about.name || 'Avatar';
            avatarWrap.classList.remove('hidden');
          } else {
            resetImagePosition(avatarImg);
            avatarImg.src = fallback;
            avatarImg.alt = about.name || 'Avatar';
          }
        }
        if (skillsEl && skillsSec) {
          const list = Array.isArray(about.skills)
            ? about.skills
            : (about.skills_text ? String(about.skills_text).split(',').map(s => s.trim()).filter(Boolean) : []);
          if (list.length) {
            skillsEl.innerHTML = list.map(skill =>
              `<span class="px-3 py-1 bg-zinc-800 text-zinc-300 text-xs rounded-lg border border-zinc-700">${escapeHTML(skill)}</span>`
            ).join('');
            skillsSec.classList.remove('hidden');
          } else {
            skillsEl.innerHTML = '';
            skillsSec.classList.add('hidden');
          }
        }
      } catch (err) {
        console.log('Could not load About Me profile from API.');
      }
    }

    // --- LOAD PROJECTS FROM API ---
    async function loadProjects() {
      try {
        const res = await fetch('/api/projects', { cache: 'no-store' });
        if (res.ok) {
          projectsList = await res.json();
          renderProjects();

          // If the project modal is currently open, refresh its image & positioning too
          if (currentProjectId !== null && currentProjectId !== undefined) {
            const openProject = projectsList.find(p => String(p.id) === String(currentProjectId));
            const imgEl = document.getElementById('project-modal-image');
            if (openProject && imgEl && openProject.image_path) {
              applyImagePosition(imgEl, openProject.image_position, 'modal');
            }
          }
        }
      } catch (err) {
        console.log('Could not load projects from API.');
      }
    }

    function getCardDescription(project) {
      if (!project || !project.description) return '';
      const desc = project.description.trim();

      // Specifically curate Solomonaris for engaging 1-2 concise sentences
      if (project.title && project.title.toLowerCase().includes('solomonaris')) {
        return 'A 3D adventure game created in 72 hours for Vianu Game Jam 2023, featuring custom level design, narrative worldbuilding, and voice acting.';
      }

      // If description already has 1-2 short sentences without excessive length, preserve as-is
      if (desc.length <= 160 && !desc.includes('\n\n')) {
        return desc.replace(/\s+/g, ' ');
      }

      // Sentence boundary extraction for projects with longer descriptions
      const sentences = desc.match(/[^.!?]+[.!?]+(\s|$)/g);
      if (sentences && sentences.length > 0) {
        let summary = sentences[0].trim();
        if (sentences.length > 1 && (summary.length + sentences[1].trim().length) < 180) {
          summary += ' ' + sentences[1].trim();
        }
        return summary;
      }

      if (desc.length > 150) {
        const cut = desc.slice(0, 150);
        const lastSpace = cut.lastIndexOf(' ');
        return (lastSpace > 90 ? cut.slice(0, lastSpace) : cut) + '...';
      }

      return desc;
    }

    function renderProjects() {
      const container = document.getElementById('projects-grid');
      if (!container) return;
      container.innerHTML = '';

      if (!projectsList.length) {
        container.innerHTML = '<p class="text-zinc-500 text-xs text-center py-8 font-mono">No projects available.</p>';
        return;
      }

      projectsList.forEach((project, index) => {
        const card = document.createElement('div');
        card.className = 'project-card bg-zinc-800/80 p-5 sm:p-6 rounded-2xl border border-zinc-700/60 hover:border-amber-500/50 hover:bg-zinc-800/95 transition-all flex flex-col sm:flex-row gap-4 sm:gap-5 cursor-pointer group shadow-sm';
        card.setAttribute('role', 'button');
        card.setAttribute('tabindex', '0');
        const projIdStr = String(project.id ?? index);
        card.setAttribute('data-project-id', projIdStr);
        if (project.title) card.setAttribute('data-project-title', project.title);
        card.setAttribute('aria-label', `${project.title || 'Project'} details`);

        card.onclick = () => openProjectModal(project, card);
        card.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openProjectModal(project, card);
          }
        };

        const shortDesc = getCardDescription(project);

        const linksList = (Array.isArray(project.links) && project.links.length)
          ? project.links.filter(l => l && l.url)
          : [
              ...(project.source_url ? [{ title: 'Source Code', url: project.source_url }] : []),
              ...(project.live_url ? [{ title: 'Live Demo', url: project.live_url }] : [])
            ];

        const linksHTML = linksList.length
          ? `<div class="project-card-links flex flex-wrap items-center gap-1.5 text-xs max-w-[70%]" onclick="event.stopPropagation()">
              ${linksList.map(l => {
                const iconClass = (l && l.icon) ? l.icon : getProjectLinkIcon(l.title, l.url);
                return `<a href="${escapeHTML(l.url)}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-zinc-900/80 hover:bg-amber-500/20 text-amber-300/90 hover:text-amber-300 text-[10px] font-mono border border-zinc-700/60 hover:border-amber-500/40 transition-colors" title="${escapeHTML(l.title || 'Link')}">
                  <i class="${escapeHTML(iconClass)} text-[10px] text-amber-500/80" aria-hidden="true"></i>
                  <span class="truncate max-w-[120px]">${escapeHTML(l.title || 'Link')}</span>
                </a>`;
              }).join('')}
            </div>`
          : '';

        const techTagHTML = project.tech_stack
          ? `<span class="text-[9.5px] sm:text-[10px] font-mono bg-amber-500/10 text-amber-300/80 px-2 py-0.5 rounded border border-amber-500/20 flex-shrink-0 tracking-wide">${escapeHTML(project.tech_stack)}</span>`
          : '';

        const imageHTML = project.image_path
          ? `<div class="project-card-thumb w-20 h-20 sm:w-24 sm:h-24 rounded-xl border border-zinc-700/80 flex-shrink-0 overflow-hidden shadow-md bg-zinc-900 self-start">
              <img src="${escapeHTML(project.image_path)}" alt="${escapeHTML(project.title)}" class="w-full h-full object-cover" style="${getImagePositionStyle(project.image_position, 'card')}">
            </div>`
          : `<div class="project-card-thumb w-20 h-20 sm:w-24 sm:h-24 rounded-xl border border-zinc-700/80 flex-shrink-0 overflow-hidden shadow-md bg-zinc-900 flex items-center justify-center self-start text-amber-500/50">
              <i class="fa-solid fa-diagram-project text-2xl" aria-hidden="true"></i>
            </div>`;

        card.innerHTML = `
          ${imageHTML}
          <div class="flex-1 min-w-0 flex flex-col justify-between">
            <div>
              <div class="flex justify-between items-start gap-2">
                <h3 class="font-bold text-amber-100 group-hover:text-amber-400 transition-colors text-base sm:text-lg leading-snug line-clamp-1">${escapeHTML(project.title)}</h3>
                ${techTagHTML}
              </div>
              ${shortDesc ? `<p class="project-card-desc text-zinc-300/85 text-xs sm:text-sm mt-2 leading-relaxed line-clamp-2 sm:line-clamp-3">${escapeHTML(shortDesc)}</p>` : ''}
            </div>
            <div class="flex items-center justify-between gap-2 mt-3 pt-2 border-t border-zinc-700/30">
              ${linksHTML || '<span class="text-[10px] font-mono text-zinc-500">Click to expand</span>'}
              <span class="text-[10px] font-mono text-amber-400/60 group-hover:text-amber-300 group-hover:translate-x-0.5 transition-all flex items-center gap-1 flex-shrink-0 ml-auto">
                <span>View Details</span>
                <i class="fa-solid fa-arrow-right text-[8px]"></i>
              </span>
            </div>
          </div>
        `;

        const img = card.querySelector('img');
        if (img) {
          img.onerror = () => {
            const wrap = img.parentElement;
            if (wrap) {
              wrap.innerHTML = '<i class="fa-solid fa-diagram-project text-2xl text-amber-500/50" aria-hidden="true"></i>';
              wrap.classList.add('flex', 'items-center', 'justify-center');
            }
          };
        }

        container.appendChild(card);
      });
    }

    // --- LOAD FILMS FROM API ---
    async function loadFilms() {
      try {
        const res = await fetch('/api/films', { cache: 'no-store' });
        if (res.ok) {
          filmReviews = await res.json();
        }
      } catch (err) {
        console.log('Could not load films from API, using empty list.');
      }
      const select = document.getElementById('genre-filter');
      const prevGenre = select && select.value ? select.value : 'all';
      populateGenreFilter();
      const activeGenre = (select && [...select.options].some(o => o.value === prevGenre)) ? prevGenre : 'all';
      if (select) select.value = activeGenre;
      renderFilms(activeGenre);

      // If the film review modal is currently open, refresh its poster & positioning too
      if (currentFilmId !== null && currentFilmId !== undefined) {
        const openFilm = filmReviews.find(f => String(f.id) === String(currentFilmId));
        const posterImg = document.getElementById('modal-poster');
        if (openFilm && posterImg) {
          const fallback = `https://placehold.co/100x140/2a1a15/e5dada?text=${encodeURIComponent(openFilm.title)}`;
          if (openFilm.poster_path) {
            applyImagePosition(posterImg, openFilm.poster_position, 'modal');
            posterImg.src = openFilm.poster_path;
          } else {
            resetImagePosition(posterImg);
            posterImg.src = fallback;
          }
        }
      }
    }

    // Dynamically populate the genre filter from loaded film data
    function populateGenreFilter() {
      const select = document.getElementById('genre-filter');
      if (!select) return;
      const genres = [...new Set(filmReviews.flatMap(f => f.genres || []))].sort();
      select.innerHTML = '<option value="all">All Genres</option>';
      genres.forEach(g => {
        const opt = document.createElement('option');
        opt.value = g;
        opt.textContent = g;
        select.appendChild(opt);
      });
    }

    // --- LOAD CURRENT MUSIC TRACK FROM API ---
    async function loadCurrentTrack() {
      try {
        const res = await fetch('/api/tracks/current', { cache: 'no-store' });
        if (!res.ok) return;
        const track = await res.json();
        if (track && track.audio_path) {
          if (!audioElement) {
            initAudio();
          }
          if (audioElement) {
            if (audioElement.dataset && audioElement.dataset.trackPath !== track.audio_path) {
              audioElement.src = track.audio_path;
              audioElement.dataset.trackPath = track.audio_path;
            } else if (!audioElement.dataset && audioElement.src !== track.audio_path) {
              audioElement.src = track.audio_path;
            }
            audioElement.volume = isMuted ? 0 : soundtrackVolume;
            // Show track info
            const titleEl = document.getElementById('track-title');
            const artistEl = document.getElementById('track-artist');
            const infoEl = document.getElementById('track-info');
            const coverContainer = document.getElementById('track-cover-container');
            const coverImg = document.getElementById('track-cover');
            const textContainer = document.getElementById('track-text-container');

            if (titleEl) titleEl.textContent = track.title || 'Unknown Track';
            if (artistEl) {
              const meta = [track.artist, track.album].filter(Boolean).join(' • ');
              artistEl.textContent = meta || '';
            }

            // Cover artwork handling
            if (coverContainer && coverImg) {
              if (track.album_art_path) {
                coverImg.onload = function() {
                  coverContainer.classList.remove('hidden');
                  if (textContainer) {
                    textContainer.classList.remove('text-center');
                    textContainer.classList.add('text-left');
                  }
                  syncBubbleHeights();
                };
                coverImg.onerror = function() {
                  // Fallback: hide container without layout shift or broken icon
                  resetImagePosition(coverImg);
                  coverContainer.classList.add('hidden');
                  if (textContainer) {
                    textContainer.classList.remove('text-left');
                    textContainer.classList.add('text-center');
                  }
                  syncBubbleHeights();
                };
                applyImagePosition(coverImg, track.album_art_position, 'player');
                coverImg.src = track.album_art_path;
                coverContainer.classList.remove('hidden');
                if (textContainer) {
                  textContainer.classList.remove('text-center');
                  textContainer.classList.add('text-left');
                }
              } else {
                resetImagePosition(coverImg);
                coverContainer.classList.add('hidden');
                if (textContainer) {
                  textContainer.classList.remove('text-left');
                  textContainer.classList.add('text-center');
                }
                syncBubbleHeights();
              }
            }

            if (infoEl) {
              infoEl.classList.remove('hidden');
              syncBubbleHeights();
            }
          }
        }
      } catch (err) {
        console.log('No current track available.');
      }
    }

    // --- HALF-STAR RATING DISPLAY ---
    // Rating is 0–10 (each unit = half a star). E.g. 7 = ★★★½☆
    function renderStars(rating) {
      const full = Math.floor(rating / 2);
      const half = rating % 2 === 1;
      const empty = 5 - full - (half ? 1 : 0);
      return "★".repeat(full) + (half ? "½" : "") + "☆".repeat(empty);
    }

    // --- DRAG AND DROP SETUP ---
    function setupDragAndDrop() {
      const dropZone = document.getElementById("drop-zone");

      dropZone.addEventListener("dragover", (e) => {
        e.preventDefault();
        dropZone.classList.add("border-amber-500");
      });

      dropZone.addEventListener("dragleave", () => {
        dropZone.classList.remove("border-amber-500");
      });

      dropZone.addEventListener("drop", (e) => {
        e.preventDefault();
        dropZone.classList.remove("border-amber-500");
        const key = e.dataTransfer.getData("text/plain");
        if (recordData[key]) {
          cueRecord(key);
        }
      });
    }

    function dragStart(e, key) {
      e.dataTransfer.setData("text/plain", key);
    }

    // --- CUE & SWITCH VINYL RECORD ---
    function cueRecord(key) {
      if (!recordData[key]) return;

      currentRecord = key;
      const data = recordData[key];

      // Update Label Styling on Platter
      const label = document.getElementById("platter-label");
      const labelTitle = document.getElementById("platter-label-title");
      if (labelTitle) labelTitle.innerText = data.title;
      
      // Update label color class
      if (label) {
        label.className = `w-1/3 h-1/3 rounded-full border-2 border-amber-500/40 flex flex-col items-center justify-center text-center p-1 text-[10px] font-bold text-zinc-950 shadow-inner transition-colors duration-500 ${data.color}`;
      }

      // Update Page Display Content
      document.querySelectorAll(".page-content").forEach(el => el.classList.add("hidden"));
      const targetPage = document.getElementById(`page-${key}`);
      if (targetPage) targetPage.classList.remove("hidden");
      const badgeEl = document.getElementById("current-badge");
      if (badgeEl) badgeEl.innerText = data.badge;

      // Update active selection state on crate record items
      document.querySelectorAll(".record-item").forEach(item => {
        item.classList.remove("is-active-album");
        item.setAttribute("aria-selected", "false");
      });
      const activeItem = document.getElementById(`album-${key}`);
      if (activeItem) {
        activeItem.classList.add("is-active-album");
        activeItem.setAttribute("aria-selected", "true");
      }

      // Note: Album selection navigates to sections but must never start, restart, or alter playback
    }

    // --- PLAYBACK CONTROLS ---
    function togglePlay() {
      if (isPlaying) {
        stopPlayback();
      } else {
        startPlayback();
      }
    }

    function startPlayback() {
      if (isPlaying) return;
      isPlaying = true;

      const platter = document.getElementById("platter-vinyl");
      if (platter) platter.classList.add("spinning");
      const arm = document.getElementById("tonearm");
      if (arm) arm.classList.add("playing");
      
      const playIcon = document.getElementById("play-icon");
      if (playIcon) playIcon.className = "fa-solid fa-pause text-amber-400 text-sm";

      const statusText = document.getElementById("status-text");
      if (statusText) {
        statusText.innerText = "PLAYING";
        statusText.className = "text-emerald-400 font-bold";
      }

      if (audioSFXEnabled) {
        startCrackleAudio();
      }

      if (!audioElement) {
        initAudio();
      }

      // Play music track if loaded
      if (audioElement && audioElement.src) {
        audioElement.volume = isMuted ? 0 : soundtrackVolume;
        const playPromise = audioElement.play();
        if (playPromise !== undefined) {
          playPromise.catch(e => {
            if (e.name !== 'AbortError') {
              console.warn('Playback prevented or audio failed to load:', e);
              stopPlayback();
            }
          });
        }
      }
    }

    function stopPlayback() {
      if (!isPlaying) return;
      isPlaying = false;

      const platter = document.getElementById("platter-vinyl");
      if (platter) platter.classList.remove("spinning");
      const arm = document.getElementById("tonearm");
      if (arm) arm.classList.remove("playing");
      
      const playIcon = document.getElementById("play-icon");
      if (playIcon) playIcon.className = "fa-solid fa-play text-amber-400 text-sm ml-0.5";

      const statusText = document.getElementById("status-text");
      if (statusText) {
        statusText.innerText = "STOPPED";
        statusText.className = "text-amber-300";
      }

      stopCrackleAudio();

      // Pause music track
      if (audioElement) {
        audioElement.pause();
      }
    }

    // --- VOLUME & MUTE CONTROLS ---
    function updateVolumeUI() {
      const slider = document.getElementById('volume-slider');
      const muteBtn = document.getElementById('mute-btn');
      const muteIcon = document.getElementById('mute-icon');
      const muteLabel = document.getElementById('mute-label');
      const display = document.getElementById('volume-display');

      if (slider) {
        slider.value = soundtrackVolume;
        const pct = Math.round(soundtrackVolume * 100);
        slider.setAttribute('aria-valuenow', pct);
        slider.setAttribute('aria-valuetext', `${pct}%`);
      }

      if (muteBtn && muteIcon) {
        if (isMuted || soundtrackVolume === 0) {
          muteBtn.classList.add('is-muted');
          muteBtn.setAttribute('aria-pressed', 'true');
          muteIcon.className = 'fa-solid fa-volume-xmark text-xs text-red-400';
          if (display) {
            display.textContent = isMuted ? 'MUTE' : '0%';
            display.className = 'text-[9px] font-mono text-red-400 font-bold tracking-tight mt-0.5';
          }
          if (muteLabel) {
            muteLabel.innerText = 'Muted';
            muteLabel.className = 'text-[7px] font-mono text-red-400/80 uppercase tracking-widest mt-1';
          }
        } else {
          muteBtn.classList.remove('is-muted');
          muteBtn.setAttribute('aria-pressed', 'false');
          muteIcon.className = soundtrackVolume < 0.4 ? 'fa-solid fa-volume-low text-xs text-amber-400' : 'fa-solid fa-volume-high text-xs text-amber-400';
          if (display) {
            display.textContent = `${Math.round(soundtrackVolume * 100)}%`;
            display.className = 'text-[9px] font-mono text-amber-300 font-bold tracking-tight mt-0.5';
          }
          if (muteLabel) {
            muteLabel.innerText = 'Mute';
            muteLabel.className = 'text-[7px] font-mono text-amber-200/50 uppercase tracking-widest mt-1';
          }
        }
      }
    }

    function handleVolumeInput(val) {
      const v = Math.max(0, Math.min(1, parseFloat(val)));
      soundtrackVolume = v;
      
      if (soundtrackVolume > 0) {
        previousVolume = soundtrackVolume;
        isMuted = false;
      } else {
        isMuted = true;
      }

      if (audioElement) {
        audioElement.volume = isMuted ? 0 : soundtrackVolume;
      }
      updateVolumeUI();
    }

    function setupVolumeSliderTouch() {
      const container = document.getElementById('volume-fader-container');
      const slider = document.getElementById('volume-slider');
      if (!container || !slider) return;

      let isDragging = false;

      function calculateVolumeFromY(clientY) {
        const rect = container.getBoundingClientRect();
        const paddingTop = 5;
        const paddingBottom = 5;
        const trackHeight = Math.max(1, rect.height - (paddingTop + paddingBottom));
        const relativeY = clientY - rect.top - paddingTop;
        const ratio = 1 - (relativeY / trackHeight);
        const clampedRatio = Math.max(0, Math.min(1, ratio));
        return Math.round(clampedRatio * 100) / 100;
      }

      function handleDragMove(clientY) {
        const vol = calculateVolumeFromY(clientY);
        handleVolumeInput(vol);
      }

      // Touch events for mobile phones (iOS Safari & Android Chrome)
      container.addEventListener('touchstart', (e) => {
        if (!e.touches || !e.touches[0]) return;
        isDragging = true;
        e.preventDefault();
        handleDragMove(e.touches[0].clientY);
      }, { passive: false });

      window.addEventListener('touchmove', (e) => {
        if (!isDragging || !e.touches || !e.touches[0]) return;
        e.preventDefault();
        handleDragMove(e.touches[0].clientY);
      }, { passive: false });

      window.addEventListener('touchend', () => {
        isDragging = false;
      }, { passive: true });

      window.addEventListener('touchcancel', () => {
        isDragging = false;
      }, { passive: true });

      // Pointer events for modern touch, pen and mouse devices
      container.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'touch' || e.pointerType === 'pen' || (e.pointerType === 'mouse' && e.button === 0)) {
          isDragging = true;
          try {
            container.setPointerCapture(e.pointerId);
          } catch (err) {}
          handleDragMove(e.clientY);
        }
      });

      container.addEventListener('pointermove', (e) => {
        if (!isDragging) return;
        handleDragMove(e.clientY);
      });

      const stopPointer = (e) => {
        if (isDragging) {
          isDragging = false;
          try {
            if (container.hasPointerCapture(e.pointerId)) {
              container.releasePointerCapture(e.pointerId);
            }
          } catch (err) {}
        }
      };

      container.addEventListener('pointerup', stopPointer);
      container.addEventListener('pointercancel', stopPointer);
    }

    function toggleMute() {
      if (isMuted) {
        // Unmute: restore previous volume setting
        isMuted = false;
        if (soundtrackVolume === 0) {
          soundtrackVolume = previousVolume > 0 ? previousVolume : 0.8;
        }
      } else {
        // Mute: silence audio without stopping playback or resetting volume level
        isMuted = true;
        if (soundtrackVolume > 0) {
          previousVolume = soundtrackVolume;
        }
      }

      if (audioElement) {
        audioElement.volume = isMuted ? 0 : soundtrackVolume;
      }
      updateVolumeUI();
    }

    // --- WEB AUDIO API: REALISTIC VINYL CRACKLE SYNTHESIZER ---
    function toggleAudioCrackle() {
      audioSFXEnabled = !audioSFXEnabled;
      const icon = document.getElementById("audio-icon");
      const label = document.getElementById("audio-label");

      if (audioSFXEnabled) {
        icon.className = "fa-solid fa-volume-high text-amber-400 text-xs";
        label.innerText = "Audio SFX: On";
        label.className = "text-[10px] font-mono text-amber-400 mt-1 uppercase tracking-wider";
        if (isPlaying) startCrackleAudio();
      } else {
        icon.className = "fa-solid fa-volume-xmark text-zinc-500 text-xs";
        label.innerText = "Audio SFX: Off";
        label.className = "text-[10px] font-mono text-zinc-500 mt-1 uppercase tracking-wider";
        stopCrackleAudio();
      }
    }

    function startCrackleAudio() {
      try {
        if (!audioCtx) {
          audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
        if (audioCtx.state === 'suspended') {
          audioCtx.resume();
        }

        stopCrackleAudio();

        // 8-second organic vinyl surface texture: subtle irregular crackles with soft transient pops
        const sampleRate = audioCtx.sampleRate;
        const bufferSize = sampleRate * 8;
        const noiseBuffer = audioCtx.createBuffer(1, bufferSize, sampleRate);
        const output = noiseBuffer.getChannelData(0);

        // 1. Gentle airy surface floor (high-pass difference to prevent any low-frequency hum)
        let lastWhite = 0;
        for (let i = 0; i < bufferSize; i++) {
          const white = Math.random() * 2 - 1;
          const hp = (white - lastWhite) * 0.5;
          lastWhite = white;
          output[i] = hp * 0.0022; // very quiet subtle groove whisper
        }

        // 2. Micro-crackles (frequent tiny irregular ticks)
        let nextCrackle = Math.floor(Math.random() * (sampleRate * 0.05));
        for (let i = 0; i < bufferSize; i++) {
          if (i >= nextCrackle) {
            const crackleLen = Math.floor(sampleRate * (0.0005 + Math.random() * 0.0015));
            const amp = (Math.random() * 0.025 + 0.008) * (Math.random() < 0.5 ? 1 : -1);
            for (let j = 0; j < crackleLen && i + j < bufferSize; j++) {
              const env = Math.exp(-j / (crackleLen * 0.25));
              output[i + j] += amp * env * (Math.random() * 2 - 1);
            }
            nextCrackle = i + Math.floor(sampleRate * (0.02 + Math.random() * 0.08));
          }
        }

        // 3. Soft transient dust pops (occasional subtle pops and clicks, 0.4s to 1.8s apart)
        let nextPop = Math.floor(Math.random() * (sampleRate * 0.5));
        for (let i = 0; i < bufferSize; i++) {
          if (i >= nextPop) {
            const popLen = Math.floor(sampleRate * (0.002 + Math.random() * 0.004));
            const popFreq = 1600 + Math.random() * 2000;
            const amp = (Math.random() * 0.045 + 0.02) * (Math.random() < 0.5 ? 1 : -1);
            for (let j = 0; j < popLen && i + j < bufferSize; j++) {
              const t = j / sampleRate;
              const env = Math.exp(-j / (sampleRate * 0.001));
              output[i + j] += amp * env * Math.sin(2 * Math.PI * popFreq * t);
            }
            nextPop = i + Math.floor(sampleRate * (0.4 + Math.random() * 1.6));
          }
        }

        // High-pass filter buffer directly at 350Hz to guarantee zero DC offset or low rumble
        const rc = 1.0 / (2 * Math.PI * 350);
        const dt = 1.0 / sampleRate;
        const alpha = rc / (rc + dt);
        let prevInput = output[0];
        let prevOutput = output[0];
        for (let i = 1; i < bufferSize; i++) {
          const current = output[i];
          prevOutput = alpha * (prevOutput + current - prevInput);
          prevInput = current;
          output[i] = prevOutput;
        }

        noiseNode = audioCtx.createBufferSource();
        noiseNode.buffer = noiseBuffer;
        noiseNode.loop = true;

        // Warm analog lowpass filter to prevent harsh high static
        const filter = audioCtx.createBiquadFilter();
        filter.type = "lowpass";
        filter.frequency.value = 6000;

        // Volume from site settings (0–1), independent of the music track
        const gain = audioCtx.createGain();
        gain.gain.value = crackleVolume * 1.5;

        noiseNode.connect(filter);
        filter.connect(gain);
        gain.connect(audioCtx.destination);
        noiseNode.start();
      } catch(e) {
        console.log("Audio Context Error: ", e);
      }
    }

    function stopCrackleAudio() {
      if (noiseNode) {
        try {
          noiseNode.stop();
          noiseNode.disconnect();
          noiseNode = null;
        } catch(e){}
      }
    }

    // --- SHARED FLIP & GEOMETRY ANIMATION HELPERS ---
    const PANEL_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
    const PANEL_DURATION_MS = 420;
    const BACKDROP_DURATION_MS = 380;

    function isDesktopViewport() {
      return window.matchMedia("(min-width: 1024px)").matches;
    }

    function prefersReducedMotion() {
      return typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    }

    function measureElementRect(el) {
      if (!el || typeof el.getBoundingClientRect !== "function") return null;
      const r = el.getBoundingClientRect();
      if (!r || !(r.width > 0 && r.height > 0)) return null;
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        cx: r.left + r.width / 2,
        cy: r.top + r.height / 2
      };
    }

    function cancelElementFlip(el) {
      if (!el) return;
      if (el._flipAnim) {
        try { el._flipAnim.cancel(); } catch (e) {}
        el._flipAnim = null;
      }
      if (el.style) {
        el.style.zIndex = "";
        el.style.willChange = "";
      }
    }

    function runFlipAnimation(el, firstRect, lastRect, options = {}) {
      if (!el || !firstRect || !lastRect || prefersReducedMotion() || typeof el.animate !== "function") {
        return null;
      }

      const dx = firstRect.cx - lastRect.cx;
      const dy = firstRect.cy - lastRect.cy;
      const sx = firstRect.width / lastRect.width;
      const sy = firstRect.height / lastRect.height;

      const hasTranslation = Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5;
      const hasScale = Math.abs(sx - 1) > 0.005 || Math.abs(sy - 1) > 0.005;
      if (!hasTranslation && !hasScale) return null;

      cancelElementFlip(el);

      if (options.zIndex && el.style) {
        el.style.zIndex = String(options.zIndex);
      }
      if (el.style) {
        el.style.willChange = "transform";
      }

      const anim = el.animate(
        [
          {
            transformOrigin: "center center",
            transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`
          },
          {
            transformOrigin: "center center",
            transform: "translate3d(0, 0, 0) scale(1, 1)"
          }
        ],
        {
          duration: options.duration || PANEL_DURATION_MS,
          easing: options.easing || PANEL_EASING
        }
      );

      el._flipAnim = anim;
      const cleanup = () => {
        if (el._flipAnim === anim) {
          el._flipAnim = null;
          if (el.style) {
            el.style.zIndex = "";
            el.style.willChange = "";
          }
        }
      };
      anim.onfinish = cleanup;
      anim.oncancel = cleanup;
      return { anim, dx, dy, sx, sy };
    }

    // --- FILM REVIEWS RENDER & MODAL ---
    let currentFilmCard = null;
    let currentFilmId = null;
    let currentFilmCast = [];
    let isCastExpanded = false;

    // --- FEATURED WORK / PROJECTS MODAL ---
    let currentProjectCard = null;
    let currentProjectId = null;

    function updateCastDisplay() {
      const castEl = document.getElementById("modal-cast");
      const toggleBtn = document.getElementById("modal-cast-toggle");
      const castContainer = document.getElementById("modal-cast-container");
      if (!castEl) return;

      const cast = currentFilmCast || [];
      if (cast.length === 0) {
        castEl.innerText = "Not specified";
        if (toggleBtn) toggleBtn.classList.add("hidden");
        if (castContainer) castContainer.classList.remove("max-h-28", "overflow-y-auto", "pr-1");
        return;
      }

      if (cast.length <= 3) {
        castEl.innerText = cast.join(", ");
        if (toggleBtn) toggleBtn.classList.add("hidden");
        if (castContainer) castContainer.classList.remove("max-h-28", "overflow-y-auto", "pr-1");
        return;
      }

      // More than 3 actors
      if (toggleBtn) toggleBtn.classList.remove("hidden");

      if (isCastExpanded) {
        castEl.innerText = cast.join(", ");
        if (castContainer) {
          castContainer.classList.add("max-h-28", "overflow-y-auto", "pr-1");
        }
        if (toggleBtn) {
          toggleBtn.innerHTML = '<i class="fa-solid fa-chevron-up text-[9px] mr-1"></i>View less';
          toggleBtn.setAttribute("aria-expanded", "true");
        }
      } else {
        castEl.innerText = cast.slice(0, 3).join(", ");
        if (castContainer) {
          castContainer.classList.remove("max-h-28", "overflow-y-auto", "pr-1");
        }
        if (toggleBtn) {
          toggleBtn.innerText = `+${cast.length - 3} more`;
          toggleBtn.setAttribute("aria-expanded", "false");
        }
      }
    }

    function toggleCastExpanded(e) {
      if (e) {
        if (typeof e.preventDefault === "function") e.preventDefault();
        if (typeof e.stopPropagation === "function") e.stopPropagation();
      }
      isCastExpanded = !isCastExpanded;
      updateCastDisplay();
    }
    if (typeof window !== "undefined") {
      window.toggleCastExpanded = toggleCastExpanded;
    }

    function renderFilms(genre) {
      const container = document.getElementById("films-grid");
      container.innerHTML = "";

      const filtered = genre === "all" ? filmReviews : filmReviews.filter(f => (f.genres || []).includes(genre));

      if (filtered.length === 0) {
        container.innerHTML = '<p class="text-zinc-500 text-xs col-span-full text-center py-8 font-mono">No reviews available.</p>';
        return;
      }

      filtered.forEach((film, index) => {
        const stars = renderStars(film.rating);
        let ratingText = "";
        if (typeof film.rating === "number") {
          const val = (film.rating / 2).toFixed(film.rating % 2 === 0 ? 0 : 1);
          ratingText = `${val} / 5`;
        } else if (typeof film.stars === "number") {
          const val = film.stars.toFixed(film.stars % 1 === 0 ? 0 : 1);
          ratingText = `${val} / 5`;
        }
        const fallback = `https://placehold.co/300x420/2a1a15/e5dada?text=${encodeURIComponent(film.title)}`;
        const posterSrc = film.poster_path || fallback;
        const card = document.createElement("div");
        card.className = "bg-zinc-800/80 p-4 sm:p-5 rounded-2xl border border-zinc-700/60 hover:border-amber-500/50 transition-all flex space-x-4 sm:space-x-5 cursor-pointer group min-h-[210px] sm:min-h-[224px]";
        card.setAttribute("role", "button");
        card.setAttribute("tabindex", "0");
        card.setAttribute("aria-label", `${film.title || "Film"} review`);
        const filmIdStr = String(film.id ?? index);
        card.setAttribute("data-film-id", filmIdStr);
        if (film.title) card.setAttribute("data-film-title", film.title);

        card.onclick = () => openModal(film, card);
        card.onkeydown = (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openModal(film, card);
          }
        };

        card.innerHTML = `
          <div class="w-28 sm:w-36 h-40 sm:h-48 rounded-xl border border-zinc-700/80 flex-shrink-0 shadow-md overflow-hidden">
            <img src="${escapeHTML(posterSrc)}" alt="${escapeHTML(film.title || 'Film')} poster" class="w-full h-full object-cover" style="${film.poster_path ? getImagePositionStyle(film.poster_position, 'card') : ''}">
          </div>
          <div class="flex-1 min-w-0 flex flex-col py-0.5">
            <div class="flex-shrink-0">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[10px] sm:text-xs font-mono px-2 sm:px-2.5 py-0.5 sm:py-1 bg-amber-500/20 text-amber-300 rounded-md border border-amber-500/30 truncate">${escapeHTML((film.genres || []).join(' / ') || 'Uncategorized')}</span>
                <div class="flex items-center gap-2 flex-shrink-0">
                  <span class="text-amber-400 text-sm sm:text-base tracking-tight" title="${ratingText ? ratingText + ' stars' : ''}">${stars}</span>
                  ${ratingText ? `<span class="text-xs font-mono text-amber-300/80 px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/20 flex-shrink-0 whitespace-nowrap leading-tight">${ratingText}</span>` : ''}
                </div>
              </div>
              <h3 class="font-bold text-base sm:text-xl text-amber-100 group-hover:text-amber-400 transition-colors mt-2 leading-snug line-clamp-1">${escapeHTML(film.title)}</h3>
              <p class="text-xs sm:text-sm text-zinc-400 mt-1">${escapeHTML(film.year || '')}${film.year && film.director ? ' • ' : ''}${escapeHTML(film.director || (film.year ? '' : 'Unknown'))}</p>
            </div>
            <div class="flex-1 min-w-0 flex flex-col justify-center py-1 overflow-hidden">
              <p class="text-xs sm:text-sm text-zinc-300/85 line-clamp-3 sm:line-clamp-4 leading-relaxed">${escapeHTML(film.teaser || '')}</p>
            </div>
          </div>
        `;
        const img = card.querySelector('img');
        img.onerror = () => { img.onerror = null; resetImagePosition(img); img.src = fallback; };
        container.appendChild(card);
      });
    }

    function filterFilms() {
      const genre = document.getElementById("genre-filter").value;
      renderFilms(genre);
    }

    function openModal(film, sourceCard) {
      if (!film) return;

      const modalEl = document.getElementById("film-modal");
      const modalCard = document.getElementById("film-modal-card");
      if (!modalEl) return;

      // Find sourceCard in grid if not passed directly
      if (!sourceCard && typeof document.querySelector === "function") {
        if (film.id !== undefined && film.id !== null) {
          sourceCard = document.querySelector(`[data-film-id="${film.id}"]`);
        }
        if (!sourceCard && film.title) {
          sourceCard = document.querySelector(`[data-film-title="${escapeHTML(film.title)}"]`);
        }
      }

      currentFilmCard = sourceCard || null;
      currentFilmId = film.id ?? null;

      // Capture card position before revealing modal for smooth origin animation
      const firstRect = sourceCard ? measureElementRect(sourceCard) : null;

      if (modalCard) {
        cancelElementFlip(modalCard);
        if (modalCard._closeAnim) {
          try { modalCard._closeAnim.cancel(); } catch (e) {}
          modalCard._closeAnim = null;
        }
        modalCard._isClosing = false;
      }

      // Populate Poster
      const fallback = `https://placehold.co/100x140/2a1a15/e5dada?text=${encodeURIComponent(film.title)}`;
      const posterSrc = film.poster_path || fallback;
      const posterImg = document.getElementById("modal-poster");
      if (posterImg) {
        posterImg.onerror = () => { posterImg.onerror = null; resetImagePosition(posterImg); posterImg.src = fallback; };
        if (film.poster_path) {
          applyImagePosition(posterImg, film.poster_position, "modal");
        } else {
          resetImagePosition(posterImg);
        }
        posterImg.src = posterSrc;
        posterImg.alt = film.title || "Poster";
      }

      // Populate Title
      const titleEl = document.getElementById("modal-title");
      if (titleEl) titleEl.innerText = film.title || "Untitled";

      // Populate Meta (Year • Director)
      const metaEl = document.getElementById("modal-meta");
      if (metaEl) {
        const parts = [film.year, film.director ? `Directed by ${film.director}` : ""].filter(Boolean);
        metaEl.innerText = parts.join(" • ") || "Unknown";
      }

      // Populate Director specific field
      const directorEl = document.getElementById("modal-director");
      if (directorEl) {
        directorEl.innerText = film.director || "Unknown";
      }

      // Populate Genre
      const genreEl = document.getElementById("modal-genre");
      if (genreEl) {
        genreEl.innerText = (film.genres || []).join(" / ") || "Uncategorized";
      }

      // Populate Runtime if available in metadata
      const runtimeEl = document.getElementById("modal-runtime");
      if (runtimeEl) {
        const runtime = film.metadata && film.metadata.runtime;
        if (runtime) {
          runtimeEl.innerText = runtime;
          runtimeEl.classList.remove("hidden");
        } else {
          runtimeEl.classList.add("hidden");
        }
      }

      // Populate Stars & Rating
      const starsEl = document.getElementById("modal-stars");
      if (starsEl) {
        starsEl.innerText = renderStars(film.rating ?? 0);
      }
      const ratingNumEl = document.getElementById("modal-rating-num");
      if (ratingNumEl) {
        if (typeof film.rating === "number") {
          const val = (film.rating / 2).toFixed(film.rating % 2 === 0 ? 0 : 1);
          ratingNumEl.innerText = `${val} / 5`;
          ratingNumEl.classList.remove("hidden");
        } else {
          ratingNumEl.classList.add("hidden");
        }
      }

      // Populate Review
      const reviewEl = document.getElementById("modal-review");
      if (reviewEl) {
        reviewEl.innerText = film.review || "No review available.";
      }

      // Populate Cast (limited to 3 by default with toggle)
      currentFilmCast = Array.isArray(film.cast) ? film.cast.filter(Boolean) : [];
      isCastExpanded = false;
      updateCastDisplay();

      // Populate Letterboxd link (in left column)
      const lb = document.getElementById("modal-letterboxd");
      if (lb) {
        if (film.letterboxd_url) {
          lb.href = film.letterboxd_url;
          lb.classList.remove("hidden");
        } else {
          lb.classList.add("hidden");
        }
      }

      // Reset scroll position on review reading container and modal card
      if (typeof document.querySelector === "function") {
        const reviewScroll = document.querySelector(".film-modal-review-scroll");
        if (reviewScroll) reviewScroll.scrollTop = 0;
      }
      if (modalCard) modalCard.scrollTop = 0;

      // Reveal modal
      modalEl.classList.remove("hidden");
      modalEl.classList.add("is-open");

      // Smooth opening animation originating from the clicked film card
      if (modalCard && firstRect && !prefersReducedMotion() && typeof modalCard.animate === "function") {
        const lastRect = measureElementRect(modalCard);
        if (lastRect) {
          const dx = firstRect.cx - lastRect.cx;
          const dy = firstRect.cy - lastRect.cy;
          const sx = Math.max(0.05, firstRect.width / lastRect.width);
          const sy = Math.max(0.05, firstRect.height / lastRect.height);

          const openAnim = modalCard.animate(
            [
              {
                transformOrigin: "center center",
                transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
                opacity: 0.2
              },
              {
                transformOrigin: "center center",
                transform: "translate3d(0, 0, 0) scale(1, 1)",
                opacity: 1
              }
            ],
            {
              duration: PANEL_DURATION_MS,
              easing: PANEL_EASING,
              fill: "forwards"
            }
          );
          modalCard._flipAnim = openAnim;
          openAnim.onfinish = () => {
            if (modalCard._flipAnim === openAnim) modalCard._flipAnim = null;
          };
          openAnim.oncancel = () => {
            if (modalCard._flipAnim === openAnim) modalCard._flipAnim = null;
          };

          if (typeof modalEl.animate === "function") {
            const backdropAnim = modalEl.animate(
              [
                { opacity: 0 },
                { opacity: 1 }
              ],
              {
                duration: PANEL_DURATION_MS,
                easing: PANEL_EASING,
                fill: "forwards"
              }
            );
            modalEl._backdropAnim = backdropAnim;
            backdropAnim.onfinish = () => {
              if (modalEl._backdropAnim === backdropAnim) modalEl._backdropAnim = null;
            };
            backdropAnim.oncancel = () => {
              if (modalEl._backdropAnim === backdropAnim) modalEl._backdropAnim = null;
            };
          }
        }
      }
    }

    function closeModal() {
      const modalEl = document.getElementById("film-modal");
      const modalCard = document.getElementById("film-modal-card");
      if (!modalEl || modalEl.classList.contains("hidden")) return;
      if (modalCard && modalCard._isClosing) return;

      const finishClose = () => {
        if (modalCard) {
          modalCard._isClosing = false;
          if (modalCard._closeAnim) {
            try { modalCard._closeAnim.cancel(); } catch (e) {}
            modalCard._closeAnim = null;
          }
          if (modalCard._flipAnim) {
            try { modalCard._flipAnim.cancel(); } catch (e) {}
            modalCard._flipAnim = null;
          }
        }
        if (modalEl._backdropAnim) {
          try { modalEl._backdropAnim.cancel(); } catch (e) {}
          modalEl._backdropAnim = null;
        }
        modalEl.classList.add("hidden");
        modalEl.classList.remove("is-open");
        currentFilmCard = null;
        currentFilmId = null;
        isCastExpanded = false;
        currentFilmCast = [];
      };

      if (!modalCard || prefersReducedMotion() || typeof modalCard.animate !== "function") {
        finishClose();
        return;
      }

      modalCard._isClosing = true;

      // Cancel any ongoing animations on card or backdrop
      if (modalCard._flipAnim) {
        try { modalCard._flipAnim.cancel(); } catch (e) {}
        modalCard._flipAnim = null;
      }
      if (modalEl._backdropAnim) {
        try { modalEl._backdropAnim.cancel(); } catch (e) {}
        modalEl._backdropAnim = null;
      }

      // Find current live rect of source card in grid (accounting for grid scroll!)
      let targetCard = currentFilmCard;
      if (!targetCard || !targetCard.isConnected) {
        if (currentFilmId !== null && currentFilmId !== undefined && typeof document.querySelector === "function") {
          targetCard = document.querySelector(`[data-film-id="${currentFilmId}"]`);
        }
      }
      if (targetCard && targetCard.isConnected === false) {
        targetCard = null;
      }

      const currRect = measureElementRect(modalCard);
      const targetRect = targetCard ? measureElementRect(targetCard) : null;

      const isVisibleOnScreen = targetRect &&
        (targetRect.top + targetRect.height > 0) &&
        (targetRect.top < (window.innerHeight || document.documentElement.clientHeight)) &&
        (targetRect.left + targetRect.width > 0) &&
        (targetRect.left < (window.innerWidth || document.documentElement.clientWidth));

      let keyframes;
      if (currRect && targetRect && isVisibleOnScreen) {
        const dx = targetRect.cx - currRect.cx;
        const dy = targetRect.cy - currRect.cy;
        const sx = Math.max(0.05, targetRect.width / currRect.width);
        const sy = Math.max(0.05, targetRect.height / currRect.height);
        keyframes = [
          {
            transformOrigin: "center center",
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            opacity: 1
          },
          {
            transformOrigin: "center center",
            transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
            opacity: 0
          }
        ];
      } else {
        keyframes = [
          {
            transformOrigin: "center center",
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            opacity: 1
          },
          {
            transformOrigin: "center center",
            transform: "translate3d(0, 16px, 0) scale(0.96)",
            opacity: 0
          }
        ];
      }

      const closeAnim = modalCard.animate(keyframes, {
        duration: PANEL_DURATION_MS,
        easing: PANEL_EASING,
        fill: "forwards"
      });
      modalCard._closeAnim = closeAnim;

      if (typeof modalEl.animate === "function") {
        const backdropAnim = modalEl.animate(
          [
            { opacity: 1 },
            { opacity: 0 }
          ],
          {
            duration: PANEL_DURATION_MS,
            easing: PANEL_EASING,
            fill: "forwards"
          }
        );
        modalEl._backdropAnim = backdropAnim;
      }

      closeAnim.onfinish = finishClose;
      closeAnim.oncancel = finishClose;
    }

    function getProjectLinkIcon(title, url, explicitIcon) {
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

    // --- FEATURED WORK / PROJECTS EXPANDED BUBBLE VIEW ---
    function openProjectModal(project, sourceCard) {
      if (!project) return;

      const modalEl = document.getElementById("project-modal");
      const modalCard = document.getElementById("project-modal-card");
      if (!modalEl) return;

      // Find sourceCard in grid if not passed directly
      if (!sourceCard && typeof document.querySelector === "function") {
        if (project.id !== undefined && project.id !== null) {
          sourceCard = document.querySelector(`[data-project-id="${project.id}"]`);
        }
        if (!sourceCard && project.title) {
          sourceCard = document.querySelector(`[data-project-title="${escapeHTML(project.title)}"]`);
        }
      }

      currentProjectCard = sourceCard || null;
      currentProjectId = project.id ?? null;

      // Capture card position before revealing modal for smooth origin animation
      const firstRect = sourceCard ? measureElementRect(sourceCard) : null;

      if (modalCard) {
        cancelElementFlip(modalCard);
        if (modalCard._closeAnim) {
          try { modalCard._closeAnim.cancel(); } catch (e) {}
          modalCard._closeAnim = null;
        }
        modalCard._isClosing = false;
      }

      // Populate Image
      const imgEl = document.getElementById("project-modal-image");
      const placeholderEl = document.getElementById("project-modal-image-placeholder");
      if (imgEl && placeholderEl) {
        if (project.image_path) {
          imgEl.src = project.image_path;
          imgEl.alt = project.title || "Project preview";
          applyImagePosition(imgEl, project.image_position, "modal");
          imgEl.classList.remove("hidden");
          placeholderEl.classList.add("hidden");
          imgEl.onerror = () => {
            imgEl.classList.add("hidden");
            placeholderEl.classList.remove("hidden");
          };
        } else {
          imgEl.classList.add("hidden");
          placeholderEl.classList.remove("hidden");
        }
      }

      // Populate Title
      const titleEl = document.getElementById("project-modal-title");
      if (titleEl) titleEl.innerText = project.title || "Untitled Project";

      // Populate Tech Stack Tags
      const techContainer = document.getElementById("project-modal-tech-tags");
      const techSection = document.getElementById("project-modal-tech-section");
      if (techContainer) {
        techContainer.innerHTML = "";
        if (project.tech_stack) {
          const tags = project.tech_stack.split(/[,/]+/).map(t => t.trim()).filter(Boolean);
          if (tags.length) {
            tags.forEach(tag => {
              const pill = document.createElement("span");
              pill.className = "text-[10px] font-mono bg-amber-500/15 text-amber-300/90 px-2.5 py-0.5 rounded border border-amber-500/25";
              pill.innerText = tag;
              techContainer.appendChild(pill);
            });
          } else {
            const pill = document.createElement("span");
            pill.className = "text-[10px] font-mono bg-zinc-800 text-zinc-400 px-2.5 py-0.5 rounded border border-zinc-700";
            pill.innerText = project.tech_stack;
            techContainer.appendChild(pill);
          }
          if (techSection) techSection.classList.remove("hidden");
        } else {
          if (techSection) techSection.classList.add("hidden");
        }
      }

      // Populate Project Links
      const linksContainer = document.getElementById("project-modal-links-container");
      const linksSection = document.getElementById("project-modal-links-section");

      let resolvedLinks = [];
      if (Array.isArray(project.links) && project.links.length) {
        resolvedLinks = project.links.filter(l => l && l.url);
      } else {
        if (project.source_url) resolvedLinks.push({ title: "Source Code", url: project.source_url });
        if (project.live_url) resolvedLinks.push({ title: "Live Demo", url: project.live_url });
      }

      if (linksContainer) {
        linksContainer.innerHTML = "";
        resolvedLinks.forEach(link => {
          const a = document.createElement("a");
          a.href = link.url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.className = "inline-flex items-center gap-2 text-xs font-mono text-amber-400 hover:text-amber-300 hover:underline transition-colors group";
          a.setAttribute("role", "link");
          a.setAttribute("aria-label", `${link.title || "External Link"} (opens in a new tab)`);

          const iconClass = (link && link.icon) ? link.icon : getProjectLinkIcon(link.title, link.url);
          const icon = document.createElement("i");
          icon.className = `${iconClass} text-[11px] text-amber-500/70 group-hover:text-amber-300 transition-colors flex-shrink-0`;
          icon.setAttribute("aria-hidden", "true");

          const textSpan = document.createElement("span");
          textSpan.className = "truncate";
          textSpan.innerText = link.title || "Link";

          a.appendChild(icon);
          a.appendChild(textSpan);

          if (!iconClass.includes('arrow-up-right-from-square')) {
            const extIcon = document.createElement("i");
            extIcon.className = "fa-solid fa-arrow-up-right-from-square text-[9px] opacity-40 group-hover:opacity-100 transition-opacity ml-auto flex-shrink-0";
            extIcon.setAttribute("aria-hidden", "true");
            a.appendChild(extIcon);
          }
          linksContainer.appendChild(a);
        });
      }

      if (linksSection) {
        if (resolvedLinks.length > 0) {
          linksSection.classList.remove("hidden");
        } else {
          linksSection.classList.add("hidden");
        }
      }

      // Populate Full Description
      const descEl = document.getElementById("project-modal-desc");
      if (descEl) {
        descEl.innerText = project.description || "No project description provided.";
      }

      // Reset scroll position on description container and modal card
      if (typeof document.querySelector === "function") {
        const descScroll = document.querySelector(".project-modal-desc-scroll");
        if (descScroll) descScroll.scrollTop = 0;
      }
      if (modalCard) modalCard.scrollTop = 0;

      // Reveal modal
      modalEl.classList.remove("hidden");
      modalEl.classList.add("is-open");

      // Smooth opening animation originating from the clicked project card
      if (modalCard && firstRect && !prefersReducedMotion() && typeof modalCard.animate === "function") {
        const lastRect = measureElementRect(modalCard);
        if (lastRect) {
          const dx = firstRect.cx - lastRect.cx;
          const dy = firstRect.cy - lastRect.cy;
          const sx = Math.max(0.05, firstRect.width / lastRect.width);
          const sy = Math.max(0.05, firstRect.height / lastRect.height);

          const openAnim = modalCard.animate(
            [
              {
                transformOrigin: "center center",
                transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
                opacity: 0.2
              },
              {
                transformOrigin: "center center",
                transform: "translate3d(0, 0, 0) scale(1, 1)",
                opacity: 1
              }
            ],
            {
              duration: PANEL_DURATION_MS,
              easing: PANEL_EASING,
              fill: "forwards"
            }
          );
          modalCard._flipAnim = openAnim;
          openAnim.onfinish = () => {
            if (modalCard._flipAnim === openAnim) modalCard._flipAnim = null;
          };
          openAnim.oncancel = () => {
            if (modalCard._flipAnim === openAnim) modalCard._flipAnim = null;
          };

          if (typeof modalEl.animate === "function") {
            const backdropAnim = modalEl.animate(
              [
                { opacity: 0 },
                { opacity: 1 }
              ],
              {
                duration: PANEL_DURATION_MS,
                easing: PANEL_EASING,
                fill: "forwards"
              }
            );
            modalEl._backdropAnim = backdropAnim;
            backdropAnim.onfinish = () => {
              if (modalEl._backdropAnim === backdropAnim) modalEl._backdropAnim = null;
            };
            backdropAnim.oncancel = () => {
              if (modalEl._backdropAnim === backdropAnim) modalEl._backdropAnim = null;
            };
          }
        }
      }
    }

    function closeProjectModal() {
      const modalEl = document.getElementById("project-modal");
      const modalCard = document.getElementById("project-modal-card");
      if (!modalEl || modalEl.classList.contains("hidden")) return;
      if (modalCard && modalCard._isClosing) return;

      const finishClose = () => {
        if (modalCard) {
          modalCard._isClosing = false;
          if (modalCard._closeAnim) {
            try { modalCard._closeAnim.cancel(); } catch (e) {}
            modalCard._closeAnim = null;
          }
          if (modalCard._flipAnim) {
            try { modalCard._flipAnim.cancel(); } catch (e) {}
            modalCard._flipAnim = null;
          }
        }
        if (modalEl._backdropAnim) {
          try { modalEl._backdropAnim.cancel(); } catch (e) {}
          modalEl._backdropAnim = null;
        }
        modalEl.classList.add("hidden");
        modalEl.classList.remove("is-open");
        currentProjectCard = null;
        currentProjectId = null;
      };

      if (!modalCard || prefersReducedMotion() || typeof modalCard.animate !== "function") {
        finishClose();
        return;
      }

      modalCard._isClosing = true;

      // Cancel any ongoing animations on card or backdrop
      if (modalCard._flipAnim) {
        try { modalCard._flipAnim.cancel(); } catch (e) {}
        modalCard._flipAnim = null;
      }
      if (modalEl._backdropAnim) {
        try { modalEl._backdropAnim.cancel(); } catch (e) {}
        modalEl._backdropAnim = null;
      }

      // Find current live rect of source card in grid (accounting for grid scroll!)
      let targetCard = currentProjectCard;
      if (!targetCard || !targetCard.isConnected) {
        if (currentProjectId !== null && currentProjectId !== undefined && typeof document.querySelector === "function") {
          targetCard = document.querySelector(`[data-project-id="${currentProjectId}"]`);
        }
      }
      if (targetCard && targetCard.isConnected === false) {
        targetCard = null;
      }

      const currRect = measureElementRect(modalCard);
      const targetRect = targetCard ? measureElementRect(targetCard) : null;

      const isVisibleOnScreen = targetRect &&
        (targetRect.top + targetRect.height > 0) &&
        (targetRect.top < (window.innerHeight || document.documentElement.clientHeight)) &&
        (targetRect.left + targetRect.width > 0) &&
        (targetRect.left < (window.innerWidth || document.documentElement.clientWidth));

      let keyframes;
      if (currRect && targetRect && isVisibleOnScreen) {
        const dx = targetRect.cx - currRect.cx;
        const dy = targetRect.cy - currRect.cy;
        const sx = Math.max(0.05, targetRect.width / currRect.width);
        const sy = Math.max(0.05, targetRect.height / currRect.height);
        keyframes = [
          {
            transformOrigin: "center center",
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            opacity: 1
          },
          {
            transformOrigin: "center center",
            transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
            opacity: 0
          }
        ];
      } else {
        keyframes = [
          {
            transformOrigin: "center center",
            transform: "translate3d(0, 0, 0) scale(1, 1)",
            opacity: 1
          },
          {
            transformOrigin: "center center",
            transform: "translate3d(0, 16px, 0) scale(0.96)",
            opacity: 0
          }
        ];
      }

      const closeAnim = modalCard.animate(keyframes, {
        duration: PANEL_DURATION_MS,
        easing: PANEL_EASING,
        fill: "forwards"
      });
      modalCard._closeAnim = closeAnim;

      if (typeof modalEl.animate === "function") {
        const backdropAnim = modalEl.animate(
          [
            { opacity: 1 },
            { opacity: 0 }
          ],
          {
            duration: PANEL_DURATION_MS,
            easing: PANEL_EASING,
            fill: "forwards"
          }
        );
        modalEl._backdropAnim = backdropAnim;
      }

      closeAnim.onfinish = finishClose;
      closeAnim.oncancel = finishClose;
    }

    // --- CONTACT FORM DRAFT & CAPTCHA (CLOUDFLARE TURNSTILE) ---
    let contactDraft = { name: '', email: '', message: '' };
    let isSubmittingContact = false;
    let feedbackTimer = null;
    let turnstileWidgetId = null;
    let turnstileSiteKey = null;

    function saveContactDraft() {
      const nameInput = document.getElementById("contact-name");
      const emailInput = document.getElementById("contact-email");
      const messageInput = document.getElementById("contact-message");
      if (nameInput || emailInput || messageInput) {
        contactDraft = {
          name: nameInput ? nameInput.value : '',
          email: emailInput ? emailInput.value : '',
          message: messageInput ? messageInput.value : ''
        };
        try {
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.setItem('hifi_contact_draft', JSON.stringify(contactDraft));
          }
        } catch (_) {}
      }
    }

    function restoreContactDraft() {
      let draft = contactDraft;
      if (!draft.name && !draft.email && !draft.message) {
        try {
          if (typeof sessionStorage !== 'undefined') {
            const stored = sessionStorage.getItem('hifi_contact_draft');
            if (stored) draft = JSON.parse(stored) || contactDraft;
          }
        } catch (_) {}
      }
      const nameInput = document.getElementById("contact-name");
      const emailInput = document.getElementById("contact-email");
      const messageInput = document.getElementById("contact-message");
      if (nameInput && draft.name !== undefined && !nameInput.value) nameInput.value = draft.name;
      if (emailInput && draft.email !== undefined && !emailInput.value) emailInput.value = draft.email;
      if (messageInput && draft.message !== undefined && !messageInput.value) messageInput.value = draft.message;
    }

    function clearContactDraft() {
      contactDraft = { name: '', email: '', message: '' };
      try {
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.removeItem('hifi_contact_draft');
        }
      } catch (_) {}
    }

    function setupContactDraft() {
      restoreContactDraft();
      ['contact-name', 'contact-email', 'contact-message'].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
          el.addEventListener('input', saveContactDraft);
          el.addEventListener('change', saveContactDraft);
        }
      });
    }

    function showFormFeedback(message, isError = false) {
      const feedback = document.getElementById("form-feedback");
      if (!feedback) return;
      if (feedbackTimer) {
        clearTimeout(feedbackTimer);
        feedbackTimer = null;
      }
      feedback.textContent = message;
      feedback.classList.remove("hidden", "text-emerald-400", "text-red-400");
      feedback.classList.add(isError ? "text-red-400" : "text-emerald-400");
      if (!isError) {
        feedbackTimer = setTimeout(() => {
          feedback.classList.add("hidden");
          feedbackTimer = null;
        }, 6000);
      }
    }

    async function getTurnstileSiteKey() {
      if (turnstileSiteKey) return turnstileSiteKey;
      try {
        const res = await fetch('/api/contact/config', { cache: 'no-store' });
        if (res.ok) {
          const cfg = await res.json();
          if (cfg && cfg.siteKey) {
            turnstileSiteKey = cfg.siteKey;
            return turnstileSiteKey;
          }
        }
      } catch (_) {}
      turnstileSiteKey = '1x00000000000000000000AA'; // Cloudflare testing dummy pass key
      return turnstileSiteKey;
    }

    function renderTurnstileWidget() {
      const container = document.getElementById("turnstile-container");
      if (!container) return;
      const statusEl = document.getElementById("captcha-modal-status");

      if (typeof window === 'undefined' || !window.turnstile) {
        if (statusEl) statusEl.textContent = "Loading verification service...";
        let attempts = 0;
        const interval = setInterval(() => {
          attempts++;
          if (window && window.turnstile) {
            clearInterval(interval);
            renderTurnstileWidget();
          } else if (attempts > 50) {
            clearInterval(interval);
            if (statusEl) {
              statusEl.innerHTML = '<span class="text-red-400">Verification service could not load.</span> <button type="button" onclick="renderTurnstileWidget()" class="underline text-amber-300 ml-1">Retry</button>';
            }
          }
        }, 100);
        return;
      }

      getTurnstileSiteKey().then(siteKey => {
        if (turnstileWidgetId !== null) {
          try {
            window.turnstile.reset(turnstileWidgetId);
            if (statusEl) statusEl.textContent = "";
            return;
          } catch (_) {
            turnstileWidgetId = null;
          }
        }
        container.innerHTML = "";
        if (statusEl) statusEl.textContent = "";
        try {
          turnstileWidgetId = window.turnstile.render(container, {
            sitekey: siteKey,
            theme: "dark",
            callback: onTurnstileSuccess,
            "expired-callback": onTurnstileExpired,
            "error-callback": onTurnstileError
          });
        } catch (e) {
          console.error("Turnstile render error:", e);
          if (statusEl) statusEl.textContent = "Failed to initialize verification. Please try again.";
        }
      });
    }

    function onTurnstileSuccess(token) {
      const statusEl = document.getElementById("captcha-modal-status");
      if (statusEl) statusEl.textContent = "✓ Verified. Transmitting message...";
      submitContactForm(token);
    }

    function onTurnstileExpired() {
      const statusEl = document.getElementById("captcha-modal-status");
      if (statusEl) statusEl.textContent = "Verification expired. Resetting...";
      if (typeof window !== 'undefined' && window.turnstile && turnstileWidgetId !== null) {
        try { window.turnstile.reset(turnstileWidgetId); } catch (_) {}
      }
    }

    function onTurnstileError() {
      const statusEl = document.getElementById("captcha-modal-status");
      if (statusEl) {
        statusEl.innerHTML = '<span class="text-red-400">Verification challenge failed.</span> <button type="button" onclick="retryTurnstile()" class="underline text-amber-300 ml-1">Retry</button>';
      }
    }

    function retryTurnstile() {
      if (typeof window !== 'undefined' && window.turnstile && turnstileWidgetId !== null) {
        try { window.turnstile.reset(turnstileWidgetId); } catch (_) {}
      } else {
        renderTurnstileWidget();
      }
    }

    function openCaptchaModal() {
      saveContactDraft();
      const modal = document.getElementById("captcha-modal");
      if (!modal) return;
      modal.classList.remove("hidden");

      const statusEl = document.getElementById("captcha-modal-status");
      if (statusEl) statusEl.textContent = "";

      renderTurnstileWidget();
    }

    function closeCaptchaModal() {
      const modal = document.getElementById("captcha-modal");
      if (modal) modal.classList.add("hidden");

      const statusEl = document.getElementById("captcha-modal-status");
      if (statusEl) statusEl.textContent = "";

      // Ensure form fields are preserved
      restoreContactDraft();

      if (!isSubmittingContact) {
        const submitBtn = document.getElementById("contact-submit");
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Send Transmission";
        }
      }

      // Reset Turnstile widget so next opening is fresh
      if (typeof window !== 'undefined' && window.turnstile && turnstileWidgetId !== null) {
        try { window.turnstile.reset(turnstileWidgetId); } catch (_) {}
      }
    }

    async function submitContactForm(token) {
      if (isSubmittingContact) return;
      isSubmittingContact = true;

      const submitBtn = document.getElementById("contact-submit");
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Sending...";
      }

      const form = document.getElementById("contact-form");
      const nameInput = document.getElementById("contact-name");
      const emailInput = document.getElementById("contact-email");
      const messageInput = document.getElementById("contact-message");
      const websiteInput = document.getElementById("contact-website");

      const name = nameInput ? nameInput.value.trim() : (contactDraft.name || "");
      const email = emailInput ? emailInput.value.trim() : (contactDraft.email || "");
      const message = messageInput ? messageInput.value.trim() : (contactDraft.message || "");
      const website = websiteInput ? websiteInput.value : "";

      try {
        const res = await fetch("/api/contact", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, email, message, website, turnstileToken: token })
        });
        let data = {};
        try {
          data = await res.json();
        } catch (_) {}

        if (!res.ok) {
          closeCaptchaModal();
          restoreContactDraft();
          showFormFeedback(`✕ ${data.error || "Unable to send your message right now. Please try again."}`, true);
          return;
        }

        // Successfully delivered: close modal, clear draft, reset form
        closeCaptchaModal();
        clearContactDraft();
        if (form && typeof form.reset === "function") form.reset();
        showFormFeedback("✓ Message sent successfully! I'll get back to you soon.", false);
      } catch (err) {
        closeCaptchaModal();
        restoreContactDraft();
        showFormFeedback("✕ Network error. Please check your connection and try again.", true);
      } finally {
        isSubmittingContact = false;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Send Transmission";
        }
      }
    }

    function handleFormSubmit(e) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (isSubmittingContact) return;

      const form = e ? e.target : document.getElementById("contact-form");
      const nameInput = document.getElementById("contact-name") || (form && form.querySelector('input[name="name"], input[type="text"]'));
      const emailInput = document.getElementById("contact-email") || (form && form.querySelector('input[name="email"], input[type="email"]'));
      const messageInput = document.getElementById("contact-message") || (form && form.querySelector('textarea[name="message"], textarea'));

      const name = nameInput ? nameInput.value.trim() : "";
      const email = emailInput ? emailInput.value.trim() : "";
      const message = messageInput ? messageInput.value.trim() : "";

      if (!name) {
        showFormFeedback("✕ Please enter your name.", true);
        if (nameInput) nameInput.focus();
        return;
      }
      if (name.length > 100) {
        showFormFeedback("✕ Name must be at most 100 characters.", true);
        if (nameInput) nameInput.focus();
        return;
      }
      if (!email || email.length > 254 || !/^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]{2,}$/.test(email) || email.includes("..")) {
        showFormFeedback("✕ Please enter a valid email address.", true);
        if (emailInput) emailInput.focus();
        return;
      }
      if (!message) {
        showFormFeedback("✕ Please enter a message.", true);
        if (messageInput) messageInput.focus();
        return;
      }
      if (message.length > 5000) {
        showFormFeedback("✕ Message must be at most 5000 characters.", true);
        if (messageInput) messageInput.focus();
        return;
      }

      // Valid form fields: save draft and open CAPTCHA verification modal
      saveContactDraft();
      openCaptchaModal();
    }

    if (typeof window !== 'undefined') {
      window.openCaptchaModal = openCaptchaModal;
      window.closeCaptchaModal = closeCaptchaModal;
      window.saveContactDraft = saveContactDraft;
      window.restoreContactDraft = restoreContactDraft;
      window.clearContactDraft = clearContactDraft;
      window.handleFormSubmit = handleFormSubmit;
      window.retryTurnstile = retryTurnstile;
    }

    // --- DESKTOP-ONLY INTERACTIVE PANEL ZOOM, BLUR & DIRECTIONAL DOCKING ---
    function animateBackdrop(show, skipAnimation = false) {
      const backdrop = document.getElementById("panel-zoom-backdrop");
      if (!backdrop) return;

      if (backdrop._backdropAnim) {
        try { backdrop._backdropAnim.cancel(); } catch (e) {}
        backdrop._backdropAnim = null;
      }

      if (show) {
        backdrop.classList.remove("hidden", "is-closing");
        backdrop.classList.add("is-active");
        backdrop.setAttribute("aria-hidden", "false");

        if (!skipAnimation && !prefersReducedMotion() && typeof backdrop.animate === "function") {
          const anim = backdrop.animate(
            [
              { opacity: 0 },
              { opacity: 1 }
            ],
            { duration: BACKDROP_DURATION_MS, easing: PANEL_EASING }
          );
          backdrop._backdropAnim = anim;
          anim.onfinish = () => {
            if (backdrop._backdropAnim === anim) backdrop._backdropAnim = null;
          };
          anim.oncancel = () => {
            if (backdrop._backdropAnim === anim) backdrop._backdropAnim = null;
          };
        }
      } else {
        backdrop.classList.remove("is-active");
        backdrop.setAttribute("aria-hidden", "true");

        if (!skipAnimation && !prefersReducedMotion() && typeof backdrop.animate === "function") {
          backdrop.classList.remove("hidden");
          backdrop.classList.add("is-closing");
          const anim = backdrop.animate(
            [
              { opacity: 1 },
              { opacity: 0 }
            ],
            { duration: BACKDROP_DURATION_MS, easing: PANEL_EASING }
          );
          backdrop._backdropAnim = anim;
          anim.onfinish = () => {
            if (backdrop._backdropAnim === anim) {
              backdrop._backdropAnim = null;
              if (!panelZoomState.activePanel) {
                backdrop.classList.remove("is-closing");
                backdrop.classList.add("hidden");
              }
            }
          };
          anim.oncancel = () => {
            if (backdrop._backdropAnim === anim) backdrop._backdropAnim = null;
          };
        } else {
          backdrop.classList.remove("is-closing");
          backdrop.classList.add("hidden");
        }
      }
    }

    function applyPanelSlotOrder() {
      const turntableSlot = document.getElementById("turntable-slot");
      const infoSlot = document.getElementById("info-slot");

      const turntableSide = panelZoomState.slots.left === "turntable" ? "left" : "right";
      const infoSide = panelZoomState.slots.left === "info" ? "left" : "right";

      if (turntableSlot) {
        turntableSlot.setAttribute("data-slot-side", turntableSide);
      }
      if (infoSlot) {
        infoSlot.setAttribute("data-slot-side", infoSide);
      }

      // Update active-side indicator on directional docking buttons
      ["turntable", "info"].forEach(panelKey => {
        const currentSide = panelZoomState.slots.left === panelKey ? "left" : "right";
        const controls = document.getElementById(`dock-controls-${panelKey}`);
        if (!controls) return;
        controls.querySelectorAll(".panel-dock-btn").forEach(btn => {
          const dir = btn.getAttribute("data-dock-direction");
          btn.classList.toggle("is-current-side", dir === currentSide);
        });
      });
    }

    function zoomPanel(panelKey) {
      if (!isDesktopViewport()) return;
      if (panelKey !== "turntable" && panelKey !== "info") return;
      if (panelZoomState.activePanel === panelKey) return;

      // If another panel was active, reset its zoom state first without altering slot order
      if (panelZoomState.activePanel) {
        closeZoomedPanel({ skipAnimation: true });
      }

      const zoomFrame = document.getElementById(`zoom-frame-${panelKey}`);
      const panelEl = document.getElementById(`panel-${panelKey}`);
      const expandBtn = document.getElementById(`expand-btn-${panelKey}`);
      const closeBtn = document.getElementById(`close-zoom-${panelKey}`);
      const dockControls = document.getElementById(`dock-controls-${panelKey}`);

      // Capture First rect (including any in-flight transform if interrupted)
      const firstRect = measureElementRect(panelEl);
      cancelElementFlip(panelEl);
      cancelElementFlip(dockControls);

      // Preserve underlying grid slot heights so neither the other panel nor page vertical flow shifts
      const turntableSlot = document.getElementById("turntable-slot");
      const infoSlot = document.getElementById("info-slot");
      if (turntableSlot) {
        turntableSlot.style.minHeight = `${turntableSlot.offsetHeight}px`;
      }
      if (infoSlot) {
        infoSlot.style.minHeight = `${infoSlot.offsetHeight}px`;
      }

      panelZoomState.activePanel = panelKey;
      applyPanelSlotOrder();

      animateBackdrop(true);

      if (zoomFrame) {
        zoomFrame.classList.add("is-zoomed");
      }
      if (panelEl) {
        panelEl.classList.add("is-panel-zoomed");
      }
      if (expandBtn) {
        expandBtn.classList.add("hidden");
        expandBtn.classList.remove("lg:inline-flex");
      }
      if (closeBtn) {
        closeBtn.classList.remove("hidden");
      }
      if (dockControls) {
        dockControls.classList.remove("hidden");
      }

      document.body.classList.add("has-zoomed-panel");
      document.body.setAttribute("data-zoomed-panel", panelKey);

      // Measure Last rect in centered zoomed layout and play FLIP transition
      const lastRect = measureElementRect(panelEl);
      const flipResult = runFlipAnimation(panelEl, firstRect, lastRect);

      if (dockControls && !prefersReducedMotion() && typeof dockControls.animate === "function") {
        const startDx = flipResult ? flipResult.dx * 0.4 : 0;
        const startDy = flipResult ? Math.max(10, flipResult.dy * 0.25) : 12;
        const dockAnim = dockControls.animate(
          [
            { opacity: 0, transform: `translate3d(${startDx}px, ${startDy}px, 0) scale(0.92)` },
            { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" }
          ],
          { duration: PANEL_DURATION_MS, easing: PANEL_EASING }
        );
        dockControls._flipAnim = dockAnim;
        const cleanDock = () => {
          if (dockControls._flipAnim === dockAnim) dockControls._flipAnim = null;
        };
        dockAnim.onfinish = cleanDock;
        dockAnim.oncancel = cleanDock;
      }
    }

    function closeZoomedPanel(options = {}) {
      const skipAnimation = Boolean(options && options.skipAnimation);
      const activeKey = panelZoomState.activePanel;
      const otherKey = activeKey === "turntable" ? "info" : (activeKey === "info" ? "turntable" : null);

      const activePanelEl = activeKey ? document.getElementById(`panel-${activeKey}`) : null;
      const otherPanelEl = otherKey ? document.getElementById(`panel-${otherKey}`) : null;

      // Capture First rects before leaving zoomed layout (unless already provided by dockZoomedPanel)
      const activeFirstRect = !skipAnimation
        ? (options.activeFirstRect || measureElementRect(activePanelEl))
        : null;
      const otherFirstRect = !skipAnimation
        ? (options.otherFirstRect || measureElementRect(otherPanelEl))
        : null;

      if (activePanelEl) cancelElementFlip(activePanelEl);
      if (otherPanelEl) cancelElementFlip(otherPanelEl);

      panelZoomState.activePanel = null;

      ["turntable", "info"].forEach(panelKey => {
        const zoomFrame = document.getElementById(`zoom-frame-${panelKey}`);
        const panelEl = document.getElementById(`panel-${panelKey}`);
        const expandBtn = document.getElementById(`expand-btn-${panelKey}`);
        const closeBtn = document.getElementById(`close-zoom-${panelKey}`);
        const dockControls = document.getElementById(`dock-controls-${panelKey}`);

        if (dockControls) {
          cancelElementFlip(dockControls);
          dockControls.classList.add("hidden");
        }
        if (zoomFrame) {
          zoomFrame.classList.remove("is-zoomed");
        }
        if (panelEl) {
          panelEl.classList.remove("is-panel-zoomed");
        }
        if (expandBtn) {
          expandBtn.classList.remove("hidden");
          expandBtn.classList.add("lg:inline-flex");
        }
        if (closeBtn) {
          closeBtn.classList.add("hidden");
        }
      });

      const turntableSlot = document.getElementById("turntable-slot");
      const infoSlot = document.getElementById("info-slot");
      if (turntableSlot) {
        turntableSlot.style.minHeight = "";
      }
      if (infoSlot) {
        infoSlot.style.minHeight = "";
      }

      document.body.classList.remove("has-zoomed-panel");
      document.body.removeAttribute("data-zoomed-panel");

      applyPanelSlotOrder();
      animateBackdrop(false, skipAnimation);

      if (!skipAnimation) {
        const activeLastRect = measureElementRect(activePanelEl);
        const otherLastRect = measureElementRect(otherPanelEl);

        runFlipAnimation(activePanelEl, activeFirstRect, activeLastRect, { zIndex: 40 });
        runFlipAnimation(otherPanelEl, otherFirstRect, otherLastRect, { zIndex: 36 });
      }

      syncBubbleHeights();
    }

    function dockZoomedPanel(direction) {
      if (!panelZoomState.activePanel) return;
      if (direction !== "left" && direction !== "right") return;

      const activePanel = panelZoomState.activePanel;
      const otherPanel = activePanel === "turntable" ? "info" : "turntable";

      const activePanelEl = document.getElementById(`panel-${activePanel}`);
      const otherPanelEl = document.getElementById(`panel-${otherPanel}`);

      // Capture First rects before updating slot order so both the active panel and swapped panel animate
      const activeFirstRect = measureElementRect(activePanelEl);
      const otherFirstRect = measureElementRect(otherPanelEl);

      if (direction === "left") {
        panelZoomState.slots.left = activePanel;
        panelZoomState.slots.right = otherPanel;
      } else {
        panelZoomState.slots.right = activePanel;
        panelZoomState.slots.left = otherPanel;
      }

      closeZoomedPanel({ activeFirstRect, otherFirstRect });
    }

    function setupPanelZoomAndDocking() {
      applyPanelSlotOrder();

      if (setupPanelZoomAndDocking._initialized) return;
      setupPanelZoomAndDocking._initialized = true;

      // Escape key closes higher-priority modals first, then closes zoomed panel
      document.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;

        const captchaModal = document.getElementById("captcha-modal");
        if (captchaModal && !captchaModal.classList.contains("hidden")) {
          closeCaptchaModal();
          return;
        }

        const projectModal = document.getElementById("project-modal");
        if (projectModal && !projectModal.classList.contains("hidden")) {
          closeProjectModal();
          return;
        }

        const filmModal = document.getElementById("film-modal");
        if (filmModal && !filmModal.classList.contains("hidden")) {
          closeModal();
          return;
        }

        if (panelZoomState.activePanel) {
          e.preventDefault();
          closeZoomedPanel();
        }
      });

      // Backdrop click outside card closes modals
      const captchaModal = document.getElementById("captcha-modal");
      if (captchaModal) {
        captchaModal.addEventListener("click", (e) => {
          if (e.target === captchaModal) {
            closeCaptchaModal();
          }
        });
      }

      const projectModal = document.getElementById("project-modal");
      if (projectModal) {
        projectModal.addEventListener("click", (e) => {
          if (e.target === projectModal) {
            closeProjectModal();
          }
        });
      }

      const filmModal = document.getElementById("film-modal");
      if (filmModal) {
        filmModal.addEventListener("click", (e) => {
          if (e.target === filmModal) {
            closeModal();
          }
        });
      }

      // Safely exit zoom mode if viewport changes from desktop to mobile/narrow
      const desktopMediaQuery = window.matchMedia("(min-width: 1024px)");
      const handleViewportChange = () => {
        if (!isDesktopViewport() && panelZoomState.activePanel) {
          closeZoomedPanel({ skipAnimation: true });
        }
      };

      if (typeof desktopMediaQuery.addEventListener === "function") {
        desktopMediaQuery.addEventListener("change", handleViewportChange);
      } else if (typeof desktopMediaQuery.addListener === "function") {
        desktopMediaQuery.addListener(handleViewportChange);
      }
      window.addEventListener("resize", handleViewportChange);
    }

    // --- BUBBLE HEIGHT HARMONIZATION (Desktop >= 1024px) ---
    function syncBubbleHeights() {
      const turntablePanel = document.getElementById("panel-turntable");
      const infoPanel = document.getElementById("panel-info");
      if (!turntablePanel || !infoPanel) return;

      // Do not overwrite reference height while either panel is actively zoomed
      if (turntablePanel.classList.contains("is-panel-zoomed") || infoPanel.classList.contains("is-panel-zoomed")) {
        return;
      }

      if (window.innerWidth >= 1024) {
        const turntableHeight = Math.round(turntablePanel.getBoundingClientRect().height);
        if (turntableHeight > 0) {
          document.documentElement.style.setProperty("--turntable-height", `${turntableHeight}px`);
        }
      } else {
        document.documentElement.style.removeProperty("--turntable-height");
      }
    }

    function setupBubbleHeightSync() {
      const turntablePanel = document.getElementById("panel-turntable");
      if (!turntablePanel) return;

      syncBubbleHeights();

      if (typeof window.ResizeObserver === "function") {
        const observer = new ResizeObserver(() => {
          syncBubbleHeights();
        });
        observer.observe(turntablePanel);
      }

      window.addEventListener("resize", syncBubbleHeights);
    }

    if (typeof window !== "undefined") {
      window.openProjectModal = openProjectModal;
      window.closeProjectModal = closeProjectModal;
      window.getCardDescription = getCardDescription;
      window.getProjectLinkIcon = getProjectLinkIcon;
      window.setupVolumeSliderTouch = setupVolumeSliderTouch;
      window.handleVolumeInput = handleVolumeInput;
      window.renderProjects = renderProjects;
    }
