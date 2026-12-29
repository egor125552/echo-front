import { decodeSnapshotMessage } from "../snapshot-delta.js";

export const manifest = {
  id: "cloudflare-session",
  requires: ["keyboard-input"],
};

export const SESSION_STORAGE_KEY = "echo-front-player-session-v1";
export const PLAYER_STORAGE_KEY = "echo-front-player-id-v1";
export const RECONNECT_DELAYS_MS = [150, 500, 1000, 2000, 5000];

export function isPlayerSessionId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value ?? ""));
}

export function reconnectDelayForAttempt(attempt) {
  const index = Math.max(0, Math.min(RECONNECT_DELAYS_MS.length - 1, Number(attempt || 1) - 1));
  return RECONNECT_DELAYS_MS[index];
}

export const ENEMY_AI_MODE_KEY = "echo-front.enemy-ai-mode";

function normalizeMode(value) {
  return value === "battle-royale" || value === "br" ? "battle-royale" : "tdm";
}

export function normalizeEnemyAiMode(value) {
  return value === "ai" || value === "gemini" || value === "gemini-decision-1"
    ? "ai"
    : "standard";
}

function socketStateName(value) {
  if (value === WebSocket.CONNECTING) return "connecting";
  if (value === WebSocket.OPEN) return "open";
  if (value === WebSocket.CLOSING) return "closing";
  if (value === WebSocket.CLOSED) return "closed";
  return "unknown";
}

function loadOrCreateSessionId() {
  try {
    const persistent = localStorage.getItem(PLAYER_STORAGE_KEY);
    if (isPlayerSessionId(persistent)) return persistent.toLowerCase();

    const previous = sessionStorage.getItem(SESSION_STORAGE_KEY);
    const id = isPlayerSessionId(previous) ? previous.toLowerCase() : crypto.randomUUID();
    localStorage.setItem(PLAYER_STORAGE_KEY, id);
    sessionStorage.setItem(SESSION_STORAGE_KEY, id);
    return id;
  } catch {
    try {
      const stored = sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (isPlayerSessionId(stored)) return stored.toLowerCase();
      const created = crypto.randomUUID();
      sessionStorage.setItem(SESSION_STORAGE_KEY, created);
      return created;
    } catch {
      return crypto.randomUUID();
    }
  }
}

