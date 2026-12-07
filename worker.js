import { DEFAULT_QUESTIONS } from "./questions.js";

export const GAME_CONFIG = {
  totalRounds: 6,
  maxSpeakersPerRound: 5,
  minPlayers: 3,
  maxPlayers: 24,
  readAnswerSec: 12,
  speakTimeSec: 45,
  voteTimeSec: 30,
  scoreThinkerHit: 2,
  scoreRealupperHit: 2,
  scoreRealupperMajorityBonus: 1,
  scoreBlufferPerVote: 2,
  muteCardsPerRound: 1,
  wsPingMs: 25000,
  wsReconnectBaseMs: 1200,
  wsReconnectMaxMs: 12000
};

const AVATARS = ["🦊", "🐻", "🐸", "🦁", "🐼", "🐵", "🐯", "🦄", "🐙", "🦖", "🐝", "🦉", "🐧", "🐶", "🐱", "🐰"];

function randomId(len = 8) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function shuffleArray(arr, rng = Math.random) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function sanitizeText(str, maxLen = 120) {
  return String(str ?? "").trim().slice(0, maxLen);
}

function validateDeck(rawDeck) {
  if (!Array.isArray(rawDeck)) return null;
  const clean = [];
  const seenTerms = new Set();
  for (let i = 0; i < rawDeck.length; i++) {
    const item = rawDeck[i];
    if (!item || typeof item !== "object") continue;
    const term = sanitizeText(item.term, 60);
    const answer = sanitizeText(item.answer, 320);
    const category = sanitizeText(item.category || "冷知識", 24) || "冷知識";
    if (!term || !answer) continue;
    if (seenTerms.has(term)) continue;
    seenTerms.add(term);
    clean.push({
      id: sanitizeText(item.id || `custom_${i + 1}`, 32),
      category,
      term,
      answer
    });
  }
  return clean.length > 0 ? clean : null;
}

export class NineUpperRoom {
  constructor(state, env, options = {}) {
    this.state = state;
    this.env = env;
    this.rng = options.rng || Math.random;
    this.nowFn = options.nowFn || (() => Date.now());
    this.sockets = new Map();
    this.roomCode = "ROOM";
    this.hostKey = randomId(12);
    this.config = { ...GAME_CONFIG };
    this.customDeck = DEFAULT_QUESTIONS.map((q) => ({ ...q }));
    this.resetGameState(false);
  }

