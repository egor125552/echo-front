import { panelShape, nearestPoint, hasMaterial, damagePanel, releaseUnits, remainingBoxes } from "./fracture.js";
import { localFailures, breachRoutes } from "./support.js";
import { legacyBuildingTopology } from "../battle-royale-building-navigation/server.js";
import {
  DESTRUCTION_KIND_SET,
  audibilityRadiusForStage,
  blastDamageAt,
  clamp,
  computeDebrisLaunchVelocity,
  computeDestructionDelayMs,
  distance3,
  evaluateBlastPartDamage,
  evaluateBuildingStage,
  findUnsupportedUpperParts,
  finite,
  floorBandForPart,
  materialMaxHp,
  normalizeMaterial,
} from "../../game/building-destruction-model.js";

// Authoritative Battle Royale building destruction plugin:
// - Full blast radius support (Mini-Nuke 185m + 270m glass shockwave, Smertonos 28..105m + wall piercing,
//   Mines, Electro-Lukashenko Meteor Slam, gunfire on glass/wood, high-speed vehicle crashes).
// - Real outward/upward Rapier rubble launches with angular spin.
// - Structural cascade collapse when lower load-bearing walls fail (upper floors/roofs fold down).
// - Map-wide spatial audio propagation (up to 600m) + building:collapse events for haptics & VoiceOver.

export const manifest = {
  id: "building-destruction",
  version: "3.0.0",
  requires: [
    "rapier-physics",
    "rapier-toggleable-colliders",
    "match-api",
    "battle-royale-building-factory",
    "battle-royale-special-ops",
    "battle-royale-building-navigation",
    "combat",
  ],
  capabilities: ["services.consume", "services.provide", "events.on", "events.emit", "components.read"],
};

const MAX_ACTIVE_RUBBLE = 64;
const MAX_ACTIVE_FIRES = 48;
const MAX_BREAKS_PER_TICK = 12;
const ENCLOSURE_TYPES = new Set(["building-wall", "building-window", "building-door"]);

const BUILDING_LABELS = Object.freeze({
  warehouse: "Склад",
  "two-storey-house": "Двухэтажный дом",
  "forest-hut": "Лесная хижина",
  "loot-house": "Дом с припасами",
  residence: "Резиденция",
  underground: "Бункер",
});