export async function setup(ctx) {
  const input = ctx.services.get("input");
  const sessionId = loadOrCreateSessionId();
  let socket = null;
  let playerId = sessionId;
  let desiredRoom = null;
  let desiredMode = "tdm";
  let desiredTutorial = false;
  let desiredMods = false;
  let enemyAiMode = (() => {
    try { return normalizeEnemyAiMode(localStorage.getItem(ENEMY_AI_MODE_KEY)); }
    catch { return "standard"; }
  })();
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let roomRedirectCount = 0;
  let latestSnapshot = null;
  let latestSequence = 0;
  let frameStats = {
    snapshots: 0, maxSnapshotGapMs: 0, lastSnapshotAt: 0,
    maxParseMs: 0, maxDispatchMs: 0, receivedCharacters: 0,
  };

  function takeFrameStats() {
    const { lastSnapshotAt, ...result } = frameStats;
    frameStats = {
      snapshots: 0, maxSnapshotGapMs: 0, lastSnapshotAt,
      maxParseMs: 0, maxDispatchMs: 0, receivedCharacters: 0,
    };
    return {
      ...result,
      maxSnapshotGapMs: Math.round(result.maxSnapshotGapMs * 10) / 10,
      maxParseMs: Math.round(result.maxParseMs * 10) / 10,
      maxDispatchMs: Math.round(result.maxDispatchMs * 10) / 10,
      outgoingBufferedBytes: socket?.bufferedAmount ?? 0,
    };
  }

  function send(type, payload = {}) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify({ type, ...payload }));
      return true;
    } catch (error) {
      ctx.events.emit("network:error", {
        room: desiredRoom,
        mode: desiredMode,
        phase: "send",
        endpoint: "/api/play",
        message: String(error?.message ?? error ?? "WebSocket send failed"),
      });
      return false;
    }
  }

  function sendInput(details = {}) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const sampled = input.sample();
    ctx.events.emit("network:input-sampled", {
      input: sampled,
      reason: details?.reason ?? null,
    });
    send("input", { input: sampled });
  }

  ctx.events.on("input:changed", sendInput);

  function emitSnapshot(snapshot) {
    if (ctx.services.has("snapshot-smoothing")) ctx.events.emit("game:snapshot:raw", snapshot);
    else ctx.events.emit("game:snapshot", snapshot);
  }

  function emitGamePacket(packet) {
    if (!packet?.event) return;
    ctx.events.emit("game:event", packet);
    if (packet.event === "battle-royale:started") sendInput({ reason: "battle-royale:started" });
  }

  function clearReconnectTimer() {
    if (reconnectTimer != null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function createFallbackBattleRoyaleRoom() {
    const stamp = Date.now().toString(36);
    const rand = Math.random().toString(36).slice(2, 6);
    return `br-${stamp}-${rand}`;
  }

  function redirectToFreshRoom(ws, previousRoom, suggestedRoom, reason = "battle-royale-in-progress") {
    const nextRoom = typeof suggestedRoom === "string" && suggestedRoom.trim()
      ? suggestedRoom.trim()
      : createFallbackBattleRoyaleRoom();
    roomRedirectCount += 1;
    desiredRoom = nextRoom;
    reconnectAttempt = 0;
    clearReconnectTimer();
    if (socket === ws) socket = null;
    latestSnapshot = null;
    latestSequence = 0;
    input.disable();
    try { ws?.close?.(1000, "Switching to fresh room"); } catch {}
    ctx.events.emit("network:room-redirected", {
      fromRoom: previousRoom,
      room: nextRoom,
      mode: desiredMode,
      reason,
    });
    if (roomRedirectCount <= 3) {
      openSocket();
    } else {
      scheduleReconnect();
    }
  }

  function scheduleReconnect() {
    if (!desiredRoom || reconnectTimer != null) return;
    reconnectAttempt += 1;
    const delay = reconnectDelayForAttempt(reconnectAttempt);
    ctx.events.emit("network:reconnecting", {
      room: desiredRoom,
      mode: desiredMode,
      attempt: reconnectAttempt,
      delay,
    });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openSocket();
    }, delay);
  }

  function openSocket() {
    if (!desiredRoom) return;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

    const room = desiredRoom;
    const mode = desiredMode;
    const tutorial = desiredTutorial;
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${protocol}//${location.host}/api/play?room=${encodeURIComponent(room)}&mode=${encodeURIComponent(mode)}&player=${encodeURIComponent(sessionId)}&tutorial=${tutorial ? "1" : "0"}&enemyAi=${encodeURIComponent(enemyAiMode)}&snapshotProtocol=delta-v1${desiredMods ? "&mods=1" : ""}`;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      ctx.events.emit("network:error", {
        room,
        mode,
        phase: "construct",
        endpoint: "/api/play",
        message: String(error?.message ?? error ?? "Could not create WebSocket"),
      });
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.addEventListener("open", () => {
      if (socket !== ws) return;
      frameStats = {
        snapshots: 0, maxSnapshotGapMs: 0, lastSnapshotAt: 0,
        maxParseMs: 0, maxDispatchMs: 0, receivedCharacters: 0,
      };
      input.enable();
      sendInput({ reason: "network:open" });
      ctx.events.emit("network:connected", {
        room,
        mode,
        tutorial,
        reconnecting: reconnectAttempt > 0,
      });
    });

    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      const arrivedAt = performance.now();
      let data;
      try {
        data = JSON.parse(event.data);
      } catch (error) {
        ctx.events.emit("network:error", {
          room,
          mode: desiredMode,
          phase: "message-parse",
          endpoint: "/api/play",
          message: String(error?.message ?? "Invalid server message"),
        });
        return;
      }
      const parsedAt = performance.now();
      if (data.type === "perf-pong") {
        ctx.events.emit("network:perf-pong", {
          id: data.id, server: data.server ?? null,
          client: takeFrameStats(),
          receivedAt: performance.now(),
        });
        return;
      }
      frameStats.maxParseMs = Math.max(frameStats.maxParseMs, parsedAt - arrivedAt);
      frameStats.receivedCharacters += event.data.length;
      if (data.type === "welcome" || data.type === "snapshot" || data.type === "snapshot-delta") {
        if (frameStats.lastSnapshotAt > 0) {
          frameStats.maxSnapshotGapMs = Math.max(
            frameStats.maxSnapshotGapMs, arrivedAt - frameStats.lastSnapshotAt,
          );
        }
        frameStats.lastSnapshotAt = arrivedAt;
        frameStats.snapshots += 1;
      }
      if (data.type === "welcome") {
        if (Boolean(data.mods) !== desiredMods) {
          disconnect();
          ctx.events.emit("network:error", {message:"Сервер выбрал другие правила. Обновите игру."});
          ctx.events.emit("network:disconnected", {code:1000, willReconnect:false});
          return;
        }
        const wasReconnect = reconnectAttempt > 0 || data.resumed === true;
        playerId = data.playerId;
        desiredMode = normalizeMode(data.mode ?? mode);
        reconnectAttempt = 0;
        roomRedirectCount = 0;
        ctx.events.emit("network:welcome", data);
        if (wasReconnect) {
          ctx.events.emit("network:reconnected", {
            room,
            mode: desiredMode,
            resumed: data.resumed === true,
          });
        }
        latestSnapshot = data.snapshot ?? null;
        latestSequence = 0;
        if (data.snapshot) emitSnapshot(data.snapshot);
      } else if (data.type === "snapshot" || data.type === "snapshot-delta") {
        try {
          const decoded = decodeSnapshotMessage(data, latestSnapshot, latestSequence);
          latestSnapshot = decoded.snapshot;
          latestSequence = decoded.sequence;
          emitSnapshot(latestSnapshot);
        } catch (error) {
          ctx.events.emit("network:error", {
            room, mode: desiredMode, phase: "snapshot-delta",
            endpoint: "/api/play", message: String(error?.message ?? error),
          });
          ws.close(4002, "Snapshot stream lost synchronization");
          return;
        }
      } else if (data.type === "event") {
        emitGamePacket(data);
      } else if (data.type === "events") {
        for (const packet of data.events ?? []) emitGamePacket(packet);
      } else if (data.type === "room-busy") {
        redirectToFreshRoom(ws, room, data.suggestedRoom, data.reason ?? "battle-royale-in-progress");
        return;
      } else if (data.type === "server-error") {
        ctx.events.emit("network:server-error", {
          room,
          mode: desiredMode,
          endpoint: "/api/play",
          error: data.error ?? null,
        });
      }
      frameStats.maxDispatchMs = Math.max(frameStats.maxDispatchMs, performance.now() - parsedAt);
    });

    ws.addEventListener("close", (event) => {
      if (socket !== ws) return;
      if (Number(event.code) === 4009 && desiredRoom && desiredMode === "battle-royale") {
        redirectToFreshRoom(ws, room, null, event.reason || "battle-royale-in-progress");
        return;
      }
      socket = null;
      latestSnapshot = null;
      latestSequence = 0;
      input.disable();
      ctx.events.emit("network:disconnected", {
        room,
        mode: desiredMode,
        code: event.code,
        reason: event.reason || null,
        wasClean: Boolean(event.wasClean),
        endpoint: "/api/play",
        willReconnect: Boolean(desiredRoom),
      });
      scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      if (socket !== ws) return;
      ctx.events.emit("network:error", {
        room,
        mode: desiredMode,
        phase: "socket",
        endpoint: "/api/play",
        readyState: socketStateName(ws.readyState),
        attempt: reconnectAttempt,
        message: "WebSocket connection failed",
      });
    });
  }

  function connect(room = "public", { mode = "tdm", tutorial = false, mods = false } = {}) {
    desiredRoom = room;
    desiredMode = normalizeMode(mode);
    desiredTutorial = Boolean(tutorial);
    desiredMods = !tutorial && mods === true;
    roomRedirectCount = 0;
    clearReconnectTimer();
    openSocket();
  }

  function disconnect() {
    desiredRoom = null;
    desiredTutorial = false;
    reconnectAttempt = 0;
    roomRedirectCount = 0;
    clearReconnectTimer();
    const ws = socket;
    socket = null;
    input.disable();
    try { ws?.close(1000, "Client disconnect"); } catch {}
  }

  function setEnemyAiMode(value) {
    const next = normalizeEnemyAiMode(value);
    enemyAiMode = next;
    try { localStorage.setItem(ENEMY_AI_MODE_KEY, next); } catch {}
    if (socket?.readyState === WebSocket.OPEN) {
      send("settings", { enemyAiMode: next });
    }
    ctx.events.emit("enemy-ai:mode-changed", { mode: next });
    return next;
  }

  ctx.services.provide("network", {
    connect,
    disconnect,
    send,
    setEnemyAiMode,
    get playerId() { return playerId; },
    get sessionId() { return sessionId; },
    get room() { return desiredRoom; },
    get mode() { return desiredMode; },
    get mods() { return desiredMods; },
    get tutorial() { return desiredTutorial; },
    get enemyAiMode() { return enemyAiMode; },
    get connected() { return socket?.readyState === WebSocket.OPEN; },
    get reconnecting() { return Boolean(desiredRoom && !this.connected); },
  });
}
