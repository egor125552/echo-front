import { DurableObject } from "cloudflare:workers";
import { ENGINE_DIAGNOSTICS_CONTROL } from "../config/engine-diagnostics.js";
import { createEchoFrontGame, normalizeGameMode } from "./game.js";
import { handleEngineControlRequest } from "./engine-control-route.js";
import { handleEngineLabRequest } from "./engine-lab.js";
import {
  activeSocketCount,
  cleanupDeadline,
  createSuggestedBattleRoyaleRoom,
  decideBattleRoyaleJoinRecovery,
  isPublicMatchRoom,
  isRedirectedSocket,
  nextPublicBattleRoyaleRoom,
  normalizePlayerSessionId,
  otherActiveSocketCount,
  reconnectExpired,
} from "./room-lifecycle.js";
import { advanceSimulation, SIMULATION_TICK_MS } from "./game-clock.js";
import { summarizePerformanceSamples } from "./performance-samples.js";
import { encodeSnapshotMessage } from "../../public/client/snapshot-delta.js";
import { AI_DECISION_MAX_REQUESTS, resolveGeminiApiKey } from "./gemini-decisions.js";
import { normalizeEnemyAiMode } from "../plugins/ai-enemy-decisions/server.js";

const HOT_RECONNECT_KEEPALIVE_MS = 8000;
const LAST_RUNTIME_ERROR_KEY = "last-runtime-error-v1";
const AI_BUDGET_KEY = "ai-decisions-budget-v1";
const BR_LOBBY_STATE_KEY = "br-lobby-state-v1";

function monotonicNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function freshDiagnosticsStats() {
  return {
    tickCount: 0,
    snapshotBroadcasts: 0,
    eventBroadcasts: 0,
    eventPacketsBroadcast: 0,
    droppedMsTotal: 0,
    maxTickWallMs: 0,
    lastTickWallMs: 0,
    lastTickAt: null,
    lastSimulation: null,
    tickSamples: [],
  };
}

function runtimeErrorInfo(error, details = {}) {
  return {
    at: Date.now(),
    name: String(error?.name ?? "Error").slice(0, 80),
    message: String(error?.message ?? error ?? "Unknown server error").slice(0, 1000),
    stack: error?.stack ? String(error.stack).slice(0, 5000) : null,
    phase: details.phase ? String(details.phase).slice(0, 120) : null,
    mode: details.mode ? normalizeGameMode(details.mode) : null,
    playerId: details.playerId ? String(details.playerId).slice(0, 80) : null,
  };
}