function hashString(input) {
  let h = 2166136261;
  for (const ch of String(input)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

export async function setup(ctx) {
  const physics = ctx.services.get("physics");
  const map = ctx.services.get("map");
  const api = ctx.services.get("match-api");
  const nav = ctx.services.get("building-navigation");
  const entities = ctx.services.get("entities");
  const combat = ctx.services.get("combat");
  const factory = ctx.services.get("building-factory");

  const parts = new Map();
  const partsByGroup = new Map();
  const groupNames = new Map();
  const groupStage = new Map();
  const debris = new Map();
  const fires = new Map();
  const changed = new Map();
  const fragments = new Map();
  const dirtyBuildings = new Map();
  const strainTimes = new Map();
  const openings = new Map();
  const enclosureCounts = new Map();
  const savedTopology = new Map((map.navigationBuildings ?? []).map((item) => [item.id, item]));
  const legacy = legacyBuildingTopology(map);
  if (legacy && !savedTopology.has(legacy.id)) savedTopology.set(legacy.id, legacy);
  const warehouseRamp = map.walls?.find(w => w.kind === "building-stair" && !w.buildingId);
  const originalWallList = [...(map.walls ?? [])];

  let serial = 0;
  let revision = 0;
  let contactCursor = physics.contactForceCursor?.() ?? 0;
  let lastHeatAt = 0;
  let clock = 0;
  let ended = false;
  let hasBrokenSupport = false;

  function resolveBuildingName(group) {
    if (groupNames.has(group)) return groupNames.get(group);
    const known = BUILDING_LABELS[group];
    if (known) return known;
    const topology = savedTopology.get(group);
    if (topology?.name) return topology.name;
    return "Здание";
  }

  function register(collider, spec, row = null, door = null) {
    if (!collider || fragments.has(collider.handle) || !DESTRUCTION_KIND_SET.has(spec?.kind) || parts.has(collider.handle)) return;
    const baseY = finite(spec.y);
    const group = String(spec.buildingId ?? door?.buildingId ?? (baseY < -2 ? "underground" : map.building?.id ?? "building"));
    if (spec.buildingName && !groupNames.has(group)) {
      groupNames.set(group, String(spec.buildingName));
    }
    const type = String(spec.kind);
    const m = normalizeMaterial(spec.material ?? spec.surface ?? (type === "building-door" ? "wood" : "concrete"));
    const shape = panelShape(spec, m);
    const pos = shape.center;
    const height = 2 * shape.extent.y;
    const id = `part-${++serial}`;
    const underground = baseY < -2;
    // Protect underground outer containment & ground-level slabs so players never fall into the void.
    const protectedSupport = (underground && !/перегород|partition/i.test(spec.accessibleName ?? ""))
      || (type === "building-floor" && baseY <= 0.15);
    const maxHp = materialMaxHp(m, type);
    const style = underground
      ? "underground"
      : group === "warehouse"
        ? "industrial"
        : group === "two-storey-house"
          ? "multi-level"
          : group === "forest-hut"
            ? "timber"
            : "interior";
    const floorBand = floorBandForPart({ baseY: spec.storeyY ?? baseY, pos, type });
    const part = {
      id,
      group,
      type,
      m,
      baseY,
      height,
      floorBand,
      shape,
      spec: physics.colliderInfo(collider)?.worldObject ?? spec,
      lintel: Boolean(spec.lintel),
      sill: Boolean(spec.sill),
      fracturable: !protectedSupport && ["building-wall", "building-floor", "building-parapet"].includes(type),
      grid: null, loss: 0, fragments: [],
      area: 4 * shape.extent[shape.u] * shape.extent[shape.v],
      pos,
      collider,
      row,
      door,
      protectedSupport,
      maxHp,
      style,
      hp: maxHp,
      state: "intact",
      due: 0,
      cascaded: false,
      blastContext: null,
      seed: hashString(`${id}:${group}:${m}`),
      doorWasOpen: Boolean(door?.open),
      stairId: spec.stairId ?? row?.stairId ?? null,
    };
    parts.set(collider.handle, part);
    let groupList = partsByGroup.get(group);
    if (!groupList) {
      groupList = [];
      partsByGroup.set(group, groupList);
    }
    groupList.push(part);
    if (ENCLOSURE_TYPES.has(part.type)) {
      const count = enclosureCounts.get(group) ?? { total: 0, broken: 0 };
      count.total += part.area;
      enclosureCounts.set(group, count);
    }
  }

  for (const w of originalWallList) register(w.collider, w, w);
  for (const d of map.doors ?? []) {
    register(d.collider, { ...physics.colliderInfo(d.collider)?.worldObject, ...d, kind: "building-door" }, null, d);
  }
  physics.world.forEachCollider?.((c) => {
    const info = physics.colliderInfo(c)?.worldObject;
    if (info && DESTRUCTION_KIND_SET.has(info.kind)) register(c, info);
  });

  function emitMaterialEvent(part, stage, intensity, at = part.pos, extra = {}) {
    if (stage === "strain") {
      // A wave can hit hundreds of adjacent units together. Preserve
      // independent glass and debris events, coalesce only warning creaks.
      const key = [part.group, part.floorBand, part.m, part.type, Math.round(at.x / 9), Math.round(at.z / 9)].join(":");
      const time = clock || Date.now();
      if (time - (strainTimes.get(key) ?? -Infinity) < 190) return;
      strainTimes.set(key, time);
    }
    const major = Boolean(extra.major ?? part.blastContext?.major);
    const radius = finite(extra.radius, audibilityRadiusForStage(stage, part.m, major));
    ctx.events.emit("building:material", {
      id: part.id,
      buildingId: part.group,
      buildingName: resolveBuildingName(part.group),
      material: part.m,
      style: part.style,
      element: part.type,
      stage,
      ...(extra.units ? { units: extra.units } : {}),
      major,
      cascaded: Boolean(part.cascaded || extra.cascaded),
      variant: (part.seed + revision) % 3,
      intensity: clamp(intensity, 0.15, 1),
      x: Number(finite(at.x).toFixed(2)),
      y: Number(finite(at.y).toFixed(2)),
      z: Number(finite(at.z).toFixed(2)),
      radius,
      now: clock || Date.now(),
    });
  }

  function mark(part, state) {
    if (ENCLOSURE_TYPES.has(part.type)) {
      const count = enclosureCounts.get(part.group);
      const loss = state === "broken" ? 1 : part.loss;
      if (count) count.broken += part.area * (loss - (part.reportedLoss ?? 0));
      part.reportedLoss = loss;
    }
    if (state === "broken" && (part.type === "building-floor" || part.type === "building-stair")) {
      hasBrokenSupport = true;
    }
    part.state = state;
    revision += 1;
    changed.set(part.id, {
      id: part.id,
      buildingId: part.group,
      material: part.m,
      element: part.type,
      state,
      ...(part.grid && state !== "broken" ? { missing: part.grid.lostUnits, units: part.shape.count,
        spans: part.fragments.map(r=>[r.x,r.y+r.height/2,r.z,r.hx,r.height/2,r.hz]) } : {}),
      x: Number(part.pos.x.toFixed(2)),
      y: Number(part.pos.y.toFixed(2)),
      z: Number(part.pos.z.toFixed(2)),
    });
  }

  function snapFireY(pos) {
    const startY = finite(pos.y) + 0.35;
    const support = physics.raycastSupportWorld?.({ x: finite(pos.x), y: startY, z: finite(pos.z) }, { x: 0, y: -1, z: 0 }, 30);
    if (support) return Number((startY - support.distance).toFixed(2));
    return Number(Math.max(0, finite(pos.y) - 0.5).toFixed(2));
  }

  function igniteAt(pos, group, now, major, ownerId = null) {
    if (ended || group === "underground") return;
    const fireY = snapFireY(pos);
    const key = `${group}:${Math.round(finite(pos.x) / 4)}:${Math.round(fireY / 3)}:${Math.round(finite(pos.z) / 4)}`;
    const targetIntensity = clamp(
      major ? 0.96 : 0.78,
      0.35,
      1,
    );
    const burnMs = major ? 135000 : 95000;
    const existing = fires.get(key);
    if (existing) {
      existing.until = Math.max(existing.until, now + burnMs);
      existing.intensity = Math.max(existing.intensity, targetIntensity);
      return;
    }
    if (fires.size >= MAX_ACTIVE_FIRES) {
      // Replace the oldest fire so fresh blast zones still burn.
      const oldestKey = fires.keys().next().value;
      if (oldestKey) fires.delete(oldestKey);
    }
    fires.set(key, {
      id: key, ownerId,
      x: Number(finite(pos.x).toFixed(2)),
      y: fireY,
      z: Number(finite(pos.z).toFixed(2)),
      buildingId: group,
      intensity: targetIntensity,
      until: now + burnMs,
    });
  }

  function ignite(part, now, major) {
    if (part.type === "building-window" || part.m === "glass") return;
    igniteAt(part.pos, part.group, now, major, part.blastContext?.ownerId);
  }

  function queuePartBreak(part, now, delayMs, blastContext = null, { cascaded = false } = {}) {
    if (part.protectedSupport || part.state === "broken" || part.state === "queued") return false;
    part.cascaded = Boolean(cascaded);
    part.blastContext = blastContext;
    mark(part, "queued");
    part.due = now + Math.max(0, Math.round(delayMs));
    return true;
  }

  function checkStructuralCascade(group, now, major = false, blastContext = null) {
    const groupParts = partsByGroup.get(group);
    if (!groupParts?.length) return 0;
    const unsupported = [...new Set([...findUnsupportedUpperParts(groupParts, { major }), ...localFailures(groupParts)])];
    if (!unsupported.length) return 0;
    let queuedCount = 0;
    for (const upper of unsupported) {
      const delay = computeDestructionDelayMs({
        material: upper.m,
        major,
        cascaded: true,
        floorBand: upper.floorBand,
        seed: upper.seed,
      });
      const wait = upper.lintel || upper.m === "glass" ? 95 + upper.seed % 220 : delay;
      if (queuePartBreak(upper, now, wait, blastContext, { cascaded: true })) {
        queuedCount += 1;
        if (upper.m !== "glass") {
          emitMaterialEvent(upper, "strain", major ? 0.92 : 0.72, upper.pos, { major, cascaded: true });
        }
      }
    }
    return queuedCount;
  }

  function updateBuildingMilestone(group, now, major = false, focus = null) {
    const groupParts = partsByGroup.get(group);
    if (!groupParts?.length) return;
    const summary = evaluateBuildingStage(groupParts);
    const prev = groupStage.get(group) ?? "intact";
    if (summary.stage === prev) return;
    const rank = { intact: 0, damaged: 1, breached: 2, collapsed: 3 };
    if ((rank[summary.stage] ?? 0) <= (rank[prev] ?? 0)) return;
    groupStage.set(group, summary.stage);
    if (summary.stage === "breached" || summary.stage === "collapsed") {
      const style = groupParts[0]?.style ?? "interior";
      const isCollapsed = summary.stage === "collapsed";
      const opening = !isCollapsed && openings.get(group)?.[0];
      const position = opening ? {
        x: (opening.fromPoint.x + opening.toPoint.x) / 2, y: 1,
        z: (opening.fromPoint.z + opening.toPoint.z) / 2,
      } : !isCollapsed && focus ? focus : summary.center;
      // Send once per collapse. Keep basement elevations and the real footprint.
      const bounds = {};
      if (isCollapsed) {
        for (const axis of ["x", "y", "z"]) {
          const low = Math.min(...groupParts.map(({ shape }) => shape.center[axis] - shape.extent[axis]));
          const high = Math.max(...groupParts.map(({ shape }) => shape.center[axis] + shape.extent[axis]));
          if (Number.isFinite(low) && Number.isFinite(high)) bounds[axis] = [low, high];
        }
      }
      ctx.events.emit("building:collapse", {
        ...(isCollapsed ? { bounds, origin: focus ? { x: focus.x, z: focus.z } : null } : {}),
        passage: Boolean(opening),
        burning: [...fires.values()].some(f => f.buildingId === group),
        hasStairs: groupParts.some(p => p.type === "building-stair"),
        hasGlass: groupParts.some(p => p.m === "glass" && p.state !== "broken"),
        buildingId: group,
        buildingName: resolveBuildingName(group),
        style,
        stage: summary.stage,
        major: Boolean(major || isCollapsed),
        brokenCount: summary.broken,
        totalCount: summary.total,
        brokenRatio: summary.ratio,
        ...position,
        radius: audibilityRadiusForStage("collapse", "stone", isCollapsed),
        now,
      });
    }
  }

  function partAtImpact(payload, origin) {
    if (payload.colliderHandle != null) {
      const handle = Number(payload.colliderHandle);
      const part = fragments.get(handle) ?? parts.get(handle);
      return part && !part.door?.open && hasMaterial(part, origin) ? part : null;
    }
    // Older event providers may only give a point. Require actual contact.
    let best = null, distance = .035;
    for (const part of parts.values()) {
      if (part.door?.open || !hasMaterial(part, origin)) continue;
      const d = distance3(nearestPoint(part.shape, origin), origin);
      if (d < distance) { best = part; distance = d; }
    }
    return best;
  }

  function affect(part, context, now, delay, damage, at, radius = 120) {
    if (part.protectedSupport || part.state === "broken" || part.state === "queued") return;
    let peak;
    if (part.fracturable) {
      peak = damagePanel(part, context.origin, now, delay, context, damage);
    } else {
      peak = typeof damage === "number" ? damage : damage(at);
      part.hp -= peak;
      if (part.hp <= 0) queuePartBreak(part, now, delay, context);
    }
    if (!peak) return;
    const direct = context.kind === "projectile";
    if (part.state === "intact" || direct) {
      if (part.state === "intact") mark(part, "damaged");
      if (part.m !== "glass" && (direct || peak >= .22)) {
        emitMaterialEvent(part, direct && part.fracturable ? "chip" : "strain",
          clamp(peak, .2, 1), at, { major: context.major, radius });
      }
    }
  }

  function sameSpace(part, origin) {
    return !part.protectedSupport && part.state !== "broken" && part.state !== "queued"
      && (part.baseY < -2) === (origin.y < -2);
  }

  function applyBlastDamage(payload, { major = false, kind = "cannon" } = {}) {
    if (![payload?.x, payload?.y, payload?.z].every((v) => Number.isFinite(Number(v)))) return;
    const now = finite(payload.now, clock || Date.now());
    const defaultRadius = major ? 185 : kind === "mine" ? 14 : kind === "electro-slam" ? 22 : 48;
    const blastRadius = finite(payload.blastRadius, defaultRadius);
    const chargeRatio = clamp(finite(payload.chargeRatio, 0), 0, 1);
    const origin = { x: finite(payload.x), y: finite(payload.y), z: finite(payload.z) };
    const blastPower = major
      ? 2.8
      : kind === "electro-slam"
        ? 1.45
        : kind === "mine"
          ? 1.15
          : (1.25 + chargeRatio * 0.9 + clamp((blastRadius - 30) / 80, 0, 0.7));
    const blastContext = {
      origin,
      blastRadius,
      blastPower,
      major,
      kind,
      impulseDir: null,
    };

    const options = { blastRadius, major, chargeRatio, kind };
    for (const part of parts.values()) {
      if (!sameSpace(part, origin)) continue;
      const at = nearestPoint(part.shape, origin);
      const near = evaluateBlastPartDamage({ m: part.m, type: part.type, pos: at, hp: part.hp }, origin, options);
      if (!near.hit) continue;
      const delay = computeDestructionDelayMs({
        distance: near.distance, blastRadius, material: part.m, major,
        floorBand: part.floorBand, seed: part.seed,
      });
      if (near.ignite && !ended) igniteAt(at, part.group, now, major, payload.ownerId ?? payload.entityId);
      // A wave covering even the far corner can release the panel together.
      // At the edge of a wave, sample each brick instead of its parent's centre.
      const { center, extent } = part.shape;
      const far = {
        x: center.x + (origin.x > center.x ? -extent.x : extent.x),
        y: center.y + (origin.y > center.y ? -extent.y : extent.y),
        z: center.z + (origin.z > center.z ? -extent.z : extent.z),
      };
      const sample = { m: part.m, type: part.type, pos: far };
      const strength = (p) => {
        sample.pos = p;
        return blastDamageAt(sample, origin, options);
      };
      if (part.fracturable && strength(far) >= part.maxHp) {
        queuePartBreak(part, now, delay, blastContext);
        emitMaterialEvent(part, "strain", clamp(near.damage, .25, 1), at, { major });
      } else {
        affect(part, blastContext, now, delay, strength, at, audibilityRadiusForStage("strain", part.m, major));
      }
    }
  }

  function applyWallPierce(payload = {}) {
    if (ended || ![payload?.x, payload?.y, payload?.z].every((v) => Number.isFinite(Number(v)))) return;
    const now = finite(payload.now, clock || Date.now());
    const origin = { x: finite(payload.x), y: finite(payload.y), z: finite(payload.z) };
    const impulseDir = {
      x: finite(payload.vx),
      y: finite(payload.vy),
      z: finite(payload.vz),
    };
    const blastRadius = finite(payload.blastRadius, 7.5);
    const blastContext = {
      origin,
      blastRadius,
      blastPower: 2.1 + clamp(finite(payload.chargeRatio, 0), 0, 1) * 0.6,
      major: false,
      kind: "cannon-pierce", ownerId:payload.ownerId,
      impulseDir,
    };

    const direct = partAtImpact(payload, origin);
    for (const part of parts.values()) {
      if (!sameSpace(part, origin)) continue;
      const at = nearestPoint(part.shape, origin);
      const d = distance3(at, origin);
      const localRadius = part.m === "glass" ? blastRadius * 1.45 : blastRadius * .72;
      if (d > localRadius) continue;
      const delay = computeDestructionDelayMs({
        distance: d, blastRadius: localRadius, material: part.m,
        directPierce: part === direct || d <= 3.2, seed: part.seed,
      });
      affect(part, blastContext, now, delay, p => {
        const dist = distance3(p, origin);
        if (dist > localRadius) return 0;
        const power = part.m === "glass" ? 1.8 : part === direct ? 1.85 : 1.35;
        return power * (1 - dist / (localRadius * 1.12));
      }, at);
    }
  }

  function applyProjectileImpact(payload = {}) {
    if (ended || payload.targetId || payload.vehicleId) return;
    if (![payload?.x, payload?.y, payload?.z].every((v) => Number.isFinite(Number(v)))) return;
    const now = finite(payload.now, clock || Date.now());
    const origin = { x: finite(payload.x), y: finite(payload.y), z: finite(payload.z) };
    const weaponId = String(payload.weaponId ?? "rifle");
    const isHeavy = weaponId === "sniper" || weaponId === "marksman" || weaponId === "electro-rifle";
    const chipPower = weaponId === "sniper" ? 0.55 : isHeavy ? 0.34 : 0.18;

    const part = partAtImpact(payload, origin);
    if (!part || part.protectedSupport || part.type === "building-stair") return;
    const context = {
      origin, blastRadius: 6, blastPower: isHeavy ? .95 : .65,
      major: false, kind: "projectile", impulseDir: null,
    };
    affect(part, context, now, 12, part.m === "glass" ? .45 : chipPower, origin, 48);
  }

  function applyVehicleImpact(payload = {}) {
    if (ended || ![payload?.x, payload?.y, payload?.z].every((v) => Number.isFinite(Number(v)))) return;
    const severity = Math.max(
      finite(payload.crashSeverity),
      finite(payload.deltaSpeed) * 1.1,
      finite(payload.speedBefore) * 0.85,
    );
    if (severity < 9.5 || payload.otherEntityId || payload.otherBodyId
      || (payload.otherKind && !ENCLOSURE_TYPES.has(payload.otherKind) && payload.otherKind !== "building-parapet")) return;
    const now = finite(payload.now, clock || Date.now());
    const center = { x: finite(payload.x), y: finite(payload.y) + .55, z: finite(payload.z) };
    const contact = payload.contactSequence == null ? null
      : physics.contactForces(256).find(c => c.sequence === payload.contactSequence);
    const object = contact && [contact.collider1, contact.collider2].find(c => c?.worldObject?.bodyId !== payload.vehicleId);
    let primary = object && (fragments.get(object.handle) ?? parts.get(object.handle));
    if (object && !primary) return;
    if (!primary) {
      // Without a physics record, require a point on the building. A sudden
      // speed change near it is not evidence that the car touched the wall.
      primary = partAtImpact(payload, center);
      if (!primary) return;
    }
    const origin = nearestPoint(primary.shape, center);
    const radius = clamp(2.1 + (severity - 9.5) * .1, 2.1, 4.2);
    const hitPower = clamp(0.65 + (severity - 9.5) * 0.08, 0.65, 2.2);
    const blastContext = {
      origin,
      blastRadius: radius,
      blastPower: hitPower,
      major: false,
      kind: "vehicle-crash",
      impulseDir: payload.contactDirection
        ? { x: -finite(payload.contactDirection.x), y: 0.25, z: -finite(payload.contactDirection.z) }
        : null,
    };

    for (const part of parts.values()) {
      if (!sameSpace(part, origin) || part.group !== primary.group || part.floorBand !== primary.floorBand
        || part.door?.open || part.type === "building-floor"
        || (part.type === "building-stair" && part !== primary)) continue;
      const at = nearestPoint(part.shape, origin);
      if (distance3(at, origin) > Math.min(3, radius)) continue;
      const mult = part.m === "glass" ? 1.8 : part.m === "wood" || part.type === "building-door" ? 1.35 : .9;
      affect(part, blastContext, now, 20 + part.seed % 90, p => {
        const d = distance3(p, origin);
        const damage = hitPower * mult * (1 - d / (radius * 1.15));
        return d <= radius && damage >= .2 ? damage : 0;
      }, at);
    }
  }

  ctx.events.on("cannon:impact", (payload) => applyBlastDamage(payload, { major: false, kind: "cannon" }));
  ctx.events.on("cannon:wall-pierce", (payload) => applyWallPierce(payload));
  ctx.events.on("mine:detonated", (payload) => applyBlastDamage(payload, { major: false, kind: "mine" }));
  ctx.events.on("nuke:detonated", (payload) => applyBlastDamage(payload, { major: true, kind: "nuke" }));
  ctx.events.on("special:electro-jump", (payload) => {
    if (payload?.phase === "slam") {
      applyBlastDamage(payload, { major: false, kind: "electro-slam" });
    }
  });
  ctx.events.on("projectile:impact", (payload) => applyProjectileImpact(payload));
  ctx.events.on("vehicle:impact", (payload) => applyVehicleImpact(payload));

  function updateLandings(parts) {
    const slabs = parts.filter(p => p.type === "building-floor");
    for (const stair of parts) {
      if (stair.type !== "building-stair" || stair.state === "broken" || !stair.row) continue;
      const { x, z, run, rise, risesToward } = stair.row;
      const axis = ["north", "south"].includes(risesToward) ? "z" : "x";
      const direction = ["north", "west"].includes(risesToward) ? -1 : 1;
      for (const end of [-1, 1]) {
        const point = { x, z, y: stair.baseY + (end === 1 ? rise : 0) };
        if (point.y <= .1) continue;
        point[axis] += direction * end * (run / 2 + .45);
        const original = slabs.filter(p => distance3(point, nearestPoint(p.shape, point)) < .03);
        if (original.length && !original.some(p => hasMaterial(p, point))) {
          stair.row.landingLost = true;
        }
      }
    }
  }

  function rebuildNav(group) {
    const topology = savedTopology.get(group);
    if (!topology) return;
    const groupParts = partsByGroup.get(group) ?? [];
    updateLandings(groupParts);
    const stairs = groupParts.filter(p => p.type === "building-stair" && (p.state === "broken" || p.row?.landingLost));
    const destroyedStairs = new Set(stairs.filter((p) => p.stairId).map((p) => String(p.stairId)));
    const transitions = topology.transitions.filter((t) => !(
      t.kind === "stair"
      && (stairs.some((p) => !p.stairId) || destroyedStairs.has(String(t.id).replace(/:(bottom|top)$/, "")))
    ));
    const regions = topology.regions.filter(r => !(r.id === "stair" && stairs.length)
      && !destroyedStairs.has(String(r.id).replace(/^stair:/, "")));
    const doors = new Set(groupParts.filter(p => p.door?.destroyed).map(p => p.door.id));
    const routes = transitions.map(t => doors.has(t.doorId) ? { ...t, kind: "passage", doorId: null } : t);
    const gaps = breachRoutes(topology, groupParts);
    openings.set(group, gaps);
    nav.registerBuilding({ ...topology, regions, transitions: [...routes, ...gaps] });
  }

  function evictOldestRubbleIfNeeded() {
    while (debris.size >= MAX_ACTIVE_RUBBLE) {
      const oldestId = debris.keys().next().value;
      if (!oldestId) break;
      physics.removeDynamicBody(oldestId);
      debris.delete(oldestId);
    }
  }

  function spawnRubbleForPart(part, now, small = false) {
    const major = Boolean(part.blastContext?.major);
    const chunkCount = small || part.m === "glass"
      ? 1
      : (major || part.cascaded || part.type === "building-floor") ? 2 : 1;

    for (let idx = 0; idx < chunkCount; idx += 1) {
      evictOldestRubbleIfNeeded();
      const bodyId = `building-rubble:${part.id}:${revision}:${idx}`;
      const seed = part.seed + idx * 7919;
      const sizeScale = small ? .085 : part.m === "glass"
        ? 0.08
        : part.type === "building-floor"
          ? 0.28 + (seed % 7) * 0.025
          : 0.20 + (seed % 9) * 0.024;
      const offsetX = idx === 0 ? 0 : (((seed % 11) - 5) * 0.14);
      const offsetY = idx === 0 ? 0.15 : 0.45;
      const offsetZ = idx === 0 ? 0 : ((((seed >>> 3) % 11) - 5) * 0.14);
      const spawnPos = {
        x: part.pos.x + offsetX,
        y: Math.max(part.baseY < -2 ? part.baseY + .15 : .15, part.pos.y + offsetY),
        z: part.pos.z + offsetZ,
      };
      // Fragments must clear the face instead of getting pinned inside a
      // brick-sized opening or on the edge of a newly cut floor slab.
      if ((small || part.m === "glass") && !part.shape.horizontal) {
        const axis = part.shape.u === "x" ? "z" : "x";
        const side = Math.sign((part.blastContext?.origin?.[axis] ?? part.pos[axis]) - part.pos[axis]) || 1;
        spawnPos[axis] += side * (part.shape.extent[axis] + sizeScale + .04);
        spawnPos.y = part.pos.y;
      }
      const mass = small ? .65 : part.m === "glass" ? 2.5 : part.m === "wood" ? 5.5 : 11;
      const body = physics.createDynamicCuboid(bodyId, {
        ...spawnPos,
        hx: sizeScale,
        hy: sizeScale * 0.62,
        hz: sizeScale * 0.88,
        mass,
        friction: 0.72,
        restitution: part.m === "metal" ? 0.22 : 0.12,
        linearDamping: 0.14,
        angularDamping: 0.26,
        metadata: {
          kind: "building-rubble",
          material: part.m,
          contactForceThreshold: 18,
        },
      });
      if (!body) continue;

      const launch = computeDebrisLaunchVelocity({
        partPos: spawnPos,
        blastOrigin: part.blastContext?.origin ?? null,
        blastPower: part.blastContext?.blastPower ?? 1,
        blastRadius: part.blastContext?.blastRadius ?? 45,
        material: part.m,
        impulseDir: part.blastContext?.impulseDir ?? null,
        cascaded: part.cascaded,
        seed,
      });
      if (small || part.blastContext?.kind === "projectile") {
        for (const axis of ["x", "y", "z"]) launch.linvel[axis] *= .22;
      }
      physics.setDynamicBodyLinearVelocity?.(bodyId, launch.linvel, true);
      physics.setDynamicBodyAngularVelocity?.(bodyId, launch.angvel, true);

      debris.set(bodyId, {
        id: bodyId,
        part: { id: part.id, pos: part.pos, group: part.group, m: part.m, style: part.style,
          type: part.type, seed: part.seed, cascaded: part.cascaded, blastContext: part.blastContext },
        until: now + 16000,
        lastImpactAt: now,
      });
    }
  }

  function clearFragments(part) {
    for (const row of part.fragments) {
      fragments.delete(row.collider.handle);
      physics.removeWall(row.collider);
      const index = map.walls.indexOf(row);
      if (index >= 0) map.walls.splice(index, 1);
    }
    part.fragments.length = 0;
  }

  function noteChange(part, focus, context) {
    const previous = dirtyBuildings.get(part.group);
    dirtyBuildings.set(part.group, {
      focus: previous?.structural && part.type === "building-window" ? previous.focus : focus,
      context: previous?.context?.major ? previous.context : context,
      structural: previous?.structural || part.type !== "building-window",
    });
  }

  function releasePanel(part, now) {
    const change = releaseUnits(part, now);
    if (!change) return;
    const { units, pos, context } = change;
    if (part.loss === 1) {
      part.blastContext = context;
      part.state = "queued";
      breakPart(part, now);
      return;
    }
    clearFragments(part);
    physics.setWallEnabled(part.collider, false);
    if (part.row) part.row.destroyed = true;
    if (part.type === "building-floor") hasBrokenSupport = true;
    for (const box of remainingBoxes(part)) {
      const spec = { ...part.spec, ...box, parentPart: part.id };
      delete spec.thickness;
      const collider = physics.createWall(spec);
      const row = { ...spec, collider };
      part.fragments.push(row);
      fragments.set(collider.handle, part);
      if (part.row) map.walls.push(row);
    }
    mark(part, part.state === "queued" ? "queued" : "damaged");
    const small = units <= 4 && !part.shape.horizontal;
    const source = { ...part, pos, seed: part.seed + revision, blastContext: context };
    emitMaterialEvent(source, small ? "fragment" : "break", small ? .52 : .88, pos,
      { units, radius: small ? 65 : audibilityRadiusForStage("break", part.m, context?.major) });
    spawnRubbleForPart(source, now, small);
    noteChange(part, pos, context);
  }

  function breakPart(part, now) {
    if (part.state !== "queued" || part.protectedSupport) return;
    if (!physics.setWallEnabled(part.collider, false)) return;
    clearFragments(part);
    part.grid = null;
    part.loss = 1;
    mark(part, "broken");
    if (part.row) part.row.destroyed = true;
    if (part.door) {
      part.door.destroyed = true;
      part.door.open = true;
    }

    const stage = part.cascaded ? "collapse" : "break";
    const intensity = part.cascaded ? 0.98 : (part.blastContext?.major ? 1.0 : 0.92);
    emitMaterialEvent(part, stage, intensity, part.pos, {
      major: Boolean(part.blastContext?.major),
      cascaded: part.cascaded,
    });

    if (!ended && part.blastContext?.kind === "cannon-pierce" && !part.cascaded) ignite(part, now, false);
    spawnRubbleForPart(part, now);
    noteChange(part, part.pos, part.blastContext);
  }

  function reset() {
    physics.beginBatch?.();
    try {
      for (const part of parts.values()) {
        clearFragments(part);
        if (part.state === "broken" || part.loss > 0) {
          physics.setWallEnabled(part.collider, part.door ? !part.doorWasOpen : true);
        }
        if (part.row) {
          delete part.row.destroyed;
          delete part.row.landingLost;
        }
        if (part.door && part.door.destroyed) {
          part.door.lastToggleAt = -Infinity;
          delete part.door.destroyed;
          part.door.open = part.doorWasOpen;
        }
        part.grid = null;
        part.loss = 0;
        part.reportedLoss = 0;
        part.hp = part.maxHp;
        part.state = "intact";
        part.due = 0;
        part.cascaded = false;
        part.blastContext = null;
      }
      for (const id of debris.keys()) physics.removeDynamicBody(id);
    } finally {
      physics.endBatch?.();
    }
    for (const t of savedTopology.values()) nav.registerBuilding(t);
    dirtyBuildings.clear();
    strainTimes.clear();
    openings.clear();
    debris.clear();
    fires.clear();
    changed.clear();
    groupStage.clear();
    for (const c of enclosureCounts.values()) c.broken = 0;
    revision += 1;
    lastHeatAt = 0;
    hasBrokenSupport = false;
    ended = false;
  }

  ctx.events.on("battle-royale:started", reset);
  ctx.events.on("battle-royale:ended", () => {
    fires.clear();
    ended = true;
  });

  const originalStep = api.step.bind(api);
  api.step = (dt, now = Date.now()) => {
    clock = now;
    // Always finish draining already-queued structural collapses even if a blast ended the match
    // (e.g. player launched a 4m nuke inside a building) so collapse audio & physics play out cleanly.
    const due = [];
    for (const part of parts.values()) {
      const full = part.state === "queued" ? part.due : Infinity;
      const partial = part.grid?.next ?? Infinity;
      const time = Math.min(full, partial);
      if (time <= now) due.push({ part, time, full: full <= now });
    }
    if (due.length) {
      due.sort((a, b) => a.time - b.time);
      physics.beginBatch?.();
      try {
        for (const { part, full } of due.slice(0, MAX_BREAKS_PER_TICK)) {
          if (full) breakPart(part, now);
          else releasePanel(part, now);
        }
      } finally {
        physics.endBatch?.();
      }
      for (const [group, { focus, context, structural }] of dirtyBuildings) {
        if (structural) {
          checkStructuralCascade(group, now, Boolean(context?.major), context);
          rebuildNav(group);
        }
        updateBuildingMilestone(group, now, Boolean(context?.major), focus);
      }
      dirtyBuildings.clear();
    }

    const result = originalStep(dt, now);

    const contacts = physics.contactForces?.(128) ?? [];
    for (const contact of contacts) {
      if (contact.sequence <= contactCursor || contact.classification?.kind === "support-load") continue;
      for (const [hit, other] of [[contact.collider1, contact.collider2], [contact.collider2, contact.collider1]]) {
        const obj = hit?.worldObject;
        const entry = debris.get(obj?.bodyId);
        if (!entry || finite(contact.maxForceMagnitude) < 16) continue;
        const pane = parts.get(other?.handle);
        if (!ended && pane?.type === "building-window" && entry.part.m !== "glass"
          && contact.maxForceMagnitude >= 85 && pane.state !== "broken") {
          queuePartBreak(pane, now, 25, { kind: "rubble", origin: pane.pos, blastPower: .35 });
        }
        if (now - entry.lastImpactAt < 190) continue;
        const state = physics.dynamicBodyState(entry.id);
        if (state && !state.sleeping && Math.hypot(state.linvel.x, state.linvel.y, state.linvel.z) > .3) {
          emitMaterialEvent(
            entry.part,
            "debris",
            clamp(finite(contact.maxForceMagnitude) / 950, 0.2, 0.78),
            state,
          );
          entry.lastImpactAt = now;
        }
      }
    }
    contactCursor = physics.contactForceCursor?.() ?? contactCursor;

    for (const [id, entry] of debris) {
      const state = physics.dynamicBodyState(id);
      if (!state || now >= entry.until || state.y < -40) {
        physics.removeDynamicBody(id);
        debris.delete(id);
      }
    }
    for (const [id, fire] of fires) {
      if (now >= fire.until) fires.delete(id);
      else if (due.length) fire.y = Math.min(fire.y, snapFireY(fire));
    }
    if (now - lastHeatAt >= 1500 && fires.size) {
      lastHeatAt = now;
      for (const ent of entities.all()) {
        if (!ent.alive) continue;
        const transform = ctx.components.get(ent.id, "Transform");
        if (!transform) continue;
        if ([...fires.values()].some(fire => distance3(fire, transform) < 2.5
            && !combat.protectedTarget(fire.ownerId,ent.id,now))) {
          combat.damage(ent.id, 3, { weaponId: "environment-fire", now });
        }
      }
    }
    return result;
  };

  const originalCreate = factory.createBuilding.bind(factory);
  factory.createBuilding = (spec) => {
    const result = originalCreate(spec);
    if (result?.id && result?.name) groupNames.set(result.id, result.name);
    if (result?.navigation) {
      savedTopology.set(result.id, result.navigation);
      nav.registerBuilding(result.navigation);
    }
    for (const w of map.walls ?? []) register(w.collider, w, w);
    for (const d of map.doors ?? []) {
      register(d.collider, { ...physics.colliderInfo(d.collider)?.worldObject, ...d, kind: "building-door" }, null, d);
    }
    return result;
  };

  function buildingIdAt(position, fallbackProfile = null) {
    const entry = factory.buildingAt?.(position);
    if (entry?.id) return entry.id;
    const b = map?.building;
    if (
      b
      && finite(position?.x) >= finite(b.minX) - 0.5
      && finite(position?.x) <= finite(b.maxX) + 0.5
      && finite(position?.z) >= finite(b.minZ) - 0.5
      && finite(position?.z) <= finite(b.maxZ) + 0.5
      && finite(position?.y) >= -1.5
    ) {
      return String(b.id ?? "warehouse");
    }
    if (String(fallbackProfile?.zone ?? "").startsWith("warehouse")) return "warehouse";
    return null;
  }

  function buildingStatesList() {
    const list = [];
    for (const [group, groupParts] of partsByGroup.entries()) {
      const evalSummary = evaluateBuildingStage(groupParts);
      const topo = savedTopology.get(group);
      const bounds = topo?.bounds
        ?? (group === "warehouse" && map?.building ? map.building : null);
      list.push({
        id: group,
        name: resolveBuildingName(group),
        style: groupParts[0]?.style ?? "interior",
        stage: evalSummary.stage,
        broken: evalSummary.broken,
        total: evalSummary.total,
        ratio: evalSummary.ratio,
        x: evalSummary.center.x,
        y: evalSummary.center.y,
        z: evalSummary.center.z,
        ...(bounds ? {
          bounds: {
            minX: finite(bounds.minX),
            maxX: finite(bounds.maxX),
            minZ: finite(bounds.minZ),
            maxZ: finite(bounds.maxZ),
          },
        } : {}),
      });
    }
    return list;
  }

  const baseProfile = map.acousticProfileAt?.bind(map);
  if (baseProfile) {
    map.acousticProfileAt = (position) => {
      const profile = baseProfile(position);
      const id = buildingIdAt(position, profile);
      if (!id || !profile) return profile;
      const enclosure = enclosureCounts.get(id);
      if (!enclosure?.total) return profile;
      const fraction = clamp(enclosure.broken / enclosure.total, 0, 1);
      const zone = profile.zone === "warehouse-stairs" && warehouseRamp?.destroyed
        ? (finite(position?.y) > 1.6 ? "warehouse-upper" : "warehouse-ground") : profile.zone;
      const warehouseMix = { "warehouse-ground": .46, "warehouse-upper": .58, "warehouse-stairs": .52 };
      const mix = Number(profile.reverbMix) || warehouseMix[zone] || 0;
      return { ...profile, zone, reverbMix: mix * (1 - fraction * 0.92) };
    };
  }

  const zoneAt = map.acousticZoneAt?.bind(map);
  if (zoneAt) map.acousticZoneAt = position => warehouseRamp?.destroyed && zoneAt(position) === "warehouse-stairs"
    ? map.acousticProfileAt(position).zone : zoneAt(position);

  const baseLocationAt = map.locationAt?.bind(map);
  if (baseLocationAt) {
    map.locationAt = (position) => {
      let base = baseLocationAt(position);
      if (warehouseRamp?.destroyed && base === "Склад, лестница") base = "Склад, первый этаж";
      const id = buildingIdAt(position);
      if (!id) return base;
      const stage = groupStage.get(id);
      if (stage === "collapsed") {
        return `Руины: ${resolveBuildingName(id)}`;
      }
      if (stage === "breached" && base && !String(base).includes("разруш")) {
        return `${base} (разрушено частично)`;
      }
      return base;
    };
  }

  const baseSurfaceAt = map.surfaceAt?.bind(map);
  if (baseSurfaceAt) {
    map.surfaceAt = (position) => {
      const base = baseSurfaceAt(position);
      const id = buildingIdAt(position);
      if (!id) return base;
      const stage = groupStage.get(id);
      if (stage === "collapsed") return "stone";
      if (id === "warehouse" && warehouseRamp?.destroyed && base === "metal") return "concrete";
      return base;
    };
  }

  const baseHeight = map.heightAt?.bind(map);
  if (baseHeight) {
    map.heightAt = (position) => {
      const base = baseHeight(position);
      if (!hasBrokenSupport) return base;
      const y = Math.max(finite(position?.y ?? position?.currentY, base), finite(base)) + 0.12;
      const support = physics.raycastSupportWorld({ x: finite(position?.x), y, z: finite(position?.z) }, { x: 0, y: -1, z: 0 }, 50);
      return support ? y - support.distance : base;
    };
  }

  const originalSnapshot = api.snapshotFor.bind(api);
  api.snapshotFor = (id, now = Date.now()) => {
    const snapshot = originalSnapshot(id, now);
    const listener = ctx.components.get(snapshot.spectator?.active ? snapshot.spectator.targetId : id, "Transform");
    const localFires = [...fires.values()]
      .filter((fire) => listener && distance3(fire, listener) < 210)
      .sort((a, b) => distance3(a, listener) - distance3(b, listener))
      .slice(0, 8);
    const buildings = buildingStatesList().map(({ bounds: _bounds, ...rest }) => rest);
    snapshot.destruction = {
      revision,
      parts: [...changed.values()],
      openDoors: (map.doors ?? []).filter(d=>d.open).map(d=>d.id),
      buildings,
      fires: localFires.map((fire) => ({
        ...fire,
        occlusion: clamp(finite(map.acousticOcclusionBetween?.(listener, fire)), 0, 0.42),
      })),
    };
    return snapshot;
  };

  const originalEvents = api.eventsForPlayer.bind(api);
  api.eventsForPlayer = (id, packets = []) => {
    const base = originalEvents(id, packets);
    const seen = new Set(base);
    const listener = ctx.components.get(api.listenerIdFor?.(id) ?? id, "Transform");
    const extras = [];
    for (const packet of packets) {
      if (seen.has(packet)) continue;
      if (packet.event !== "building:material" && packet.event !== "building:collapse") continue;
      if (!listener || !packet.payload) continue;
      const maxDist = finite(packet.payload.radius, 520);
      if (distance3(listener, packet.payload) >= maxDist) continue;
      const rawOcc = clamp(finite(map.acousticOcclusionBetween?.(listener, packet.payload)), 0, 1);
      const occ = packet.event === "building:collapse"
        ? Math.min(0.18, rawOcc * 0.45)
        : (packet.payload.stage === "break" || packet.payload.stage === "collapse")
          ? Math.min(0.32, rawOcc * 0.6)
          : Math.min(0.55, rawOcc);
      extras.push({
        ...packet,
        payload: {
          ...packet.payload,
          occlusion: occ,
        },
      });
    }
    return [...base, ...extras];
  };

  ctx.services.provide("building-destruction", {
    // A kinetic breach releases only intersected sections. No ignition or ground removal.
    breach(origin, radius, now, { major = false, direction = null } = {}) {
      const context = { origin: { ...origin }, blastRadius: radius, blastPower: major ? 2.8 : 1.6,
        kind: "kinetic", major, impulseDir: direction };
      let count = 0;
      for (const part of parts.values()) {
        if (!sameSpace(part, origin) || (!major && !ENCLOSURE_TYPES.has(part.type))) continue;
        const at = nearestPoint(part.shape, origin);
        const d = distance3(at, origin);
        if (d > radius) continue;
        const delay = major ? Math.round(d * 6) : 0;
        if (part.fracturable && !major) {
          affect(part, context, now, delay,
            point => distance3(point, origin) <= radius + .35 ? part.maxHp * 2 : 0, at, 55);
          if (Number.isFinite(part.grid?.next)) count++;
        } else if (queuePartBreak(part, now, delay, context)) count++;
      }
      return count;
    },
    // Send original geometry once on join. Damage uses the same IDs and
    // surviving boxes as the movement and projectile collision systems.
    layout: () => Array.from(parts.values(), p => {
      const c=p.shape.center, h=p.shape.extent;
      return [p.id,p.group,p.type.slice(9),p.m,c.x,c.y,c.z,h.x,h.y,h.z,
        p.door?.id ?? p.spec.risesToward ?? null];
    }),
    buildingStates: buildingStatesList,
    stageOf: (group) => evaluateBuildingStage(partsByGroup.get(String(group)) ?? []).stage,
    summary: () => ({
      parts: parts.size,
      changed: changed.size,
      broken: [...parts.values()].filter((p) => p.state === "broken").length,
      queued: [...parts.values()].filter((p) => p.state === "queued" || Number.isFinite(p.grid?.next)).length,
      fragments: fragments.size,
      fires: fires.size,
      debris: debris.size,
      buildings: Object.fromEntries(
        [...partsByGroup.entries()].map(([group, list]) => [group, evaluateBuildingStage(list)]),
      ),
    }),
  });
}
