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

    // --- FILM REVIEWS (loaded from API instead of hardcoded) ---
    let filmReviews = [];

    // --- STATE MANAGEMENT ---
    let currentRecord = "about";
    let isPlaying = false;
    let audioSFXEnabled = false;
    let audioCtx = null;
    let noiseNode = null;
    let audioElement = null;
    let crackleVolume = 0.5;

    // Escape API-provided text before inserting it into HTML
    function escapeHTML(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // --- INITIALIZATION ---
    window.onload = function() {
      if (location.protocol === 'file:') {
        console.warn('Opened via file:// — reviews and music need the server. Run `npm start` and open http://localhost:3000');
      }
      loadFilms();
      loadCurrentTrack();
      loadSettings();
      setupDragAndDrop();
    };

    // --- LOAD SITE SETTINGS (vinyl crackle defaults) FROM API ---
    async function loadSettings() {
      try {
        const res = await fetch('/api/settings');
        if (!res.ok) return;
        const s = await res.json();
        if (typeof s.crackle_volume === 'number') crackleVolume = s.crackle_volume;
        if (s.crackle_enabled && !audioSFXEnabled) toggleAudioCrackle();
      } catch (err) {
        console.log('Could not load settings.');
      }
    }

    // --- LOAD FILMS FROM API ---
    async function loadFilms() {
      try {
        const res = await fetch('/api/films');
        if (res.ok) {
          filmReviews = await res.json();
        }
      } catch (err) {
        console.log('Could not load films from API, using empty list.');
      }
      renderFilms("all");
      populateGenreFilter();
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
        const res = await fetch('/api/tracks/current');
        if (!res.ok) return;
        const track = await res.json();
        if (track && track.audio_path) {
          audioElement = document.getElementById('music-player');
          if (audioElement) {
            audioElement.src = track.audio_path;
            // Show track info
            const titleEl = document.getElementById('track-title');
            const artistEl = document.getElementById('track-artist');
            const infoEl = document.getElementById('track-info');
            if (titleEl) titleEl.textContent = track.title || 'Unknown Track';
            if (artistEl) artistEl.textContent = track.artist || '';
            if (infoEl) infoEl.classList.remove('hidden');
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
      if (currentRecord === key && isPlaying) return;

      currentRecord = key;
      const data = recordData[key];

      // Update Label Styling on Platter
      const label = document.getElementById("platter-label");
      const labelTitle = document.getElementById("platter-label-title");
      labelTitle.innerText = data.title;
      
      // Update label color class
      label.className = `w-1/3 h-1/3 rounded-full border-2 border-amber-500/40 flex flex-col items-center justify-center text-center p-1 text-[10px] font-bold text-zinc-950 shadow-inner transition-colors duration-500 ${data.color}`;

      // Update Page Display Content
      document.querySelectorAll(".page-content").forEach(el => el.classList.add("hidden"));
      document.getElementById(`page-${key}`).classList.remove("hidden");
      document.getElementById("current-badge").innerText = data.badge;

      // Automatically play record on cue
      if (!isPlaying) {
        startPlayback();
      }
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
      isPlaying = true;
      document.getElementById("platter-vinyl").classList.add("spinning");
      document.getElementById("tonearm").classList.add("playing");
      
      const playIcon = document.getElementById("play-icon");
      playIcon.className = "fa-solid fa-pause text-amber-400 text-sm";

      document.getElementById("status-text").innerText = "PLAYING";
      document.getElementById("status-text").className = "text-emerald-400 font-bold";

      if (audioSFXEnabled) {
        startCrackleAudio();
      }

      // Play music track if loaded
      if (audioElement && audioElement.src) {
        audioElement.play().catch(e => console.log('Audio autoplay blocked — click play again.'));
      }
    }

    function stopPlayback() {
      isPlaying = false;
      document.getElementById("platter-vinyl").classList.remove("spinning");
      document.getElementById("tonearm").classList.remove("playing");
      
      const playIcon = document.getElementById("play-icon");
      playIcon.className = "fa-solid fa-play text-amber-400 text-sm ml-0.5";

      document.getElementById("status-text").innerText = "STOPPED";
      document.getElementById("status-text").className = "text-amber-300";

      stopCrackleAudio();

      // Pause music track
      if (audioElement) {
        audioElement.pause();
      }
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

        // Generate Pink Noise Buffer for vinyl warm hiss
        const bufferSize = audioCtx.sampleRate * 2;
        const noiseBuffer = audioCtx.createBuffer(1, bufferSize, audioCtx.sampleRate);
        const output = noiseBuffer.getChannelData(0);

        let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
        for (let i = 0; i < bufferSize; i++) {
          let white = Math.random() * 2 - 1;
          b0 = 0.99886 * b0 + white * 0.0555179;
          b1 = 0.99332 * b1 + white * 0.0750759;
          b2 = 0.96900 * b2 + white * 0.1538520;
          b3 = 0.86650 * b3 + white * 0.3104856;
          b4 = 0.55000 * b4 + white * 0.5329522;
          b5 = -0.7616 * b5 - white * 0.0168980;
          output[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
          output[i] *= 0.015; // Low volume crackle
          b6 = white * 0.115926;
        }

        noiseNode = audioCtx.createBufferSource();
        noiseNode.buffer = noiseBuffer;
        noiseNode.loop = true;

        // Lowpass filter for analog warmth
        const filter = audioCtx.createBiquadFilter();
        filter.type = "lowpass";
        filter.frequency.value = 1200;

        // Volume from site settings (0–1), independent of the music track
        const gain = audioCtx.createGain();
        gain.gain.value = crackleVolume * 2;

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

    // --- FILM REVIEWS RENDER & MODAL ---
    function renderFilms(genre) {
      const container = document.getElementById("films-grid");
      container.innerHTML = "";

      const filtered = genre === "all" ? filmReviews : filmReviews.filter(f => (f.genres || []).includes(genre));

      if (filtered.length === 0) {
        container.innerHTML = '<p class="text-zinc-500 text-xs col-span-2 text-center py-8 font-mono">No reviews available.</p>';
        return;
      }

      filtered.forEach(film => {
        const stars = renderStars(film.rating);
        const fallback = `https://placehold.co/100x140/2a1a15/e5dada?text=${encodeURIComponent(film.title)}`;
        const posterSrc = film.poster_path || fallback;
        const card = document.createElement("div");
        card.className = "bg-zinc-800/80 p-3 rounded-xl border border-zinc-700/60 hover:border-amber-500/50 transition-all flex space-x-3 cursor-pointer group";
        card.onclick = () => openModal(film);

        card.innerHTML = `
          <img src="${escapeHTML(posterSrc)}" class="w-16 h-20 object-cover rounded-md border border-zinc-700 flex-shrink-0">
          <div class="flex flex-col justify-between overflow-hidden">
            <div>
              <div class="flex items-center justify-between">
                <span class="text-[9px] font-mono px-1.5 py-0.2 bg-amber-500/20 text-amber-300 rounded">${escapeHTML((film.genres || []).join(' / ') || 'Uncategorized')}</span>
                <span class="text-amber-400 text-xs tracking-tighter">${stars}</span>
              </div>
              <h3 class="font-bold text-sm text-amber-100 group-hover:text-amber-400 transition-colors mt-1 truncate">${escapeHTML(film.title)}</h3>
              <p class="text-[11px] text-zinc-400">${escapeHTML(film.year || '')} • ${escapeHTML(film.director || 'Unknown')}</p>
            </div>
            <p class="text-[10px] text-zinc-400 line-clamp-1 mt-1">${escapeHTML(film.teaser || '')}</p>
          </div>
        `;
        const img = card.querySelector('img');
        img.onerror = () => { img.onerror = null; img.src = fallback; };
        container.appendChild(card);
      });
    }

    function filterFilms() {
      const genre = document.getElementById("genre-filter").value;
      renderFilms(genre);
    }

    function openModal(film) {
      const posterSrc = film.poster_path || `https://placehold.co/100x140/2a1a15/e5dada?text=${encodeURIComponent(film.title)}`;
      document.getElementById("modal-poster").src = posterSrc;
      document.getElementById("modal-title").innerText = film.title;
      document.getElementById("modal-meta").innerText = `${film.year || ''} • Directed by ${film.director || 'Unknown'}`;
      document.getElementById("modal-genre").innerText = (film.genres || []).join(' / ') || 'Uncategorized';
      document.getElementById("modal-stars").innerText = renderStars(film.rating);
      document.getElementById("modal-review").innerText = film.review || 'No review available.';

      const castEl = document.getElementById("modal-cast");
      if (castEl) castEl.innerText = (film.cast && film.cast.length) ? `Starring ${film.cast.join(', ')}` : '';
      const lb = document.getElementById("modal-letterboxd");
      if (lb) {
        if (film.letterboxd_url) { lb.href = film.letterboxd_url; lb.classList.remove("hidden"); }
        else { lb.classList.add("hidden"); }
      }

      document.getElementById("film-modal").classList.remove("hidden");
    }

    function closeModal() {
      document.getElementById("film-modal").classList.add("hidden");
    }

    // --- FORM SUBMISSION HANDLING ---
    function handleFormSubmit(e) {
      e.preventDefault();
      const feedback = document.getElementById("form-feedback");
      feedback.classList.remove("hidden");
      e.target.reset();
      setTimeout(() => feedback.classList.add("hidden"), 4000);
    }