export class MatchRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.game = null;
    this.lab = null;
    this.mode = null;
    this.tutorial = false;
    this.gameLoopTimer = null;
    this.lastStepAt = Date.now();
    this.lastSnapshotAt = 0;
    this.disconnectedHumans = new Map();
    this.hotReconnectUntil = 0;
    this.diagnosticsStats = freshDiagnosticsStats();
    this.inputSamples = [];
    this.lastRuntimeError = null;
    this.snapshotStreams = new WeakMap();
    this.aiDecisionPending = null;
    this.aiBudgetLock = Promise.resolve();
    this.brLobbyLock = Promise.resolve();
    this.roomName = null;

    ctx.blockConcurrencyWhile(async () => {
      const sockets = this.ctx.getWebSockets();
      if (!activeSocketCount(sockets)) return;
      const mode = normalizeGameMode(
        sockets.map((socket) => {
          try { return socket.deserializeAttachment()?.mode; } catch { return null; }
        }).find(Boolean),
      );
      const tutorial = sockets.some((socket) => {
        try { return socket.deserializeAttachment()?.tutorial === true; } catch { return false; }
      });
      const mods = sockets.some(ws => {
        try { return ws.deserializeAttachment()?.mods === true; } catch { return false; }
      });
      const enemyAi = sockets.some((socket) => {
        try { return normalizeEnemyAiMode(socket.deserializeAttachment()?.enemyAi) === "ai"; } catch { return false; }
      }) ? "ai" : "standard";
      await this.ensureGame(mode, { tutorial, mods });
      await this.syncAiBudgetState();
      this.applyEnemyAiMode(enemyAi);
      for (const ws of sockets) {
        if (ws.readyState === 3 || isRedirectedSocket(ws)) continue;
        const attachment = ws.deserializeAttachment();
        if (!attachment?.playerId) continue;
        try { this.game.api.connectHuman(attachment.playerId, Date.now(), { allowEarlyDropIn: !tutorial }); } catch (error) {
          this.reportRuntimeError(error, {
            phase: "hibernation-reconnect",
            mode,
            playerId: attachment.playerId,
          }, ws);
        }
      }
      this.hotReconnectUntil = 0;
      this.startGameLoop();
    });
  }

  persistRuntimeError(info) {
    this.lastRuntimeError = info;
    try {
      const pending = this.ctx.storage.put(LAST_RUNTIME_ERROR_KEY, info);
      this.ctx.waitUntil?.(pending);
      pending?.catch?.(() => {});
    } catch {}
  }

  clearRuntimeError() {
    this.lastRuntimeError = null;
    try {
      const pending = this.ctx.storage.delete(LAST_RUNTIME_ERROR_KEY);
      this.ctx.waitUntil?.(pending);
      pending?.catch?.(() => {});
    } catch {}
  }

  sendRuntimeError(info, socket = null) {
    const payload = JSON.stringify({ type: "server-error", error: info });
    const sockets = socket ? [socket] : this.ctx.getWebSockets();
    for (const target of sockets) {
      try {
        if (target?.readyState === 3) continue;
        target.send(payload);
      } catch {}
    }
  }

  reportRuntimeError(error, details = {}, socket = null) {
    const info = runtimeErrorInfo(error, { mode: this.mode, ...details });
    this.persistRuntimeError(info);
    this.sendRuntimeError(info, socket);
    console.error(JSON.stringify({
      event: "echo-front-runtime-error",
      ...info,
      stack: info.stack ?? undefined,
    }));
    return info;
  }

  async runtimeErrorResponse() {
    let error = this.lastRuntimeError;
    if (!error) {
      try { error = await this.ctx.storage.get(LAST_RUNTIME_ERROR_KEY); } catch {}
    }
    return Response.json({
      ok: true,
      roomActive: Boolean(this.game),
      mode: this.mode,
      error: error ?? null,
    }, { headers: { "Cache-Control": "no-store" } });
  }

  async ensureGame(mode = "tdm", { tutorial = false, mods = false } = {}) {
    const normalized = normalizeGameMode(mode);
    const training = Boolean(tutorial);
    if (this.game && this.mode !== normalized) {
      throw new Error(`Match room mode mismatch: ${this.mode} vs ${normalized}`);
    }
    if (this.game && this.game.mods !== mods) throw new Error("Match rules mismatch");
    if (this.game && this.tutorial !== training) {
      throw new Error(`Match room tutorial mismatch: ${this.tutorial} vs ${training}`);
    }
    if (!this.game) {
      this.mode = normalized;
      this.tutorial = training;
      this.game = await createEchoFrontGame({ mode: normalized, tutorial: training, mods });
      this.lastStepAt = Date.now();
      this.lastSnapshotAt = 0;
      this.diagnosticsStats = freshDiagnosticsStats();
      this.inputSamples = [];
      this.aiDecisionsService()?.setBudgetStats({
        configured: Boolean(resolveGeminiApiKey(this.env)),
        maxRequests: AI_DECISION_MAX_REQUESTS,
      });
    }
    return this.game;
  }

  async resetGame(mode = "tdm", { tutorial = false, mods = false } = {}) {
    this.stopGameLoop();
    if (this.game) {
      try { await this.game.host.stop(); } catch {}
      this.game = null;
    }
    this.mode = null;
    this.lab = null;
    this.tutorial = false;
    this.disconnectedHumans.clear();
    this.snapshotStreams = new WeakMap();
    this.hotReconnectUntil = 0;
    this.lastStepAt = Date.now();
    this.lastSnapshotAt = 0;
    this.diagnosticsStats = freshDiagnosticsStats();
    this.inputSamples = [];
    this.clearRuntimeError();
    return this.ensureGame(mode, { tutorial, mods });
  }

  aiDecisionsService() {
    const services = this.game?.host?.services;
    if (!services?.has("ai-enemy-decisions")) return null;
    return services.get("ai-enemy-decisions");
  }

  applyEnemyAiMode(nextMode, now = Date.now()) {
    const normalized = normalizeEnemyAiMode(nextMode);
    const service = this.aiDecisionsService();
    if (service) service.setMode(normalized, now);
    else this.game?.api?.setEnemyAiMode?.(normalized, now);
    return normalized;
  }

  async syncAiBudgetState() {
    const configured = Boolean(resolveGeminiApiKey(this.env));
    const service = this.aiDecisionsService();
    service?.setBudgetStats({ configured, maxRequests: AI_DECISION_MAX_REQUESTS });
    if (!this.env?.MATCH_ROOM?.getByName) return null;
    try {
      const budgetRoom = this.env.MATCH_ROOM.getByName("__ai-budget__");
      const res = await budgetRoom.fetch(new Request("https://internal/internal/ai-budget"));
      if (!res.ok) return null;
      const data = await res.json();
      service?.setBudgetStats({
        usedRequests: data.usedRequests,
        maxRequests: data.maxRequests,
        configured: Boolean(data.configured ?? configured),
      });
      return data;
    } catch {
      return null;
    }
  }

  async reserveGlobalAiBudget() {
    if (!this.env?.MATCH_ROOM?.getByName) {
      return {
        allowed: true,
        usedRequests: (this.aiDecisionsService()?.describe()?.usedRequests ?? 0) + 1,
        maxRequests: AI_DECISION_MAX_REQUESTS,
      };
    }
    const budgetRoom = this.env.MATCH_ROOM.getByName("__ai-budget__");
    const res = await budgetRoom.fetch(new Request("https://internal/internal/ai-budget/consume", {
      method: "POST",
    }));
    const data = await res.json();
    this.aiDecisionsService()?.setBudgetStats({
      usedRequests: data.usedRequests,
      maxRequests: data.maxRequests,
      configured: Boolean(data.configured),
    });
    return data;
  }

  triggerAiDecisionRefresh(now = Date.now()) {
    const aiService = this.aiDecisionsService();
    if (!aiService || this.aiDecisionPending || !aiService.shouldRefresh(now)) return;
    this.aiDecisionPending = aiService.refreshOnce({
      env: this.env,
      reserveBudget: () => this.reserveGlobalAiBudget(),
      now,
    })
      .catch(() => null)
      .finally(() => {
        this.aiDecisionPending = null;
        try { this.broadcastEvents(); } catch {}
      });
  }

  readStoredBudget() {
    return this.ctx.storage.get(AI_BUDGET_KEY).then((record) => {
      const usedRequests = Math.max(0, Math.floor(Number(record?.usedRequests) || 0));
      const maxRequests = AI_DECISION_MAX_REQUESTS;
      return {
        ok: true,
        usedRequests,
        maxRequests,
        remainingRequests: Math.max(0, maxRequests - usedRequests),
        configured: Boolean(resolveGeminiApiKey(this.env)),
      };
    });
  }

  consumeStoredBudget() {
    const task = this.aiBudgetLock.then(async () => {
      const current = await this.readStoredBudget();
      if (current.usedRequests >= current.maxRequests) {
        return {
          ...current,
          allowed: false,
        };
      }
      const usedRequests = current.usedRequests + 1;
      await this.ctx.storage.put(AI_BUDGET_KEY, { usedRequests });
      return {
        ok: true,
        allowed: true,
        usedRequests,
        maxRequests: current.maxRequests,
        remainingRequests: Math.max(0, current.maxRequests - usedRequests),
        configured: current.configured,
      };
    });
    this.aiBudgetLock = task.catch(() => {});
    return task;
  }

  async readBrLobbyState() {
    try {
      const stored = await this.ctx.storage.get(BR_LOBBY_STATE_KEY);
      const sequence = Math.max(1, Math.floor(Number(stored?.sequence) || 1));
      const currentRoom = isPublicMatchRoom(stored?.currentRoom)
        ? String(stored.currentRoom).trim()
        : nextPublicBattleRoyaleRoom(sequence);
      return { sequence, currentRoom };
    } catch {
      return { sequence: 1, currentRoom: "public" };
    }
  }

  async checkBattleRoyaleRoomJoinable(roomName, playerId = null, mods = false) {
    if (!this.env?.MATCH_ROOM?.getByName) {
      return { joinable: true, reason: "no-namespace" };
    }
    try {
      const target = this.env.MATCH_ROOM.getByName(`${mods ? "mods:" : ""}battle-royale:${roomName}`);
      const url = new URL("https://internal/internal/br-join-status");
      if (playerId) url.searchParams.set("player", playerId);
      const res = await target.fetch(new Request(url.toString()));
      if (!res.ok) return { joinable: false, reason: `http-${res.status}` };
      return await res.json();
    } catch {
      return { joinable: false, reason: "status-error" };
    }
  }

  resolveBattleRoyaleLobby({ playerId = null, mods = false, excludeRoom = null } = {}) {
    const task = this.brLobbyLock.then(async () => {
      const state = await this.readBrLobbyState();
      let dirty = false;
      const cleanExclude = excludeRoom && isPublicMatchRoom(excludeRoom) ? String(excludeRoom).trim() : null;
      if (cleanExclude && state.currentRoom === cleanExclude) {
        state.sequence += 1;
        state.currentRoom = nextPublicBattleRoyaleRoom(state.sequence);
        dirty = true;
      }

      let lastReason = "empty";
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const status = await this.checkBattleRoyaleRoomJoinable(state.currentRoom, playerId, mods);
        lastReason = status?.reason ?? "unknown";
        if (status?.joinable) {
          if (dirty) {
            await this.ctx.storage.put(BR_LOBBY_STATE_KEY, state);
          }
          return {
            ok: true,
            room: state.currentRoom,
            sequence: state.sequence,
            reason: lastReason,
          };
        }
        state.sequence += 1;
        state.currentRoom = nextPublicBattleRoyaleRoom(state.sequence);
        dirty = true;
      }

      if (dirty) {
        await this.ctx.storage.put(BR_LOBBY_STATE_KEY, state);
      }
      return {
        ok: true,
        room: state.currentRoom,
        sequence: state.sequence,
        reason: lastReason,
      };
    });
    this.brLobbyLock = task.catch(() => {});
    return task;
  }

  async resolveSuggestedBattleRoyaleRoom(currentRoom, playerId = null) {
    if (isPublicMatchRoom(currentRoom) && this.env?.MATCH_ROOM?.getByName) {
      try {
        const lobbyRoom = this.env.MATCH_ROOM.getByName(this.game?.mods ? "mods:__br-lobby__" : "__br-lobby__");
        const url = new URL("https://internal/internal/br-lobby/advance");
        if (this.game?.mods) url.searchParams.set("mods", "1");
        url.searchParams.set("exclude", String(currentRoom));
        if (playerId) url.searchParams.set("player", playerId);
        const res = await lobbyRoom.fetch(new Request(url.toString(), { method: "POST" }));
        if (res.ok) {
          const data = await res.json();
          if (typeof data?.room === "string" && data.room.trim()) return data.room.trim();
        }
      } catch {}
    }
    return createSuggestedBattleRoyaleRoom(Date.now(), crypto.randomUUID().slice(0, 6));
  }

  socketsForPlayer(playerId, excludedSocket = null) {
    return this.ctx.getWebSockets().filter((socket) => {
      if (!socket || socket === excludedSocket || socket.readyState === 3 || isRedirectedSocket(socket)) return false;
      try { return socket.deserializeAttachment()?.playerId === playerId; } catch { return false; }
    });
  }

  cleanupDisconnectedHumans(now = Date.now()) {
    if (!this.game) return;
    for (const [playerId, disconnectedAt] of this.disconnectedHumans) {
      if (this.socketsForPlayer(playerId).length) {
        this.disconnectedHumans.delete(playerId);
        continue;
      }
      if (!reconnectExpired(disconnectedAt, now)) continue;
      this.game.api.disconnectHuman(playerId, now);
      this.disconnectedHumans.delete(playerId);
    }
  }

  startGameLoop() {
    if (this.lab || this.gameLoopTimer || !this.game) return;
    this.lastStepAt = Date.now();
    this.gameLoopTimer = setInterval(() => this.runGameLoopTick(), SIMULATION_TICK_MS);
  }

  stopGameLoop() {
    if (this.gameLoopTimer) clearInterval(this.gameLoopTimer);
    this.gameLoopTimer = null;
  }

  recordTickDiagnostics(now, startedAt, result) {
    const wallMs = Math.max(0, monotonicNow() - startedAt);
    const stats = this.diagnosticsStats;
    stats.tickCount += 1;
    stats.lastTickAt = now;
    stats.lastTickWallMs = wallMs;
    stats.maxTickWallMs = Math.max(stats.maxTickWallMs, wallMs);
    stats.droppedMsTotal += result.droppedMs;
    stats.lastSimulation = {
      simulatedMs: result.simulatedMs,
      droppedMs: result.droppedMs,
      steps: result.steps,
    };
    const sample = {
      at: now,
      wallMs: Number(wallMs.toFixed(3)),
      gapMs: 0,
      simulatedMs: result.simulatedMs,
      droppedMs: result.droppedMs,
      steps: result.steps,
      sockets: activeSocketCount(this.ctx.getWebSockets()),
      eventsSent: 0,
      eventCharacters: 0,
      snapshotsSent: 0,
      snapshotCharacters: 0,
    };
    stats.tickSamples.push(sample);
    const max = Math.max(60, ENGINE_DIAGNOSTICS_CONTROL.maxTickSamples || 120);
    if (stats.tickSamples.length > max) stats.tickSamples.splice(0, stats.tickSamples.length - max);
    return sample;
  }

  performanceReport(now = Date.now()) {
    const tick = summarizePerformanceSamples(this.diagnosticsStats.tickSamples, now);
    const inputs = this.inputSamples.filter((sample) => sample.at >= now - tick.windowMs);
    const entities = this.game?.host?.services?.get("entities")?.all?.() ?? [];
    return {
      serverNow: now,
      mode: this.mode,
      players: entities.filter((entity) => !entity.bot).length,
      bots: entities.filter((entity) => entity.bot).length,
      sockets: activeSocketCount(this.ctx.getWebSockets()),
      ...tick,
      inputCount: inputs.length,
    };
  }

  runGameLoopTick() {
    if (!this.game) return;
    const now = Date.now();
    if (!activeSocketCount(this.ctx.getWebSockets())) {
      if (now < this.hotReconnectUntil) {
        this.lastStepAt = now;
        return;
      }
      this.stopGameLoop();
      return;
    }
    this.hotReconnectUntil = 0;
    const startedAt = monotonicNow();
    try {
      const previousStepAt = this.lastStepAt;
      this.cleanupDisconnectedHumans(now);
      const result = advanceSimulation(this.game, previousStepAt, now, { carryRemainder: true });
      this.lastStepAt = result.lastStepAt;
      const sample = this.recordTickDiagnostics(now, startedAt, result);
      sample.gapMs = Math.max(0, now - previousStepAt);
      if (result.droppedMs > 0) {
        console.warn(JSON.stringify({
          event: "echo-front-simulation-catchup-capped",
          droppedMs: result.droppedMs,
          simulatedMs: result.simulatedMs,
        }));
      }
      this.broadcastEvents(sample);
      this.broadcastSnapshot(false, sample);
      this.triggerAiDecisionRefresh(now);
    } catch (error) {
      this.reportRuntimeError(error, { phase: "game-loop", mode: this.mode });
    }
  }

  diagnosticsResponse(requestUrl) {
    const headers = { "Cache-Control": "no-store" };
    if (!this.game) {
      return Response.json({
        ok: true,
        diagnosticsEnabled: true,
        roomActive: false,
        mode: this.mode,
        sockets: activeSocketCount(this.ctx.getWebSockets()),
        room: this.diagnosticsStats,
      }, { headers });
    }
    const entityId = requestUrl.searchParams.get("entity") || null;
    return Response.json({
      ok: true,
      diagnosticsEnabled: true,
      roomActive: true,
      mode: this.mode,
      tutorial: this.tutorial,
      sockets: activeSocketCount(this.ctx.getWebSockets()),
      disconnectedHumans: this.disconnectedHumans.size,
      loopRunning: Boolean(this.gameLoopTimer),
      hotReconnectMsRemaining: Math.max(0, this.hotReconnectUntil - Date.now()),
      lastStepAt: this.lastStepAt,
      lastSnapshotAt: this.lastSnapshotAt,
      room: this.diagnosticsStats,
      game: this.game.diagnostics({ entityId }),
    }, { headers });
  }

  async fetch(request) {
    const requestUrl = new URL(request.url);
    if (requestUrl.pathname === "/internal/ai-budget") {
      return Response.json(await this.readStoredBudget(), { headers: { "Cache-Control": "no-store" } });
    }
    if (requestUrl.pathname === "/internal/ai-budget/consume" && request.method === "POST") {
      return Response.json(await this.consumeStoredBudget(), { headers: { "Cache-Control": "no-store" } });
    }
    if (requestUrl.pathname === "/internal/br-join-status") {
      const queryPlayerId = normalizePlayerSessionId(requestUrl.searchParams.get("player"));
      if (!this.game) {
        return Response.json({ ok: true, joinable: true, reason: "empty", roomActive: false }, {
          headers: { "Cache-Control": "no-store" },
        });
      }
      if (this.mode !== "battle-royale") {
        return Response.json({ ok: true, joinable: false, reason: "mode-mismatch", roomActive: true }, {
          headers: { "Cache-Control": "no-store" },
        });
      }
      const status = typeof this.game.api.joinStatusFor === "function"
        ? this.game.api.joinStatusFor(queryPlayerId, Date.now(), { allowEarlyDropIn: !this.tutorial })
        : { joinable: true, reason: "legacy" };
      return Response.json({ ok: true, roomActive: true, ...status }, {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (requestUrl.pathname === "/internal/br-lobby" || requestUrl.pathname === "/internal/br-lobby/advance") {
      const queryPlayerId = normalizePlayerSessionId(requestUrl.searchParams.get("player"));
      const excludeRoom = requestUrl.searchParams.get("exclude");
      const result = await this.resolveBattleRoyaleLobby({
        playerId: queryPlayerId,
        mods: requestUrl.searchParams.get("mods") === "1",
        excludeRoom,
      });
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }
    if (requestUrl.pathname === "/internal/ai-enemies") {
      const headers = { "Cache-Control": "no-store" };
      if (request.method === "POST") {
        let body = {};
        try { body = await request.json(); } catch {}
        if (!this.game && body.mode) {
          await this.ensureGame(body.mode, { tutorial: Boolean(body.tutorial) });
        }
        await this.syncAiBudgetState();
        if (typeof body.enemyAiMode === "string") {
          this.applyEnemyAiMode(body.enemyAiMode);
        }
        if (body.trigger === true && this.aiDecisionsService()) {
          try {
            const batch = await this.aiDecisionsService().refreshOnce({
              env: this.env,
              reserveBudget: () => this.reserveGlobalAiBudget(),
              now: Date.now(),
            });
            this.broadcastEvents();
            return Response.json({
              ok: true,
              batch,
              state: this.aiDecisionsService().describe(),
            }, { headers });
          } catch (error) {
            this.broadcastEvents();
            return Response.json({
              ok: false,
              code: error?.code ?? "DECISIONS_API_ERROR",
              error: String(error?.message ?? error),
              state: this.aiDecisionsService().describe(),
            }, { status: Number(error?.status) || 502, headers });
          }
        }
      }
      await this.syncAiBudgetState();
      return Response.json({
        ok: true,
        roomActive: Boolean(this.game),
        mode: this.mode,
        state: this.aiDecisionsService()?.describe() ?? null,
      }, { headers });
    }
    if (requestUrl.pathname === "/api/diagnostics") return this.diagnosticsResponse(requestUrl);
    if (requestUrl.pathname === "/api/play-error") return this.runtimeErrorResponse();
    if (requestUrl.pathname === "/api/engine-command") return handleEngineControlRequest(this, request);
    if (requestUrl.pathname === "/api/engine-lab") {
      const expected = this.env.ENGINE_LAB_TOKEN;
      const hasConfiguredToken = typeof expected === "string" && expected.length >= 32;
      const isLocalLoopback =
        requestUrl.hostname === "127.0.0.1" ||
        requestUrl.hostname === "localhost" ||
        requestUrl.hostname === "::1";
      if (!hasConfiguredToken && !isLocalLoopback) {
        return Response.json({ ok: false }, { status: 401 });
      }
      if (hasConfiguredToken && request.headers.get("X-Engine-Lab-Token") !== expected) {
        return Response.json({ ok: false }, { status: 401 });
      }
      return handleEngineLabRequest(this, request);
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket required", { status: 426 });
    }

    const mode = normalizeGameMode(requestUrl.searchParams.get("mode"));
    const tutorial = requestUrl.searchParams.get("tutorial") === "1";
    const enemyAi = normalizeEnemyAiMode(requestUrl.searchParams.get("enemyAi"));
    const snapshotProtocol = requestUrl.searchParams.get("snapshotProtocol") === "delta-v1" ? "delta-v1" : null;
    const mods = !tutorial && requestUrl.searchParams.get("mods") === "1";
    const requestedRoomName = (requestUrl.searchParams.get("room") || this.roomName || "public").slice(0, 64);
    this.roomName = requestedRoomName;
    let phase = "delete-alarm";
    let playerId = null;
    let server = null;
    try {
      await this.ctx.storage.deleteAlarm();
      phase = "ensure-game";
      await this.ensureGame(mode, { tutorial, mods });
      await this.syncAiBudgetState();
      this.applyEnemyAiMode(enemyAi);
      this.hotReconnectUntil = 0;
      this.lastStepAt = Date.now();
      phase = "cleanup-disconnected-humans";
      this.cleanupDisconnectedHumans();

      const requestedPlayerId = normalizePlayerSessionId(requestUrl.searchParams.get("player"));
      playerId = requestedPlayerId ?? crypto.randomUUID();
      const previousSockets = this.socketsForPlayer(playerId);
      const otherActiveHumans = otherActiveSocketCount(this.ctx.getWebSockets(), previousSockets);
      this.disconnectedHumans.delete(playerId);

      phase = "connect-human";
      let joined;
      try {
        joined = this.game.api.connectHuman(playerId, Date.now(), { allowEarlyDropIn: !tutorial });
      } catch (joinError) {
        const recovery = decideBattleRoyaleJoinRecovery({
          mode,
          error: joinError,
          otherActiveHumans,
        });
        if (recovery === "reset-room") {
          phase = "reset-stale-game";
          await this.resetGame(mode, { tutorial, mods });
          await this.syncAiBudgetState();
          this.applyEnemyAiMode(enemyAi);
          this.hotReconnectUntil = 0;
          this.lastStepAt = Date.now();
          phase = "connect-human";
          joined = this.game.api.connectHuman(playerId, Date.now(), { allowEarlyDropIn: !tutorial });
        } else if (recovery === "redirect-room") {
          phase = "redirect-busy-room";
          const suggestedRoom = await this.resolveSuggestedBattleRoyaleRoom(this.roomName, playerId);
          const pair = Object.values(new WebSocketPair());
          const client = pair[0];
          server = pair[1];
          this.ctx.acceptWebSocket(server);
          server.serializeAttachment({ redirected: true, playerId, mode, tutorial, mods });
          server.send(JSON.stringify({
            type: "room-busy",
            reason: "battle-royale-in-progress",
            mode,
            suggestedRoom,
          }));
          server.close(4009, "Match already in progress");
          return new Response(null, { status: 101, webSocket: client });
        } else {
          throw joinError;
        }
      }

      phase = "create-websocket-pair";
      const pair = Object.values(new WebSocketPair());
      const client = pair[0];
      server = pair[1];
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ playerId, mode, tutorial, mods, enemyAi, snapshotProtocol });

      phase = "initial-snapshot";
      const initialSnapshot = typeof this.game.api.snapshotFor === "function"
        ? this.game.api.snapshotFor(playerId)
        : this.game.api.snapshot();
      phase = "send-welcome";
      server.send(JSON.stringify({
        type: "welcome",
        playerId,
        team: joined.team,
        mode,
        tutorial, mods,
        resumed: Boolean(joined.resumed),
        layout: this.game.host.services.has("building-destruction")
          ? this.game.host.services.get("building-destruction").layout() : undefined,
        snapshot: initialSnapshot,
      }));

      if (snapshotProtocol === "delta-v1") {
        this.snapshotStreams.set(server, { previous: initialSnapshot, sequence: 0 });
      }

      phase = "replace-old-sockets";
      for (const oldSocket of previousSockets) {
        try { oldSocket.close(4001, "Reconnected"); } catch {}
      }

      phase = "start-game-loop";
      this.startGameLoop();
      // The welcome already includes a complete snapshot for this socket.
      // Everyone else receives the new player on the next regular tick.
      // Re-broadcasting to all sockets after every join has quadratic cost.
      phase = "complete";
      this.clearRuntimeError();
      return new Response(null, { status: 101, webSocket: client });
    } catch (error) {
      this.reportRuntimeError(error, { phase, mode, playerId }, server);
      try { server?.close(1011, "Server startup failed"); } catch {}
      throw error;
    }
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return;
    const attachment = ws.deserializeAttachment();
    if (attachment?.redirected) return;
    const mode = attachment?.mode ?? "tdm";
    const tutorial = attachment?.tutorial === true;
    const mods = attachment?.mods === true;
    const playerId = attachment?.playerId ?? null;
    try {
      await this.ensureGame(mode, { tutorial, mods });
      let data;
      try { data = JSON.parse(message); } catch { return; }
      if (!playerId) return;
      const now = Date.now();
      if (data.type === "input") {
        this.game.api.handleInput(playerId, data.input ?? {}, now);
        this.inputSamples.push({ at: now });
        if (this.inputSamples.length > 240) this.inputSamples.splice(0, this.inputSamples.length - 240);
      }
      if (data.type === "perf-probe" && Number.isSafeInteger(data.id)
        && data.id >= 0 && data.id <= 1_000_000_000) {
        ws.send(JSON.stringify({ type: "perf-pong", id: data.id, server: this.performanceReport(now) }));
      }
      if (data.type === "settings" && typeof data.enemyAiMode === "string") {
        const nextEnemyAi = this.applyEnemyAiMode(data.enemyAiMode, now);
        try {
          ws.serializeAttachment({ ...(attachment ?? {}), enemyAi: nextEnemyAi });
        } catch {}
        await this.syncAiBudgetState();
        if (nextEnemyAi === "ai") this.triggerAiDecisionRefresh(now);
        this.broadcastEvents();
        this.broadcastSnapshot(true);
      }
      if (tutorial && data.type === "tutorial:speech-complete") {
        this.game.api.tutorialAcknowledge?.(playerId, data.phase, now);
      }
      this.startGameLoop();
      this.broadcastEvents();
    } catch (error) {
      this.reportRuntimeError(error, {
        phase: "websocket-message",
        mode,
        playerId,
      }, ws);
      throw error;
    }
  }

  markSocketDisconnected(ws) {
    this.snapshotStreams.delete(ws);
    const attachment = ws.deserializeAttachment();
    if (attachment?.redirected) return;
    const playerId = attachment?.playerId;
    if (!playerId || !this.game) return;
    if (this.socketsForPlayer(playerId, ws).length) return;
    this.game.api.suspendHuman(playerId);
    this.disconnectedHumans.set(playerId, Date.now());
  }

  async webSocketClose(ws) {
    try {
      if (isRedirectedSocket(ws)) return;
      this.markSocketDisconnected(ws);
      this.broadcastSnapshot(true);
      await this.scheduleCleanupIfEmpty(ws);
    } catch (error) {
      this.reportRuntimeError(error, {
        phase: "websocket-close",
        mode: ws.deserializeAttachment()?.mode ?? this.mode,
        playerId: ws.deserializeAttachment()?.playerId ?? null,
      });
    }
  }

  async webSocketError(ws) {
    try {
      if (isRedirectedSocket(ws)) return;
      this.markSocketDisconnected(ws);
      await this.scheduleCleanupIfEmpty(ws);
    } catch (error) {
      this.reportRuntimeError(error, {
        phase: "websocket-error",
        mode: ws.deserializeAttachment()?.mode ?? this.mode,
        playerId: ws.deserializeAttachment()?.playerId ?? null,
      });
    }
  }

  async scheduleCleanupIfEmpty(closingSocket = null) {
    const sockets = this.ctx.getWebSockets();
    if (activeSocketCount(sockets, closingSocket) > 0) return;
    this.hotReconnectUntil = Math.max(this.hotReconnectUntil, Date.now() + HOT_RECONNECT_KEEPALIVE_MS);
    this.startGameLoop();
    await this.ctx.storage.setAlarm(cleanupDeadline());
  }

  async alarm() {
    if (activeSocketCount(this.ctx.getWebSockets()) > 0) {
      await this.ctx.storage.deleteAlarm();
      this.hotReconnectUntil = 0;
      this.startGameLoop();
      return;
    }
    this.stopGameLoop();
    if (this.game) {
      await this.game.host.stop();
      this.game = null;
    }
    this.mode = null;
    this.lab = null;
    this.tutorial = false;
    this.disconnectedHumans.clear();
    this.snapshotStreams = new WeakMap();
    this.hotReconnectUntil = 0;
    this.lastStepAt = Date.now();
    this.lastSnapshotAt = 0;
    this.diagnosticsStats = freshDiagnosticsStats();
    this.inputSamples = [];
    this.lastRuntimeError = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  broadcastEvents(performanceSample = null) {
    if (!this.game) return;
    const packets = this.game.drainEvents();
    if (!packets.length) return;
    this.diagnosticsStats.eventBroadcasts += 1;
    this.diagnosticsStats.eventPacketsBroadcast += packets.length;
    for (const socket of this.ctx.getWebSockets()) {
      if (isRedirectedSocket(socket)) continue;
      try {
        const playerId = socket.deserializeAttachment()?.playerId;
        const selected = typeof this.game.api.eventsForPlayer === "function"
          ? this.game.api.eventsForPlayer(playerId, packets)
          : packets;
        if (!selected.length) continue;
        const message = JSON.stringify({ type: "events", events: selected });
        socket.send(message);
        if (performanceSample) {
          performanceSample.eventsSent += selected.length;
          performanceSample.eventCharacters += message.length;
        }
      } catch (error) {
        let playerId = null;
        try { playerId = socket.deserializeAttachment()?.playerId ?? null; } catch {}
        this.reportRuntimeError(error, {
          phase: "broadcast-events",
          mode: this.mode,
          playerId,
        }, socket);
      }
    }
  }

  broadcastSnapshot(force = false, performanceSample = null) {
    if (!this.game) return;
    const now = Date.now();
    const interval = Number(this.game.api.snapshotIntervalMs) || 100;
    if (!force && now - this.lastSnapshotAt < interval) return;
    this.lastSnapshotAt = now;
    this.diagnosticsStats.snapshotBroadcasts += 1;

    if (typeof this.game.api.snapshotFor !== "function") {
      let message;
      try {
        message = JSON.stringify({ type: "snapshot", snapshot: this.game.api.snapshot(now) });
      } catch (error) {
        this.reportRuntimeError(error, { phase: "build-broadcast-snapshot", mode: this.mode });
        return;
      }
      for (const socket of this.ctx.getWebSockets()) {
        if (isRedirectedSocket(socket)) continue;
        try {
          socket.send(message);
          if (performanceSample) {
            performanceSample.snapshotsSent += 1;
            performanceSample.snapshotCharacters += message.length;
          }
        } catch (error) {
          let playerId = null;
          try { playerId = socket.deserializeAttachment()?.playerId ?? null; } catch {}
          this.reportRuntimeError(error, {
            phase: "send-broadcast-snapshot",
            mode: this.mode,
            playerId,
          }, socket);
        }
      }
      return;
    }

    const sockets = this.ctx.getWebSockets().filter((socket) => !isRedirectedSocket(socket));
    if (!sockets.length) return;
    const poolEntities = sockets.length > 1;
    // Pool semantically identical rows across personalized snapshots. Every
    // player still gets their own map, navigation and other private state.
    // This allows the lossless patcher to reuse entity deltas for 50+ viewers.
    const sharedEntities = poolEntities ? new Map() : null;
    const deltaMemo = poolEntities ? new WeakMap() : null;
    const fleet = this.game.host.services.has("vehicles")
      ? this.game.host.services.get("vehicles") : null;
    const originalFleetSnapshot = typeof fleet?.snapshot === "function" ? fleet.snapshot : null;
    let cachedFleetSnapshot;
    if (originalFleetSnapshot) {
      // Network snapshots are built synchronously from one unchanged world.
      // Cache the full vehicle fleet for this broadcast ONLY. Game simulation,
      // collision, AI and interactions still read fresh vehicle state.
      fleet.snapshot = (...args) => {
        if (args.length) return originalFleetSnapshot.apply(fleet, args);
        if (cachedFleetSnapshot === undefined) {
          cachedFleetSnapshot = originalFleetSnapshot.call(fleet);
        }
        return cachedFleetSnapshot;
      };
    }
    try {
      const sendSnapshots = () => {
        for (const socket of sockets) {
          try {
            const attachment = socket.deserializeAttachment();
            const playerId = attachment?.playerId;
            const snapshot = this.game.api.snapshotFor(playerId, now);
            if (poolEntities && Array.isArray(snapshot.entities)) {
              snapshot.entities = snapshot.entities.map(entity => {
                if (!entity || typeof entity.id !== "string") return entity;
                const json = JSON.stringify(entity);
                const entry = sharedEntities.get(entity.id);
                if (entry?.json === json) return entry.entity;
                sharedEntities.set(entity.id, { json, entity });
                return entity;
              });
            }
            let message;
            if (attachment?.snapshotProtocol === "delta-v1") {
              const previous = this.snapshotStreams.get(socket);
              const encoded = encodeSnapshotMessage(
                snapshot, previous?.previous, previous?.sequence ?? 0, previous?.fullSize ?? 0,
                deltaMemo,
              );
              this.snapshotStreams.set(socket, {
                previous: encoded.next, sequence: encoded.sequence, fullSize: encoded.fullSize,
              });
              message = encoded.message;
            } else {
              message = JSON.stringify({ type: "snapshot", snapshot });
            }
            socket.send(message);
            if (performanceSample) {
              performanceSample.snapshotsSent += 1;
              performanceSample.snapshotCharacters += message.length;
            }
          } catch (error) {
            let playerId = null;
            try { playerId = socket.deserializeAttachment()?.playerId ?? null; } catch {}
            this.reportRuntimeError(error, {
              phase: "personal-snapshot",
              mode: this.mode,
              playerId,
            }, socket);
          }
        }
      };
      if (typeof this.game.api.withSnapshotBatch === "function") {
        this.game.api.withSnapshotBatch(sendSnapshots);
      } else {
        sendSnapshots();
      }
    } finally {
      if (originalFleetSnapshot) fleet.snapshot = originalFleetSnapshot;
    }
  }
}
