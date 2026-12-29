export const DEPLOYMENT_DURATION_MS = 0;
export const INITIAL_ZONE_RADIUS = 1450;
export const FINAL_ZONE_RADIUS = 35;
export const ZONE_GRACE_MS = 3 * 60_000;
export const ZONE_SHRINK_MS = 20 * 60_000;
export const FINAL_ZONE_HOLD_MS = 3 * 60_000;
export const FINAL_ZONE_COLLAPSE_MS = 3 * 60_000;
export const ZONE_DAMAGE_PER_SECOND = 12;
export const ZONE_STEERING_BUFFER = 70;
export const REMAINING_THRESHOLDS = [75, 50, 25, 10, 5, 2, 1];

export const manifest = {
  id: "battle-royale",
  version: "1.2.0",
  requires: ["entities", "health", "movement", "map-test-arena"],
  capabilities: ["services.consume", "services.provide", "components.read", "events.on", "events.emit"],
};

function clamp01(value) {
  return Math.max(0, Math.min(1, Number(value) || 0));
}

export function effectiveZoneSteeringBuffer(radius) {
  const r = Math.max(0, Number(radius) || 0);
  return Math.min(ZONE_STEERING_BUFFER, r * 0.22);
}

export function shouldSteerForZone(distance, radius) {
  const r = Math.max(0, Number(radius) || 0);
  if (r <= 1) return Number(distance) > 0.5;
  const buffer = effectiveZoneSteeringBuffer(r);
  return Number(distance) >= Math.max(2.5, r - buffer);
}

export function zoneSteeringPoint(x, z, radius) {
  const px = Number(x) || 0;
  const pz = Number(z) || 0;
  const distance = Math.hypot(px, pz);
  if (!shouldSteerForZone(distance, radius)) return null;
  const r = Math.max(0, Number(radius) || 0);
  const buffer = effectiveZoneSteeringBuffer(r);
  const safeRadius = Math.max(Math.min(r * 0.62, Math.max(0, r - 3.5)), r - buffer * 2);
  const scale = distance > 0 ? Math.min(1, safeRadius / distance) : 0;
  return { x: px * scale, y: 0, z: pz * scale, distance, radius: r };
}

export function zoneDamageForElapsed(elapsedMs) {
  const elapsed = Math.max(0, Number(elapsedMs) || 0);
  return ZONE_DAMAGE_PER_SECOND * (elapsed / 1000);
}

export function evaluateBattleRoyaleSurvivors(survivors, { teamOf, teamSizeOf } = {}) {
  if (!Array.isArray(survivors) || survivors.length === 0) {
    return {
      ended: true,
      winnerId: null,
      winnerTeam: 0,
      winnerIds: [],
      squadVictory: false,
      survivorCount: 0,
    };
  }
  const getTeam = (entity) => Number(teamOf?.(entity.id) ?? entity.team) || 0;
  if (survivors.length > 1) {
    const firstTeam = getTeam(survivors[0]);
    const sameHumanSquad = firstTeam >= 100_000
      && survivors.every((entity) => getTeam(entity) === firstTeam);
    if (!sameHumanSquad) return { ended: false };
  }
  const humanWinner = survivors.find((entity) => !entity.bot && entity.kind === "human");
  const winner = humanWinner ?? survivors[0];
  const winnerTeam = getTeam(winner);
  const recordedTeamSize = Math.max(survivors.length, Number(teamSizeOf?.(winnerTeam)) || 0);
  const squadVictory = winnerTeam >= 100_000
    ? recordedTeamSize > 1
    : survivors.length > 1;
  return {
    ended: true,
    winnerId: winner?.id ?? null,
    winnerTeam,
    winnerIds: survivors.map((entity) => entity.id),
    squadVictory,
    survivorCount: survivors.length,
  };
}

