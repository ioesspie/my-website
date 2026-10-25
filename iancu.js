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

    // --- FILM REVIEWS DATASET ---
    const filmReviews = [
      {
        id: 1,
        title: "Blade Runner 2049",
        year: "2017",
        director: "Denis Villeneuve",
        genre: "Sci-Fi",
        rating: 5,
        summary: "A visual masterwork that builds upon the original cyberpunk masterpiece with emotional depth.",
        review: "Blade Runner 2049 is a modern sci-fi benchmark. Denis Villeneuve and cinematographer Roger Deakins create an immersive neon-drenched dystopia. Gosling gives a subtle, deeply human performance as K, and Hans Zimmer's synth score vibrates right through you on vinyl or in high-fidelity.",
        poster: "https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=300&q=80"
      },
      {
        id: 2,
        title: "Pulp Fiction",
        year: "1994",
        director: "Quentin Tarantino",
        genre: "Crime",
        rating: 5,
        summary: "Non-linear storytelling paired with unforgettable dialogue and an iconic surf-rock soundtrack.",
        review: "A pop-culture juggernaut that redefined indie cinema in the 90s. The electric dialogue, witty humor, and sharp soundtrack make this one of the most rewatchable crime films ever made.",
        poster: "https://images.unsplash.com/photo-1594909122845-11baa439b7bf?auto=format&fit=crop&w=300&q=80"
      },
      {
        id: 3,
        title: "Spirited Away",
        year: "2001",
        director: "Hayao Miyazaki",
        genre: "Animation",
        rating: 5,
        summary: "A breathtaking, hand-drawn fantasy journey rich with wonder and whimsical magic.",
        review: "Studio Ghibli's crown jewel. Miyazaki's imagination shines through every frame of Chihiro's journey through the bathhouse world. Joe Hisaishi's piano soundtrack gives this film unmatched soul.",
        poster: "https://images.unsplash.com/photo-1534447677768-be436bb09401?auto=format&fit=crop&w=300&q=80"
      },
      {
        id: 4,
        title: "Drive",
        year: "2011",
        director: "Nicolas Winding Refn",
        genre: "Drama",
        rating: 4,
        summary: "A stylish, synthwave noir thriller with incredible pacing and neon lighting.",
        review: "Drive combines classic neon aesthetic with minimalist tension. The opening chase sequence is a masterclass in tension, and the electronic soundtrack elevates every moment.",
        poster: "https://images.unsplash.com/photo-1509198397868-475647b2a1e5?auto=format&fit=crop&w=300&q=80"
      }
    ];

    // --- STATE MANAGEMENT ---
    let currentRecord = "about";
    let isPlaying = false;
    let audioSFXEnabled = false;
    let audioCtx = null;
    let noiseNode = null;

    // --- INITIALIZATION ---
    window.onload = function() {
      renderFilms("all");
      setupDragAndDrop();
    };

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

        noiseNode.connect(filter);
        filter.connect(audioCtx.destination);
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

      const filtered = genre === "all" ? filmReviews : filmReviews.filter(f => f.genre === genre);

      filtered.forEach(film => {
        const stars = "★".repeat(film.rating) + "☆".repeat(5 - film.rating);
        const card = document.createElement("div");
        card.className = "bg-zinc-800/80 p-3 rounded-xl border border-zinc-700/60 hover:border-amber-500/50 transition-all flex space-x-3 cursor-pointer group";
        card.onclick = () => openModal(film);

        card.innerHTML = `
          <img src="${film.poster}" class="w-16 h-20 object-cover rounded-md border border-zinc-700 flex-shrink-0" onerror="this.src='https://placehold.co/100x140/2a1a15/e5dada?text=${encodeURIComponent(film.title)}'">
          <div class="flex flex-col justify-between overflow-hidden">
            <div>
              <div class="flex items-center justify-between">
                <span class="text-[9px] font-mono px-1.5 py-0.2 bg-amber-500/20 text-amber-300 rounded">${film.genre}</span>
                <span class="text-amber-400 text-xs tracking-tighter">${stars}</span>
              </div>
              <h3 class="font-bold text-sm text-amber-100 group-hover:text-amber-400 transition-colors mt-1 truncate">${film.title}</h3>
              <p class="text-[11px] text-zinc-400">${film.year} • ${film.director}</p>
            </div>
            <p class="text-[10px] text-zinc-400 line-clamp-1 mt-1">${film.summary}</p>
          </div>
        `;
        container.appendChild(card);
      });
    }

    function filterFilms() {
      const genre = document.getElementById("genre-filter").value;
      renderFilms(genre);
    }

    function openModal(film) {
      document.getElementById("modal-poster").src = film.poster;
      document.getElementById("modal-title").innerText = film.title;
      document.getElementById("modal-meta").innerText = `${film.year} • Directed by ${film.director}`;
      document.getElementById("modal-genre").innerText = film.genre;
      document.getElementById("modal-stars").innerText = "★".repeat(film.rating) + "☆".repeat(5 - film.rating);
      document.getElementById("modal-review").innerText = film.review;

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