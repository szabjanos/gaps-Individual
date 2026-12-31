(() => {
  const PEER_PREFIX = "wordshooter-v1-";
  const HIT_POINTS = 2;
  const MISS_POINTS = 1;
  const FALLBACK_DISTRACTORS = [
    "always", "never", "under", "above", "quickly", "bright",
    "between", "before", "after", "could", "should", "would",
    "through", "around", "because", "although", "unless", "while"
  ];

  // ================= STATE =================
  const state = {
    role: null, // "teacher" | "student"
    peer: null,
    roomCode: "",
    myId: "",
    myName: "",
    timeLimitSec: 120,
    endTime: 0,
    timerInterval: null,
    questions: [], // [{ sentence, answer, words }]
    wordPool: [],
    myQuestionIndex: 0,
    myScore: 0,
    myHits: 0,
    myMisses: 0,
    myFinished: false,
    gameActive: false,
    players: new Map(), // peerId -> { id, name, score, questionIndex, hits, misses, finished, conn }
    hostConn: null,
    bubbles: [],
    animId: null,
    lastMissAt: 0,
    transitioning: false
  };

  // ================= DOM HELPERS =================
  const $ = (id) => document.getElementById(id);
  const showScreen = (id) => {
    document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
    $(id).classList.add("active");
  };

  function generateRoomCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 4; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.ceil(sec));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }

  // ================= NAVIGATION =================
  $("btn-choose-student").addEventListener("click", () => showScreen("screen-student-join"));
  $("btn-choose-teacher").addEventListener("click", () => showScreen("screen-teacher-setup"));

  document.querySelectorAll(".btn-back").forEach((btn) => {
    btn.addEventListener("click", () => showScreen(btn.dataset.target));
  });

  $("btn-leave-podium").addEventListener("click", () => {
    cleanupPeer();
    showScreen("screen-home");
  });

  const urlParams = new URLSearchParams(window.location.search);
  const roomParam = urlParams.get("room");
  if (roomParam) {
    $("input-room-code").value = roomParam.toUpperCase().slice(0, 6);
    showScreen("screen-student-join");
  }

  // ================= TEACHER: CREATE ROOM =================
  $("btn-create-room").addEventListener("click", () => {
    const raw = $("input-sentences").value.trim();
    const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
    const parsed = [];

    for (const line of lines) {
      const parts = line.split("|");
      if (parts.length !== 2) continue;
      const sentence = parts[0].trim();
      const answer = parts[1].trim();
      if (sentence && answer) {
        parsed.push({ sentence, answer });
      }
    }

    if (parsed.length === 0) {
      $("setup-error").textContent = "Please enter at least one valid line: Sentence ____ | word";
      return;
    }

    $("setup-error").textContent = "";
    state.role = "teacher";
    state.wordPool = Array.from(new Set(parsed.map((q) => q.answer)));
    state.questions = parsed.map((q) => ({
      sentence: q.sentence,
      answer: q.answer,
      words: pickFloatingWords(q.answer)
    }));

    const timeVal = parseInt($("input-time-limit").value, 10);
    state.timeLimitSec = Number.isNaN(timeVal) ? 120 : Math.max(10, timeVal);
    state.roomCode = generateRoomCode();
    state.players.clear();

    initTeacherPeer();
  });

  function pickFloatingWords(targetWord) {
    const set = new Set([targetWord]);
    const candidates = [...state.wordPool, ...FALLBACK_DISTRACTORS].filter((w) => w !== targetWord);
    for (let i = candidates.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }
    for (const w of candidates) {
      if (set.size >= 10) break;
      set.add(w);
    }
    return Array.from(set).sort(() => Math.random() - 0.5);
  }

  function initTeacherPeer() {
    cleanupPeer();
    const peerId = PEER_PREFIX + state.roomCode;
    state.peer = new Peer(peerId);

    state.peer.on("open", (id) => {
      state.myId = id;
      $("lobby-room-code").textContent = state.roomCode;
      $("teacher-lobby-controls").classList.remove("hidden");
      $("btn-stop-game").classList.remove("hidden");
      $("lobby-status").textContent = "Share the Room Code or QR code with your students.";

      const joinUrl = `${window.location.origin}${window.location.pathname}?room=${state.roomCode}`;
      const qrContainer = $("qrcode-container");
      qrContainer.innerHTML = "";
      new QRCode(qrContainer, { text: joinUrl, width: 110, height: 110 });

      renderLobbyPlayers();
      showScreen("screen-lobby");
    });

    state.peer.on("connection", (conn) => {
      conn.on("data", (msg) => handleTeacherMessage(conn, msg));
      conn.on("close", () => {
        if (state.players.has(conn.peer)) {
          state.players.delete(conn.peer);
          if (state.gameActive) {
            renderTeacherDashboard();
            broadcast({ type: "SCORE_UPDATE", scores: getScoreboard() });
          } else {
            broadcastLobby();
          }
        }
      });
    });

    state.peer.on("error", (err) => {
      $("setup-error").textContent = `Connection error: ${err.type || err.message}`;
    });
  }

  function handleTeacherMessage(conn, msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "JOIN") {
      const name = String(msg.name || "Player").trim().slice(0, 18) || "Player";
      state.players.set(conn.peer, {
        id: conn.peer,
        name,
        score: 0,
        questionIndex: 0,
        hits: 0,
        misses: 0,
        finished: false,
        conn
      });
      conn.send({ type: "JOINED", roomCode: state.roomCode, playerId: conn.peer });
      broadcastLobby();
    } else if (msg.type === "PROGRESS_UPDATE") {
      if (!state.gameActive) return;
      const p = state.players.get(conn.peer);
      if (!p) return;
      p.score = Number(msg.score) || 0;
      p.questionIndex = Number(msg.questionIndex) || 0;
      p.hits = Number(msg.hits) || 0;
      p.misses = Number(msg.misses) || 0;
      p.finished = Boolean(msg.finished);

      renderTeacherDashboard();
      broadcast({ type: "SCORE_UPDATE", scores: getScoreboard() });

      // End early if all connected students finished
      const allDone = state.players.size > 0 && Array.from(state.players.values()).every((pl) => pl.finished);
      if (allDone) {
        endGame();
      }
    }
  }

  function broadcast(payload) {
    for (const p of state.players.values()) {
      if (p.conn && p.conn.open) {
        p.conn.send(payload);
      }
    }
    handleClientMessage(payload);
  }

  function broadcastLobby() {
    const list = Array.from(state.players.values()).map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score
    }));
    broadcast({ type: "LOBBY_UPDATE", players: list });
  }

  function getScoreboard() {
    return Array.from(state.players.values())
      .map((p) => ({
        id: p.id,
        name: p.name,
        score: p.score,
        questionIndex: p.questionIndex,
        hits: p.hits,
        misses: p.misses,
        finished: p.finished
      }))
      .sort((a, b) => b.score - a.score || b.hits - a.hits);
  }

  function startTeacherGame() {
    state.gameActive = true;
    for (const p of state.players.values()) {
      p.score = 0;
      p.questionIndex = 0;
      p.hits = 0;
      p.misses = 0;
      p.finished = false;
    }

    state.endTime = Date.now() + state.timeLimitSec * 1000;
    startCountdownTimer();

    broadcast({
      type: "GAME_START",
      questions: state.questions,
      timeLimitSec: state.timeLimitSec,
      scores: getScoreboard()
    });
  }

  $("btn-start-game").addEventListener("click", startTeacherGame);
  $("btn-play-again").addEventListener("click", () => {
    if (state.role === "teacher") startTeacherGame();
  });
  $("btn-stop-game").addEventListener("click", () => {
    if (state.role === "teacher") endGame();
  });

  function endGame() {
    if (!state.gameActive && state.role === "teacher") return;
    state.gameActive = false;
    stopCountdownTimer();
    broadcast({
      type: "GAME_OVER",
      scores: getScoreboard()
    });
  }

  function renderTeacherDashboard() {
    const tbody = $("teacher-live-tbody");
    if (!tbody) return;
    const board = getScoreboard();
    $("dashboard-summary").textContent = `${board.length} student${board.length === 1 ? "" : "s"} active`;
    tbody.innerHTML = "";

    board.forEach((p, idx) => {
      const tr = document.createElement("tr");
      const progressText = p.finished
        ? "✅ Done"
        : `${Math.min(p.questionIndex + 1, state.questions.length)} / ${state.questions.length}`;
      tr.innerHTML = `
        <td>${idx + 1}</td>
        <td><strong>${escapeHtml(p.name)}</strong></td>
        <td>${p.score} pts</td>
        <td>${progressText}</td>
        <td>${p.hits} / ${p.misses}</td>
      `;
      tbody.appendChild(tr);
    });
  }

  // ================= TIMER =================
  function stopCountdownTimer() {
    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
  }

  function startCountdownTimer() {
    stopCountdownTimer();
    const update = () => {
      const remaining = (state.endTime - Date.now()) / 1000;
      const timerEl = $("hud-timer");
      timerEl.textContent = formatTime(remaining);
      if (remaining <= 10) {
        timerEl.classList.add("urgent");
      } else {
        timerEl.classList.remove("urgent");
      }
      if (remaining <= 0) {
        stopCountdownTimer();
        if (state.role === "teacher") {
          endGame();
        }
      }
    };
    update();
    state.timerInterval = setInterval(update, 250);
  }

  // ================= STUDENT: JOIN ROOM =================
  $("btn-join-room").addEventListener("click", () => {
    const code = $("input-room-code").value.trim().toUpperCase();
    const name = $("input-student-name").value.trim();

    if (!code || code.length < 4) {
      $("join-error").textContent = "Please enter the 4-character Room Code.";
      return;
    }
    if (!name) {
      $("join-error").textContent = "Please enter your name.";
      return;
    }

    $("join-error").textContent = "";
    state.role = "student";
    state.roomCode = code;
    state.myName = name;

    cleanupPeer();
    state.peer = new Peer();

    state.peer.on("open", (id) => {
      state.myId = id;
      const conn = state.peer.connect(PEER_PREFIX + code, { reliable: true });
      state.hostConn = conn;

      conn.on("open", () => {
        conn.send({ type: "JOIN", name });
      });

      conn.on("data", (msg) => handleClientMessage(msg));

      conn.on("close", () => {
        stopCountdownTimer();
        stopPhysics();
        alert("Disconnected from the teacher's room.");
        showScreen("screen-home");
      });
    });

    state.peer.on("error", () => {
      $("join-error").textContent = "Could not find that room. Check the code and try again.";
    });
  });

  // ================= SHARED CLIENT HANDLER =================
  function handleClientMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "JOINED") {
      $("lobby-room-code").textContent = msg.roomCode;
      $("teacher-lobby-controls").classList.add("hidden");
      $("btn-stop-game").classList.add("hidden");
      $("qrcode-container").innerHTML = "";
      $("lobby-status").textContent = `Joined as ${state.myName}! Waiting for teacher to start...`;
      showScreen("screen-lobby");
    } else if (msg.type === "LOBBY_UPDATE") {
      renderLobbyPlayers(msg.players);
    } else if (msg.type === "GAME_START") {
      state.questions = msg.questions || [];
      state.timeLimitSec = msg.timeLimitSec || 120;
      state.endTime = Date.now() + state.timeLimitSec * 1000;
      state.gameActive = true;
      showScreen("screen-game");
      startCountdownTimer();
      updateHudScores(msg.scores);

      if (state.role === "teacher") {
        $("teacher-dashboard").classList.remove("hidden");
        $("arena").classList.add("hidden");
        document.querySelector(".sentence-bar").classList.add("hidden");
        $("hud-round").textContent = `${state.questions.length} Qs`;
        renderTeacherDashboard();
      } else {
        $("teacher-dashboard").classList.add("hidden");
        $("arena").classList.remove("hidden");
        document.querySelector(".sentence-bar").classList.remove("hidden");
        state.myQuestionIndex = 0;
        state.myScore = 0;
        state.myHits = 0;
        state.myMisses = 0;
        state.myFinished = false;
        loadStudentQuestion();
      }
    } else if (msg.type === "SCORE_UPDATE") {
      updateHudScores(msg.scores);
    } else if (msg.type === "GAME_OVER") {
      state.gameActive = false;
      stopCountdownTimer();
      stopPhysics();
      renderPodium(msg.scores);
      if (state.role === "teacher") {
        $("teacher-podium-controls").classList.remove("hidden");
      } else {
        $("teacher-podium-controls").classList.add("hidden");
      }
      showScreen("screen-podium");
    }
  }

  function loadStudentQuestion() {
    if (state.myQuestionIndex >= state.questions.length) {
      state.myFinished = true;
      stopPhysics();
      $("hud-round").textContent = "Done!";
      $("sentence-text").textContent = "All sentences completed!";
      const banner = $("round-banner");
      banner.textContent = `🎉 Finished! Final score: ${state.myScore} pts. Waiting for timer...`;
      banner.classList.remove("hidden");
      return;
    }

    const q = state.questions[state.myQuestionIndex];
    $("round-banner").classList.add("hidden");
    $("hud-round").textContent = `${state.myQuestionIndex + 1} / ${state.questions.length}`;
    $("hud-my-score").textContent = `Score: ${state.myScore}`;
    renderSentence(q.sentence);
    spawnBubbles(q.words);
  }

  function renderLobbyPlayers(playersList) {
    const list = playersList || Array.from(state.players.values());
    $("lobby-player-count").textContent = list.length;
    const container = $("lobby-player-list");
    container.innerHTML = "";
    list.forEach((p) => {
      const chip = document.createElement("span");
      chip.className = "player-chip";
      chip.textContent = p.name;
      container.appendChild(chip);
    });
    if (state.role === "teacher") {
      $("btn-start-game").disabled = list.length === 0;
    }
  }

  function renderSentence(sentence) {
    const escaped = sentence
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const formatted = escaped.replace(/_{2,}/g, '<span class="sentence-gap">&nbsp;&nbsp;&nbsp;&nbsp;</span>');
    $("sentence-text").innerHTML = formatted;
  }

  function updateHudScores(scores) {
    if (!scores) return;
    if (state.role === "student") {
      $("hud-my-score").textContent = `Score: ${state.myScore}`;
    } else {
      $("hud-my-score").textContent = `Players: ${scores.length}`;
    }
    const top3 = scores.slice(0, 3).map((s, i) => `${i + 1}. ${s.name}: ${s.score}`).join("  •  ");
    $("hud-mini-leaders").textContent = top3;
  }

  // ================= FLOATING & WHIRLING PHYSICS =================
  function stopPhysics() {
    if (state.animId) {
      cancelAnimationFrame(state.animId);
      state.animId = null;
    }
    state.bubbles.forEach((b) => b.el.remove());
    state.bubbles = [];
  }

  function spawnBubbles(words) {
    stopPhysics();
    const arena = $("arena");
    const rect = arena.getBoundingClientRect();
    const width = rect.width || window.innerWidth;
    const height = rect.height || window.innerHeight * 0.65;

    words.forEach((word) => {
      const el = document.createElement("button");
      el.className = "word-bubble";
      el.textContent = word;
      arena.appendChild(el);

      const bw = el.offsetWidth || 90;
      const bh = el.offsetHeight || 44;
      const x = Math.random() * Math.max(20, width - bw - 20) + 10;
      const y = Math.random() * Math.max(20, height - bh - 20) + 10;

      const speed = 0.6 + Math.random() * 0.8;
      const dir = Math.random() * Math.PI * 2;
      const bubble = {
        el,
        word,
        x,
        y,
        vx: Math.cos(dir) * speed,
        vy: Math.sin(dir) * speed,
        angle: (Math.random() - 0.5) * 16,
        vAngle: (Math.random() - 0.5) * 0.35
      };

      el.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        onBubbleTap(bubble);
      });

      state.bubbles.push(bubble);
    });

    const tick = () => {
      const r = arena.getBoundingClientRect();
      const maxW = r.width;
      const maxH = r.height;

      for (const b of state.bubbles) {
        const bw = b.el.offsetWidth;
        const bh = b.el.offsetHeight;

        b.x += b.vx;
        b.y += b.vy;
        b.angle += b.vAngle;

        if (b.x <= 4) {
          b.x = 4;
          b.vx = Math.abs(b.vx);
        } else if (b.x + bw >= maxW - 4) {
          b.x = Math.max(4, maxW - bw - 4);
          b.vx = -Math.abs(b.vx);
        }

        if (b.y <= 4) {
          b.y = 4;
          b.vy = Math.abs(b.vy);
        } else if (b.y + bh >= maxH - 4) {
          b.y = Math.max(4, maxH - bh - 4);
          b.vy = -Math.abs(b.vy);
        }

        b.el.style.transform = `translate3d(${b.x}px, ${b.y}px, 0) rotate(${b.angle}deg)`;
      }

      state.animId = requestAnimationFrame(tick);
    };

    state.animId = requestAnimationFrame(tick);
  }

  function onBubbleTap(bubble) {
    if (state.role !== "student" || !state.gameActive || state.myFinished || state.transitioning || !state.hostConn) return;

    const q = state.questions[state.myQuestionIndex];
    if (!q) return;

    if (bubble.word === q.answer) {
      state.transitioning = true;
      state.myScore += HIT_POINTS;
      state.myHits += 1;
      state.myQuestionIndex += 1;
      if (state.myQuestionIndex >= state.questions.length) {
        state.myFinished = true;
      }

      $("hud-my-score").textContent = `Score: ${state.myScore}`;
      bubble.el.classList.add("hit");
      state.bubbles.forEach((b) => {
        if (b !== bubble) b.el.classList.add("fading");
      });

      state.hostConn.send({
        type: "PROGRESS_UPDATE",
        score: state.myScore,
        questionIndex: state.myQuestionIndex,
        hits: state.myHits,
        misses: state.myMisses,
        finished: state.myFinished
      });

      setTimeout(() => {
        state.transitioning = false;
        if (state.gameActive) {
          loadStudentQuestion();
        }
      }, 650);
    } else {
      const now = Date.now();
      if (now - state.lastMissAt < 350) return;
      state.lastMissAt = now;

      state.myScore = Math.max(0, state.myScore - MISS_POINTS);
      state.myMisses += 1;
      $("hud-my-score").textContent = `Score: ${state.myScore}`;

      bubble.el.classList.add("miss");
      setTimeout(() => bubble.el.classList.remove("miss"), 320);

      state.hostConn.send({
        type: "PROGRESS_UPDATE",
        score: state.myScore,
        questionIndex: state.myQuestionIndex,
        hits: state.myHits,
        misses: state.myMisses,
        finished: state.myFinished
      });
    }
  }

  // ================= PODIUM =================
  function renderPodium(scores) {
    const stage = $("podium-stage");
    const list = $("final-leaderboard");
    stage.innerHTML = "";
    list.innerHTML = "";

    const medals = ["🥇", "🥈", "🥉"];
    scores.slice(0, 3).forEach((p, idx) => {
      const div = document.createElement("div");
      div.className = `podium-place place-${idx + 1}`;
      div.innerHTML = `
        <div class="podium-medal">${medals[idx]}</div>
        <div class="podium-name">${escapeHtml(p.name)}</div>
        <div class="podium-score">${p.score} pts</div>
      `;
      stage.appendChild(div);
    });

    scores.forEach((p) => {
      const li = document.createElement("li");
      li.innerHTML = `<span>${escapeHtml(p.name)}</span><strong>${p.score} pts</strong>`;
      list.appendChild(li);
    });
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function cleanupPeer() {
    stopCountdownTimer();
    stopPhysics();
    if (state.peer) {
      state.peer.destroy();
      state.peer = null;
    }
    state.hostConn = null;
  }
})();