export async function setup(ctx) {
  const entities = ctx.services.get("entities");
  const health = ctx.services.get("health");
  let phase = "waiting";
  let deploymentStartedAt = 0;
  let deploymentCompletedAt = 0;
  let deploymentInProgress = false;
  let zoneClockStartedAt = 0;
  let startedAt = 0;
  let endedAt = 0;
  let winnerId = null;
  let winnerTeam = 0;
  let winnerIds = [];
  let squadVictory = false;
  let total = 0;
  let lastZoneDamageAt = 0;
  let zoneClosingAnnounced = false;
  let previousAlive = 0;
  const announced = new Set();
  const placements = new Map();
  const landedHumans = new Set();
  const teamMembers = new Map();
  let autoRespawnCheck = null;

  function hasPendingAutoRespawn() {
    if (!autoRespawnCheck) return false;
    return entities.all().some((entity) => (
      !entity.alive && !entity.bot && entity.kind === "human" && Boolean(autoRespawnCheck(entity.id))
    ));
  }

  function teamIdOf(entityId) {
    const compTeam = Number(ctx.components.get(entityId, "Team")?.id) || 0;
    if (compTeam > 0) return compTeam;
    return Number(entities.get(entityId)?.team) || 0;
  }

  function recordTeamMembership(entityId) {
    const teamId = teamIdOf(entityId);
    if (!entityId || teamId <= 0) return;
    let members = teamMembers.get(teamId);
    if (!members) {
      members = new Set();
      teamMembers.set(teamId, members);
    }
    members.add(entityId);
  }

  function syncTeamMemberships() {
    for (const entity of entities.all()) {
      recordTeamMembership(entity.id);
    }
  }

  function teamSizeOf(teamId) {
    if (!teamId || teamId <= 0) return 0;
    syncTeamMemberships();
    return teamMembers.get(teamId)?.size ?? 0;
  }

  function aliveEntities() {
    return entities.all().filter((entity) => entity.alive);
  }

  function aliveHumans() {
    return entities.all().filter((entity) => (
      entity.alive && !entity.bot && entity.kind === "human"
    ));
  }

  function zoneRadiusAt(now = Date.now()) {
    if (!zoneClockStartedAt || now <= zoneClockStartedAt + ZONE_GRACE_MS) return INITIAL_ZONE_RADIUS;
    const progress = clamp01((now - zoneClockStartedAt - ZONE_GRACE_MS) / ZONE_SHRINK_MS);
    if (progress < 1) {
      return INITIAL_ZONE_RADIUS + (FINAL_ZONE_RADIUS - INITIAL_ZONE_RADIUS) * progress;
    }
    // The old 35 m safe circle persisted forever. Three survivors could remain
    // inside it, outside each other's engagement range, for hours. After a
    // short final fight window, close the circle all the way to its centre.
    // Zone pressure then resolves a stalemate through normal health damage.
    const finalAt = zoneClockStartedAt + ZONE_GRACE_MS + ZONE_SHRINK_MS;
    const overtime = clamp01((now - finalAt - FINAL_ZONE_HOLD_MS) / FINAL_ZONE_COLLAPSE_MS);
    return Math.max(0, FINAL_ZONE_RADIUS * (1 - overtime));
  }

  function status(now = Date.now()) {
    const alive = aliveEntities().length;
    return {
      mode: "battle-royale",
      phase,
      alive,
      total,
      deploymentEndsAt: null,
      deployment: {
        active: deploymentInProgress,
        startedAt: deploymentStartedAt || null,
        completedAt: deploymentCompletedAt || null,
      },
      startedAt: startedAt || null,
      ended: phase === "ended",
      endedAt: endedAt || null,
      winnerId,
      winnerTeam,
      winnerIds: [...winnerIds],
      squadVictory,
      zone: {
        x: 0,
        z: 0,
        radius: zoneRadiusAt(now),
        graceEndsAt: zoneClockStartedAt ? zoneClockStartedAt + ZONE_GRACE_MS : null,
      },
    };
  }

  function emitRemaining(alive) {
    for (const threshold of REMAINING_THRESHOLDS) {
      if (alive <= threshold && previousAlive > threshold && !announced.has(threshold)) {
        announced.add(threshold);
        ctx.events.emit("battle-royale:remaining", { alive, threshold });
      }
    }
    previousAlive = alive;
  }

  function dissolveLastSquad() {
    if (phase !== "active") return;
    const survivors = aliveEntities();
    if (survivors.length !== 2) return;
    if (survivors.some((entity) => !entity.bot && entity.kind === "human")) return;
    const teamA = ctx.components.get(survivors[0].id, "Team");
    const teamB = ctx.components.get(survivors[1].id, "Team");
    if (!teamA || !teamB || teamA.id !== teamB.id || teamA.id === 0) return;
    // Never dissolve a human player's squad: surviving squadmates win for the squad.
    if (teamA.id >= 100_000) return;
    teamA.id = 200_001;
    teamB.id = 200_002;
    survivors[0].team = 200_001;
    survivors[1].team = 200_002;
  }

  function finish(now = Date.now()) {
    if (phase === "ended") return;
    syncTeamMemberships();
    const survivors = aliveEntities();
    let evaluation = evaluateBattleRoyaleSurvivors(survivors, {
      teamOf: teamIdOf,
      teamSizeOf,
    });
    // Separate friendly squads cannot resolve the last circle by shooting.
    // Only end when every remaining squad is friendly to every other one.
    if (!evaluation.ended && survivors.every(e => teamIdOf(e.id) >= 100_000 && (e.humanSquad || !e.bot))) {
      const leaders = [...new Set(survivors.map(e => e.humanSquad || e.id))];
      const social = ctx.services.get("social");
      if (leaders.every((a,i) => leaders.slice(i+1).every(b => social.protectsFriendlyFire(a,b)))) {
        evaluation = {ended:true, winnerTeam:0, winnerId:survivors.find(e=>!e.bot)?.id ?? survivors[0].id,
          winnerIds:survivors.map(e=>e.id), squadVictory:true};
      }
    }
    if (!evaluation.ended) return;
    if (hasPendingAutoRespawn()) return;
    phase = "ended";
    endedAt = now;
    deploymentInProgress = false;
    winnerId = evaluation.winnerId;
    winnerTeam = evaluation.winnerTeam;
    winnerIds = evaluation.winnerIds;
    squadVictory = evaluation.squadVictory;
    for (const survivor of survivors) {
      placements.set(survivor.id, 1);
    }
    ctx.events.emit("battle-royale:ended", {
      winnerId,
      winnerTeam,
      winnerIds: [...winnerIds],
      squadVictory,
      alive: survivors.length,
      total,
      endedAt,
    });
  }

  function recordElimination(entityId, killerId = null, now = Date.now(), reason = null) {
    if (phase !== "active" || placements.has(entityId)) return false;
    const alive = aliveEntities().length;
    const placement = alive + 1;
    placements.set(entityId, placement);
    const victim = entities.get(entityId);
    const killer = killerId ? entities.get(killerId) : null;
    const willAutoRespawn = Boolean(
      autoRespawnCheck && victim && !victim.bot && victim.kind === "human" && autoRespawnCheck(entityId),
    );
    ctx.events.emit("battle-royale:eliminated", {
      entityId,
      killerId,
      killerName: killer?.name ? String(killer.name) : null,
      killerIsHuman: Boolean(killer && !killer.bot && killer.kind === "human"),
      victimName: victim?.name ? String(victim.name) : null,
      victimIsHuman: Boolean(victim && !victim.bot && victim.kind === "human"),
      alive,
      placement,
      total,
      ...(willAutoRespawn ? { autoRespawn: true } : {}),
      ...(reason ? { reason } : {}),
    });
    emitRemaining(alive);
    if (deploymentInProgress) completeDeployment(now);
    dissolveLastSquad();
    finish(now);
    return true;
  }

  function forfeit(entityId, now = Date.now(), reason = "disconnect") {
    if (phase !== "active") return false;
    const entity = entities.get(entityId);
    if (!entity?.alive) return false;
    entities.setAlive(entityId, false);
    return recordElimination(entityId, null, Number(now) || Date.now(), reason);
  }

  function completeDeployment(now = Date.now()) {
    if (!deploymentInProgress) return false;
    const humans = aliveHumans();
    if (humans.length > 0 && !humans.every((entity) => landedHumans.has(entity.id))) return false;
    deploymentInProgress = false;
    deploymentCompletedAt = now;
    zoneClockStartedAt = now;
    lastZoneDamageAt = 0;
    ctx.events.emit("battle-royale:deployment-complete", {
      completedAt: now,
      durationMs: Math.max(0, now - deploymentStartedAt),
    });
    return true;
  }

  function arm(now = Date.now()) {
    if (phase !== "waiting") return status(now);
    total = entities.all().length;
    previousAlive = aliveEntities().length;
    startedAt = now;
    deploymentStartedAt = now;
    deploymentCompletedAt = 0;
    deploymentInProgress = true;
    zoneClockStartedAt = 0;
    landedHumans.clear();
    phase = "active";
    ctx.events.emit("battle-royale:deployment", {
      total,
      deploymentEndsAt: null,
      durationMs: 0,
      immediate: true,
      startedAt: now,
    });
    ctx.events.emit("battle-royale:started", {
      total,
      startedAt: now,
      deployment: true,
      zone: { x: 0, z: 0, radius: INITIAL_ZONE_RADIUS },
    });
    return status(now);
  }

  function applyZone(now) {
    if (phase !== "active" || !zoneClockStartedAt || now < zoneClockStartedAt + ZONE_GRACE_MS) return;
    const zoneStartedAt = zoneClockStartedAt + ZONE_GRACE_MS;
    const previousDamageAt = lastZoneDamageAt || zoneStartedAt;
    const elapsedMs = Math.max(0, now - previousDamageAt);
    if (elapsedMs < 1000) return;
    lastZoneDamageAt = now;
    const radius = zoneRadiusAt(now);
    const damage = zoneDamageForElapsed(elapsedMs);
    for (const entity of aliveEntities()) {
      // Damage can eliminate the penultimate player synchronously. That ends
      // the match and declares the survivor. Never damage that winner again
      // from this tick's previously captured list of alive entities.
      if (phase !== "active") break;
      if (!entity.alive) continue;
      const transform = ctx.components.get(entity.id, "Transform");
      if (!transform) continue;
      const distance = Math.hypot(transform.x, transform.z);
      if (distance <= radius) continue;
      const result = health.applyDamage(entity.id, damage, {
        attackerId: null,
        weaponId: "zone",
        now,
      });
      if (result.killed) {
        const isHuman = Boolean(!entity.bot && entity.kind === "human");
        ctx.events.emit("feedback:sound", {
          recipientId: entity.id,
          key: "death.full",
          targetId: entity.id,
          targetName: entity.name ?? null,
          targetIsHuman: isHuman,
          weaponId: "zone",
        });
        if (isHuman) {
          ctx.events.emit("combat:killfeed", {
            killerId: null,
            killerName: null,
            killerIsHuman: false,
            victimId: entity.id,
            victimName: entity.name ?? null,
            victimIsHuman: true,
            victimElectro: Boolean(entity.electroLukashenko),
            weaponId: "zone",
            now,
          });
        }
      }
      if (!entity.bot) {
        ctx.events.emit("battle-royale:zone-damage", {
          entityId: entity.id,
          distance,
          radius,
        });
      }
    }
  }

  function tick(now = Date.now()) {
    if (phase === "active" && !zoneClosingAnnounced && zoneClockStartedAt && now >= zoneClockStartedAt + ZONE_GRACE_MS) {
      zoneClosingAnnounced = true;
      ctx.events.emit("battle-royale:zone-closing", {
        startedAt: now,
        radius: zoneRadiusAt(now),
      });
    }
    applyZone(now);
    if (phase === "active") {
      dissolveLastSquad();
      finish(now);
    }
  }

  function redeploy(entityId, now = Date.now()) {
    if (phase !== "active") return false;
    placements.delete(entityId);
    const alive = aliveEntities().length;
    previousAlive = alive;
    ctx.events.emit("battle-royale:redeployed", {
      entityId,
      alive,
      total,
      now: Number(now) || Date.now(),
    });
    return true;
  }

  ctx.events.on("parachute:landed", ({ entityId, now }) => {
    const entity = entities.get(entityId);
    if (!entity || entity.bot || entity.botParachutist || entity.kind !== "human") return;
    landedHumans.add(entityId);
    completeDeployment(Number(now) || Date.now());
  });

  ctx.events.on("entity:died", ({ entityId, killerId, now }) => {
    recordElimination(entityId, killerId, Number(now) || Date.now());
  });

  ctx.services.provide("battle-royale", {
    arm,
    tick,
    status,
    zoneRadiusAt,
    placementOf(entityId) { return placements.get(entityId) ?? null; },
    redeploy,
    forfeit,
    setAutoRespawnCheck(fn) { autoRespawnCheck = typeof fn === "function" ? fn : null; },
    canAct() { return phase === "active"; },
    isActive() { return phase === "active"; },
    zoneSteeringTarget(entityId, now = Date.now()) {
      const transform = ctx.components.get(entityId, "Transform");
      if (!transform || phase !== "active") return null;
      const radius = zoneRadiusAt(now);
      // Steering is an imminent-boundary warning, not a generic pull toward
      // the centre. With a 1450 m opening zone the whole 2 km map is safe,
      // so bots at the outer corners must be free to use that space.
      return zoneSteeringPoint(transform.x, transform.z, radius);
    },
  });
}