  resetGameState(keepPlayers = true) {
    const prevPlayers = keepPlayers ? this.players : new Map();
    this.phase = "LOBBY";
    this.round = 0;
    this.players = new Map();
    if (keepPlayers && prevPlayers) {
      for (const [pid, p] of prevPlayers.entries()) {
        this.players.set(pid, {
          ...p,
          score: 0,
          timesSpoken: 0,
          timesRealupper: 0,
          timesChiefThinker: 0,
          bluffVotesEarned: 0,
          correctGuesses: 0,
          realupperHits: 0
        });
      }
    }
    this.availableDeck = shuffleArray(this.customDeck, this.rng);
    this.usedQuestionIds = [];
    this.currentQuestion = null;
    this.speakerIds = [];
    this.thinkerIds = [];
    this.realupperId = null;
    this.chiefThinkerId = null;
    this.currentSpeakerIndex = 0;
    this.muteUsed = false;
    this.muteUsedBy = null;
    this.mutedSpeakerId = null;
    this.votes = {};
    this.lastReveal = null;
    this.phaseEndsAt = 0;
    this.timerPaused = false;
    this.pausedRemainingMs = 0;
    this.lastEvent = null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const codeMatch = url.pathname.match(/\/ws\/([A-Za-z0-9]{2,8})/);
    if (codeMatch) {
      this.roomCode = codeMatch[1].toUpperCase();
    }
    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return new Response(JSON.stringify({ ok: true, roomCode: this.roomCode, phase: this.phase, players: this.players.size }), {
        headers: { "content-type": "application/json; charset=utf-8" }
      });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.attachSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  attachSocket(ws) {
    const connId = randomId(10);
    const meta = { connId, ws, role: null, playerId: null };
    this.sockets.set(connId, meta);

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(typeof event.data === "string" ? event.data : "{}");
        this.handleMessage(connId, msg);
      } catch (_err) {
        this.sendTo(ws, { type: "ERROR", message: "無效嘅訊息格式" });
      }
    });

    ws.addEventListener("close", () => this.handleDisconnect(connId));
    ws.addEventListener("error", () => this.handleDisconnect(connId));
    return connId;
  }

  handleDisconnect(connId) {
    const meta = this.sockets.get(connId);
    if (!meta) return;
    this.sockets.delete(connId);
    if (meta.role === "player" && meta.playerId && this.players.has(meta.playerId)) {
      const p = this.players.get(meta.playerId);
      let stillConnected = false;
      for (const other of this.sockets.values()) {
        if (other.playerId === meta.playerId) {
          stillConnected = true;
          break;
        }
      }
      if (!stillConnected) {
        p.connected = false;
        this.broadcastState();
      }
    }
  }

  sendTo(ws, payload) {
    try {
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify(payload));
      }
    } catch (_err) {
      // Closed socket ignored; disconnect listener cleans up
    }
  }

  isAuthorizedHost(meta, msg) {
    return meta && meta.role === "host" && msg.hostKey === this.hostKey;
  }

  handleMessage(connId, msg) {
    const meta = this.sockets.get(connId);
    if (!meta || !msg || typeof msg.type !== "string") return;

    switch (msg.type) {
      case "PING":
        this.sendTo(meta.ws, { type: "PONG", ts: this.nowFn() });
        return;

      case "JOIN_HOST": {
        if (msg.roomCode) {
          this.roomCode = sanitizeText(msg.roomCode, 8).toUpperCase() || this.roomCode;
        }
        let existingHostCount = 0;
        for (const s of this.sockets.values()) {
          if (s.role === "host" && s.connId !== connId) existingHostCount++;
        }
        if (existingHostCount > 0 && msg.hostKey !== this.hostKey) {
          if (msg.forceClaim) {
            this.hostKey = randomId(12);
          } else {
            this.sendTo(meta.ws, { type: "ERROR", message: "此房間已有主持連線，請用原主持裝置或按強制接管" });
            return;
          }
        }
        meta.role = "host";
        meta.playerId = null;
        this.sendTo(meta.ws, {
          type: "HOST_AUTH",
          hostKey: this.hostKey,
          roomCode: this.roomCode,
          deckCount: this.customDeck.length,
          deck: this.customDeck
        });
        this.broadcastState();
        return;
      }

      case "JOIN_PLAYER": {
        const name = sanitizeText(msg.name, 18);
        if (!name) {
          this.sendTo(meta.ws, { type: "ERROR", message: "請輸入你嘅暱稱" });
          return;
        }
        const reqPid = sanitizeText(msg.playerId, 24);
        let player = reqPid && this.players.has(reqPid) ? this.players.get(reqPid) : null;

        if (!player) {
          for (const existing of this.players.values()) {
            if (existing.name === name && !existing.connected) {
              player = existing;
              break;
            }
          }
        }

        if (!player) {
          if (this.players.size >= this.config.maxPlayers) {
            this.sendTo(meta.ws, { type: "ERROR", message: `房間已滿（最多 ${this.config.maxPlayers} 人）` });
            return;
          }
          let finalName = name;
          let suffix = 2;
          const existingNames = new Set([...this.players.values()].map((p) => p.name));
          while (existingNames.has(finalName)) {
            finalName = `${name.slice(0, 15)}#${suffix++}`;
          }
          const pid = `P_${randomId(8)}`;
          const avatar = AVATARS[this.players.size % AVATARS.length];
          player = {
            id: pid,
            name: finalName,
            avatar,
            connected: true,
            score: 0,
            timesSpoken: 0,
            timesRealupper: 0,
            timesChiefThinker: 0,
            bluffVotesEarned: 0,
            correctGuesses: 0,
            realupperHits: 0
          };
          this.players.set(pid, player);
        } else {
          player.connected = true;
        }

        meta.role = "player";
        meta.playerId = player.id;
        this.sendTo(meta.ws, {
          type: "PLAYER_JOINED",
          playerId: player.id,
          name: player.name,
          avatar: player.avatar,
          roomCode: this.roomCode
        });
        this.broadcastState();
        return;
      }

      case "START_GAME": {
        if (!this.isAuthorizedHost(meta, msg)) {
          this.sendTo(meta.ws, { type: "ERROR", message: "只有主持可以開始遊戲" });
          return;
        }
        if (this.players.size < this.config.minPlayers) {
          this.sendTo(meta.ws, { type: "ERROR", message: `最少需要 ${this.config.minPlayers} 位團友先可以開局` });
          return;
        }
        this.resetGameState(true);
        this.startNextRound();
        return;
      }

      case "NEXT_PHASE": {
        if (!this.isAuthorizedHost(meta, msg)) return;
        this.advancePhase();
        return;
      }

      case "SKIP_SPEAKER": {
        if (!this.isAuthorizedHost(meta, msg)) return;
        if (this.phase === "SPEAKING") this.advanceSpeaker();
        return;
      }

      case "TOGGLE_PAUSE": {
        if (!this.isAuthorizedHost(meta, msg)) return;
        this.togglePause();
        return;
      }

      case "MUTE_SPEAKER": {
        const isHost = this.isAuthorizedHost(meta, msg);
        const isChief = meta.role === "player" && meta.playerId && meta.playerId === this.chiefThinkerId;
        if (!isHost && !isChief) {
          this.sendTo(meta.ws, { type: "ERROR", message: "只有本局主審諗樣或主持可以使用禁言卡" });
          return;
        }
        this.triggerMuteCard(isHost ? "主持" : this.players.get(meta.playerId)?.name || "主審諗樣", meta.ws);
        return;
      }

      case "CAST_VOTE": {
        if (meta.role !== "player" || !meta.playerId) return;
        this.castVote(meta.playerId, msg.targetId, meta.ws);
        return;
      }

      case "ADJUST_SCORE": {
        if (!this.isAuthorizedHost(meta, msg)) return;
        const target = this.players.get(msg.playerId);
        const delta = Number(msg.delta);
        if (target && Number.isFinite(delta) && Math.abs(delta) <= 20) {
          target.score = Math.max(0, target.score + Math.trunc(delta));
          this.broadcastState();
        }
        return;
      }

      case "REMOVE_PLAYER": {
        if (!this.isAuthorizedHost(meta, msg)) return;
        this.removePlayerSafely(msg.playerId);
        return;
      }

      case "UPDATE_CONFIG": {
        if (!this.isAuthorizedHost(meta, msg)) return;
        const cfg = msg.config || {};
        const clamp = (val, min, max, fallback) => {
          const n = Number(val);
          return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback;
        };
        this.config.totalRounds = clamp(cfg.totalRounds, 1, 20, this.config.totalRounds);
        this.config.maxSpeakersPerRound = clamp(cfg.maxSpeakersPerRound, 2, 6, this.config.maxSpeakersPerRound);
        this.config.readAnswerSec = clamp(cfg.readAnswerSec, 5, 30, this.config.readAnswerSec);
        this.config.speakTimeSec = clamp(cfg.speakTimeSec, 15, 120, this.config.speakTimeSec);
        this.config.voteTimeSec = clamp(cfg.voteTimeSec, 10, 90, this.config.voteTimeSec);
        this.broadcastState();
        return;
      }

      case "UPDATE_DECK": {
        if (!this.isAuthorizedHost(meta, msg)) return;
        const validated = validateDeck(msg.deck);
        if (!validated) {
          this.sendTo(meta.ws, { type: "ERROR", message: "題庫格式錯誤，請確保每題都有 term 同 answer" });
          return;
        }
        this.customDeck = validated;
        const usedSet = new Set(this.usedQuestionIds);
        this.availableDeck = shuffleArray(this.customDeck.filter((q) => !usedSet.has(q.id)), this.rng);
        if (this.availableDeck.length === 0) {
          this.availableDeck = shuffleArray(this.customDeck, this.rng);
        }
        this.sendTo(meta.ws, { type: "DECK_UPDATED", count: this.customDeck.length, deck: this.customDeck });
        this.broadcastState();
        return;
      }

      case "JUMP_SETTLEMENT": {
        if (!this.isAuthorizedHost(meta, msg)) return;
        this.phase = "SETTLEMENT";
        this.phaseEndsAt = 0;
        this.timerPaused = false;
        this.broadcastState();
        return;
      }

      case "RESET_GAME": {
        if (!this.isAuthorizedHost(meta, msg)) return;
        this.resetGameState(true);
        this.broadcastState();
        return;
      }
    }
  }

  removePlayerSafely(pid) {
    if (!this.players.has(pid)) return;
    const removedSpeakerIdx = this.speakerIds.indexOf(pid);
    this.players.delete(pid);
    this.speakerIds = this.speakerIds.filter((id) => id !== pid);
    this.thinkerIds = this.thinkerIds.filter((id) => id !== pid);
    delete this.votes[pid];
    for (const [vid, tid] of Object.entries(this.votes)) {
      if (tid === pid) delete this.votes[vid];
    }
    for (const [cid, s] of this.sockets.entries()) {
      if (s.playerId === pid) {
        this.sendTo(s.ws, { type: "REMOVED", message: "你已被主持移出房間" });
        this.sockets.delete(cid);
      }
    }
    if (this.chiefThinkerId === pid) {
      this.chiefThinkerId = this.thinkerIds[0] || null;
    }
    if (this.phase !== "LOBBY" && this.phase !== "SETTLEMENT") {
      if (this.speakerIds.length === 0 || this.thinkerIds.length === 0) {
        this.finalizeRoundAndReveal();
        return;
      }
      if (this.realupperId === pid && this.phase !== "REVEAL") {
        this.realupperId = this.speakerIds[0];
      }
      if (this.phase === "SPEAKING" && removedSpeakerIdx !== -1) {
        if (removedSpeakerIdx < this.currentSpeakerIndex) {
          this.currentSpeakerIndex = Math.max(0, this.currentSpeakerIndex - 1);
        }
        if (this.currentSpeakerIndex >= this.speakerIds.length) {
          this.phase = "VOTING";
          this.setTimer(this.config.voteTimeSec);
        } else if (removedSpeakerIdx === this.currentSpeakerIndex) {
          this.setTimer(this.config.speakTimeSec);
        }
      }
      if (this.phase === "VOTING") {
        const activeThinkers = this.thinkerIds.filter((tid) => this.players.get(tid)?.connected);
        const requiredIds = activeThinkers.length > 0 ? activeThinkers : this.thinkerIds;
        if (requiredIds.length > 0 && requiredIds.every((tid) => Boolean(this.votes[tid]))) {
          this.finalizeRoundAndReveal();
          return;
        }
      }
    }
    this.broadcastState();
  }

  startNextRound() {
    if (this.round >= this.config.totalRounds) {
      this.phase = "SETTLEMENT";
      this.phaseEndsAt = 0;
      this.timerPaused = false;
      this.broadcastState();
      return;
    }

    const allPlayers = [...this.players.values()];
    if (allPlayers.length < this.config.minPlayers) {
      this.phase = "SETTLEMENT";
      this.broadcastState();
      return;
    }

    this.round += 1;

    if (this.availableDeck.length === 0) {
      this.availableDeck = shuffleArray(this.customDeck, this.rng);
      this.usedQuestionIds = [];
    }
    this.currentQuestion = this.availableDeck.splice(0, 1)[0];
    this.usedQuestionIds.push(this.currentQuestion.id);

    const n = allPlayers.length;
    const speakerCount = n <= 6 ? n - 1 : Math.min(this.config.maxSpeakersPerRound, n - 2);

    const rankedForSpeak = shuffleArray(allPlayers, this.rng).sort((a, b) => a.timesSpoken - b.timesSpoken);
    const chosenSpeakers = rankedForSpeak.slice(0, speakerCount);
    const chosenThinkers = rankedForSpeak.slice(speakerCount);

    const orderedSpeakers = shuffleArray(chosenSpeakers, this.rng);
    this.speakerIds = orderedSpeakers.map((p) => p.id);
    this.thinkerIds = chosenThinkers.map((p) => p.id);

    for (const p of chosenSpeakers) p.timesSpoken += 1;

    const rankedRealupper = shuffleArray(chosenSpeakers, this.rng).sort((a, b) => a.timesRealupper - b.timesRealupper);
    const realupper = rankedRealupper[0];
    this.realupperId = realupper.id;
    realupper.timesRealupper += 1;

    const rankedChief = shuffleArray(chosenThinkers, this.rng).sort((a, b) => a.timesChiefThinker - b.timesChiefThinker);
    const chief = rankedChief[0];
    this.chiefThinkerId = chief.id;
    chief.timesChiefThinker += 1;

    this.currentSpeakerIndex = 0;
    this.muteUsed = false;
    this.muteUsedBy = null;
    this.mutedSpeakerId = null;
    this.votes = {};
    this.lastReveal = null;
    this.phase = "ROUND_INTRO";
    this.phaseEndsAt = 0;
    this.timerPaused = false;
    this.pausedRemainingMs = 0;
    this.lastEvent = { type: "ROUND_START", round: this.round, ts: this.nowFn() };
    this.broadcastState();
  }

  setTimer(seconds) {
    this.timerPaused = false;
    this.pausedRemainingMs = 0;
    this.phaseEndsAt = this.nowFn() + seconds * 1000;
  }

  togglePause() {
    if (!this.phaseEndsAt && !this.timerPaused) return;
    if (!this.timerPaused) {
      this.pausedRemainingMs = Math.max(0, this.phaseEndsAt - this.nowFn());
      this.timerPaused = true;
      this.phaseEndsAt = 0;
    } else {
      this.timerPaused = false;
      this.phaseEndsAt = this.nowFn() + this.pausedRemainingMs;
      this.pausedRemainingMs = 0;
    }
    this.broadcastState();
  }

  advancePhase() {
    switch (this.phase) {
      case "LOBBY": this.startNextRound(); return;
      case "ROUND_INTRO":
        this.phase = "SECRET_BRIEF";
        this.setTimer(this.config.readAnswerSec);
        this.broadcastState();
        return;
      case "SECRET_BRIEF":
        this.phase = "SPEAKING";
        this.currentSpeakerIndex = 0;
        this.setTimer(this.config.speakTimeSec);
        this.broadcastState();
        return;
      case "SPEAKING": this.advanceSpeaker(); return;
      case "VOTING": this.finalizeRoundAndReveal(); return;
      case "REVEAL": this.startNextRound(); return;
      case "SETTLEMENT":
        this.resetGameState(true);
        this.broadcastState();
        return;
    }
  }

  advanceSpeaker() {
    if (this.currentSpeakerIndex + 1 < this.speakerIds.length) {
      this.currentSpeakerIndex += 1;
      this.setTimer(this.config.speakTimeSec);
      this.broadcastState();
    } else {
      this.phase = "VOTING";
      this.setTimer(this.config.voteTimeSec);
      this.broadcastState();
    }
  }

  triggerMuteCard(byName, requesterWs) {
    if (this.phase !== "SPEAKING") {
      this.sendTo(requesterWs, { type: "ERROR", message: "只可以喺發言階段使用「咪吹水！」禁言卡" });
      return false;
    }
    if (this.muteUsed || this.config.muteCardsPerRound <= 0) {
      this.sendTo(requesterWs, { type: "ERROR", message: "本局禁言卡已經用完" });
      return false;
    }
    const targetId = this.speakerIds[this.currentSpeakerIndex];
    const targetPlayer = this.players.get(targetId);
    this.muteUsed = true;
    this.muteUsedBy = byName;
    this.mutedSpeakerId = targetId;
    this.lastEvent = {
      type: "MUTE_SLAM",
      mutedSpeakerId: targetId,
      mutedSpeakerName: targetPlayer ? targetPlayer.name : "講者",
      byName,
      ts: this.nowFn()
    };
    this.advanceSpeaker();
    return true;
  }

  castVote(voterId, targetId, requesterWs) {
    if (this.phase !== "VOTING") {
      this.sendTo(requesterWs, { type: "ERROR", message: "目前唔係投票階段" });
      return false;
    }
    if (!this.thinkerIds.includes(voterId)) {
      this.sendTo(requesterWs, { type: "ERROR", message: "只有本局「諗樣」可以投票" });
      return false;
    }
    if (!this.speakerIds.includes(targetId)) {
      this.sendTo(requesterWs, { type: "ERROR", message: "無效嘅投票對象" });
      return false;
    }
    if (this.votes[voterId]) {
      this.sendTo(requesterWs, { type: "ERROR", message: "你已經投咗票，唔可以重複投票" });
      return false;
    }
    this.votes[voterId] = targetId;

    const activeThinkers = this.thinkerIds.filter((tid) => {
      const p = this.players.get(tid);
      return p && p.connected;
    });
    const requiredIds = activeThinkers.length > 0 ? activeThinkers : this.thinkerIds;
    if (requiredIds.every((tid) => Boolean(this.votes[tid]))) {
      this.finalizeRoundAndReveal();
    } else {
      this.broadcastState();
    }
    return true;
  }

  finalizeRoundAndReveal() {
    if (this.phase === "REVEAL") return;
    const scoreDeltas = {};
    for (const pid of this.players.keys()) scoreDeltas[pid] = 0;

    const totalVotes = Object.keys(this.votes).length;
    let realupperVoteCount = 0;

    for (const [voterId, targetId] of Object.entries(this.votes)) {
      const voter = this.players.get(voterId);
      const target = this.players.get(targetId);
      if (targetId === this.realupperId) {
        realupperVoteCount += 1;
        if (voter) {
          voter.score += this.config.scoreThinkerHit;
          voter.correctGuesses += 1;
          scoreDeltas[voterId] = (scoreDeltas[voterId] || 0) + this.config.scoreThinkerHit;
        }
      } else if (target) {
        target.score += this.config.scoreBlufferPerVote;
        target.bluffVotesEarned += 1;
        scoreDeltas[targetId] = (scoreDeltas[targetId] || 0) + this.config.scoreBlufferPerVote;
      }
    }

    const realupper = this.players.get(this.realupperId);
    if (realupper && realupperVoteCount > 0) {
      let bonus = this.config.scoreRealupperHit;
      if (totalVotes >= 2 && realupperVoteCount > totalVotes / 2) {
        bonus += this.config.scoreRealupperMajorityBonus;
      }
      realupper.score += bonus;
      realupper.realupperHits += realupperVoteCount;
      scoreDeltas[this.realupperId] = (scoreDeltas[this.realupperId] || 0) + bonus;
    }

    const speakerRoles = {};
    for (const sid of this.speakerIds) {
      speakerRoles[sid] = sid === this.realupperId ? "REALUPPER" : "BLUFFER";
    }

    this.lastReveal = {
      answer: this.currentQuestion ? this.currentQuestion.answer : "",
      realupperId: this.realupperId,
      realupperVoteCount,
      totalVotes,
      speakerRoles,
      votes: { ...this.votes },
      scoreDeltas,
      muteUsed: this.muteUsed,
      muteUsedBy: this.muteUsedBy,
      mutedSpeakerId: this.mutedSpeakerId
    };

    this.phase = "REVEAL";
    this.phaseEndsAt = 0;
    this.timerPaused = false;
    this.broadcastState();
  }

  getLeaderboard() {
    return [...this.players.values()]
      .map((p) => ({
        id: p.id,
        name: p.name,
        avatar: p.avatar,
        connected: p.connected,
        score: p.score,
        bluffVotesEarned: p.bluffVotesEarned,
        correctGuesses: p.correctGuesses,
        realupperHits: p.realupperHits,
        timesSpoken: p.timesSpoken
      }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const impactB = b.bluffVotesEarned + b.correctGuesses;
        const impactA = a.bluffVotesEarned + a.correctGuesses;
        if (impactB !== impactA) return impactB - impactA;
        return a.name.localeCompare(b.name, "zh-HK");
      });
  }

  getAwards() {
    const list = this.getLeaderboard();
    if (list.length === 0) return [];
    const topBluffer = [...list].sort((a, b) => b.bluffVotesEarned - a.bluffVotesEarned || b.score - a.score)[0];
    const topThinker = [...list].sort((a, b) => b.correctGuesses - a.correctGuesses || b.score - a.score)[0];
    const topRealupper = [...list].sort((a, b) => b.realupperHits - a.realupperHits || b.score - a.score)[0];
    return [
      { title: "🏆 全場吹水大王", player: topBluffer, stat: `呃到 ${topBluffer.bluffVotesEarned} 票` },
      { title: "🔍 最強真話雷達", player: topThinker, stat: `估中 ${topThinker.correctGuesses} 次` },
      { title: "😇 最可信老實人", player: topRealupper, stat: `獲信 ${topRealupper.realupperHits} 票` }
    ];
  }

  buildClientView(role, playerId) {
    const isRevealed = this.phase === "REVEAL" || this.phase === "SETTLEMENT";
    let myRole = null;
    let secretAnswer = null;
    let isChiefThinker = false;
    let hasVoted = false;
    let myVoteTarget = null;

    if (role === "player" && playerId) {
      if (this.speakerIds.includes(playerId)) {
        myRole = playerId === this.realupperId ? "REALUPPER" : "BLUFFER";
        if (myRole === "REALUPPER" && this.currentQuestion) {
          secretAnswer = this.currentQuestion.answer;
        }
      } else if (this.thinkerIds.includes(playerId)) {
        myRole = "THINKER";
        isChiefThinker = playerId === this.chiefThinkerId;
        hasVoted = Boolean(this.votes[playerId]);
        myVoteTarget = this.votes[playerId] || null;
      } else {
        myRole = "SPECTATOR";
      }
    }

    const activeSpeakerId = this.phase === "SPEAKING" ? this.speakerIds[this.currentSpeakerIndex] || null : null;

    return {
      type: "STATE",
      roomCode: this.roomCode,
      phase: this.phase,
      round: this.round,
      totalRounds: this.config.totalRounds,
      config: { ...this.config },
      deckCount: this.customDeck.length,
      players: this.getLeaderboard(),
      question: this.currentQuestion
        ? { id: this.currentQuestion.id, category: this.currentQuestion.category, term: this.currentQuestion.term }
        : null,
      speakerIds: [...this.speakerIds],
      thinkerIds: [...this.thinkerIds],
      chiefThinkerId: this.chiefThinkerId,
      currentSpeakerIndex: this.currentSpeakerIndex,
      activeSpeakerId,
      muteUsed: this.muteUsed,
      muteUsedBy: this.muteUsedBy,
      mutedSpeakerId: this.mutedSpeakerId,
      votedCount: Object.keys(this.votes).length,
      totalThinkers: this.thinkerIds.length,
      votedThinkerIds: Object.keys(this.votes),
      phaseEndsAt: this.phaseEndsAt,
      timerPaused: this.timerPaused,
      pausedRemainingMs: this.pausedRemainingMs,
      serverNow: this.nowFn(),
      myRole,
      secretAnswer,
      isChiefThinker,
      hasVoted,
      myVoteTarget,
      reveal: isRevealed ? this.lastReveal : null,
      awards: this.phase === "SETTLEMENT" ? this.getAwards() : null,
      lastEvent: this.lastEvent
    };
  }

  broadcastState() {
    for (const meta of this.sockets.values()) {
      const view = this.buildClientView(meta.role, meta.playerId);
      this.sendTo(meta.ws, view);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return new Response(JSON.stringify({ ok: true, service: "nine-upper", version: "1.0.0" }), {
        headers: { "content-type": "application/json; charset=utf-8" }
      });
    }
    if (url.pathname.startsWith("/ws/")) {
      const code = (url.pathname.slice(4).split("/")[0] || "MAIN").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || "MAIN";
      const id = env.NINE_UPPER_ROOM.idFromName(code);
      const stub = env.NINE_UPPER_ROOM.get(id);
      return stub.fetch(request);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not Found", { status: 404 });
  }
};
