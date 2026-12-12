// Independent multi-layer spatial destruction audio mixer (174 recorded layers).
// Consumes authoritative server building:material, building:collapse, and snapshot.destruction state.
// Note: source recordings in /assets/audio/destruction/ are mastered around -8..-13 dBFS peak (0.24..0.41),
// so gains are peak-compensated to cut clearly through blast tails and preserve crisp 3D spatial detail.
export const manifest = {
  id: "building-destruction-audio",
  requires: ["spatial-audio-web", "cloudflare-session"],
};

const ROOT = "/assets/audio/destruction/";
const variants = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`);

export const DESTRUCTION_AUDIO_ASSETS = Object.freeze({
  materials: {
    glass: {
      hit: variants("glass-hit", 7),
      fall: variants("glass-rain", 7),
      detail: variants("glass-detail", 3),
    },
    wood: {
      hit: variants("wood-crack", 5),
      fall: variants("wood-fall", 5),
      detail: variants("wood-detail", 3),
    },
    stone: {
      hit: variants("stone-hit", 6),
      fall: variants("stone-fall", 6),
      detail: variants("stone-detail", 3),
    },
    metal: {
      hit: variants("metal-hit", 6),
      fall: variants("metal-rattle", 7),
      strain: variants("metal-bend", 6),
      detail: variants("metal-detail", 4),
    },
    tile: {
      hit: variants("tile-break", 4),
      fall: variants("tile-fall", 4),
    },
  },
  elements: {
    window: { frame: variants("window-frame", 5) },
    door: { impact: variants("door-impact", 5), hinge: variants("door-hinge", 5) },
    floor: { creak: variants("floor-creak", 5), break: variants("floor-break", 5) },
    beam: { strain: variants("beam-strain", 5), fall: variants("beam-fall", 5) },
    stair: { hit: variants("stair-hit", 5), rattle: variants("stair-rattle", 5) },
    roof: { break: variants("roof-break", 5), fall: variants("roof-fall", 5) },
    wall: {
      heavy: variants("wall-heavy", 5),
      rubble: variants("wall-rubble", 5),
      detail: variants("wall-detail", 5),
    },
    chain: variants("chain", 5),
    metalStructure: variants("metal-structure", 5),
  },
  dust: variants("dust", 6),
  fireLow: ["fire-low", "fire-low-2"],
  fireCrackle: ["fire-crackle", "fire-crackle-2"],
  firePops: ["fire-pop", "fire-pop-2", "fire-pop-3"],
  crateLoops: ["crate-mass", "crate-scrape", "crate-grit"],
  crateEvents: ["crate-start", "crate-stop"],
});

const assets = DESTRUCTION_AUDIO_ASSETS.materials;
const elementAssets = DESTRUCTION_AUDIO_ASSETS.elements;
const dust = DESTRUCTION_AUDIO_ASSETS.dust;
const fireLow = DESTRUCTION_AUDIO_ASSETS.fireLow;
const fireCrackle = DESTRUCTION_AUDIO_ASSETS.fireCrackle;
const firePops = DESTRUCTION_AUDIO_ASSETS.firePops;
const crateKeys = DESTRUCTION_AUDIO_ASSETS.crateLoops;
const loopKeySet = new Set([...fireLow, ...fireCrackle, ...crateKeys]);

const STAGE_SPATIAL_PROFILES = Object.freeze({
  collapse: { radius: 680, referenceDistance: 90, rolloffFactor: 0.034, airAbsorptionMinHz: 1150 },
  break: { radius: 520, referenceDistance: 60, rolloffFactor: 0.048, airAbsorptionMinHz: 1500 },
  glass: { radius: 360, referenceDistance: 46, rolloffFactor: 0.062, airAbsorptionMinHz: 2600 },
  strain: { radius: 340, referenceDistance: 34, rolloffFactor: 0.082, airAbsorptionMinHz: 1800 },
  chip: { radius: 48, referenceDistance: 3, rolloffFactor: .42, airAbsorptionMinHz: 2200 },
  fragment: { radius: 65, referenceDistance: 5, rolloffFactor: .35, airAbsorptionMinHz: 1900 },
  debris: { radius: 280, referenceDistance: 26, rolloffFactor: 0.10, airAbsorptionMinHz: 2200 },
  fire: { radius: 210, referenceDistance: 22, rolloffFactor: 0.085, airAbsorptionMinHz: 2800 },
});

const MAX_ACTIVE_VOICES = 88;
const COLD_CACHE_MAX_WAIT_MS = 1800;

export function assetUrlForKey(key) {
  return `${ROOT}${key}${loopKeySet.has(key) ? ".wav" : ".mp3"}`;
}

export function listAllDestructionAudioKeys() {
  const materialList = Object.values(assets).flatMap((group) => Object.values(group).flat());
  const elementList = [
    ...elementAssets.window.frame,
    ...elementAssets.door.impact,
    ...elementAssets.door.hinge,
    ...elementAssets.floor.creak,
    ...elementAssets.floor.break,
    ...elementAssets.beam.strain,
    ...elementAssets.beam.fall,
    ...elementAssets.stair.hit,
    ...elementAssets.stair.rattle,
    ...elementAssets.roof.break,
    ...elementAssets.roof.fall,
    ...elementAssets.wall.heavy,
    ...elementAssets.wall.rubble,
    ...elementAssets.wall.detail,
    ...elementAssets.chain,
    ...elementAssets.metalStructure,
  ];
  return [
    ...new Set([
      ...materialList,
      ...elementList,
      ...dust,
      ...fireLow,
      ...fireCrackle,
      ...firePops,
      ...crateKeys,
      ...DESTRUCTION_AUDIO_ASSETS.crateEvents,
    ]),
  ];
}

const hash = (s) => {
  let h = 2166136261;
  for (const c of String(s ?? "")) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
};

const limit = (x, a, b) => Math.max(a, Math.min(b, Number(x) || 0));

function choose(list, n) {
  if (!Array.isArray(list) || !list.length) return null;
  return list[Math.abs(Math.floor(n)) % list.length];
}

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function offsetPos(base, angleRad, radiusMeters = 0, dy = 0) {
  return {
    ...base,
    x: (Number(base?.x) || 0) + Math.cos(angleRad) * radiusMeters,
    y: Math.max(0.4, (Number(base?.y) || 1.5) + dy),
    z: (Number(base?.z) || 0) + Math.sin(angleRad) * radiusMeters,
  };
}

export async function setup(ctx) {
  const audio = ctx.services.get("audio");
  const network = ctx.services.get("network");
  const cache = new Map();
  const pending = new Map();
  const fires = new Map();
  const voices = new Set();
  const timers = new Set();
  const throttleBuckets = new Map();
  const all = listAllDestructionAudioKeys();

  let generation = 0;
  let warming = null;
  let nextRuinCreakAt = 0;
  let ruinCreakCounter = 0;

  function load(k) {
    if (cache.has(k)) return Promise.resolve(cache.get(k));
    if (pending.has(k)) return pending.get(k);
    const p = Promise.resolve()
      .then(() => audio.load(assetUrlForKey(k)))
      .then((b) => {
        if (!b) throw new Error(`Failed to decode destruction asset: ${k}`);
        cache.set(k, b);
        return b;
      })
      .finally(() => pending.delete(k));
    pending.set(k, p);
    return p;
  }

  // Warm a mobile-safe core set (all fire/crate loops, first 2 variants of primary collapse & rubble
  // families, and variant 1 of every specialized element family) with concurrency 6.
  function warm() {
    if (warming) return warming;
    const ordered = [
      ...new Set([
        ...crateKeys,
        ...DESTRUCTION_AUDIO_ASSETS.crateEvents,
        ...fireLow,
        ...fireCrackle,
        ...firePops,
        ...Object.values(assets).flatMap((a) => [
          ...a.hit.slice(0, 2),
          ...a.fall.slice(0, 2),
          ...(a.strain ? a.strain.slice(0, 2) : []),
          ...(a.detail ? a.detail.slice(0, 1) : []),
        ]),
        ...elementAssets.wall.heavy.slice(0, 2),
        ...elementAssets.wall.rubble.slice(0, 2),
        ...elementAssets.wall.detail.slice(0, 2),
        ...elementAssets.floor.break.slice(0, 2),
        ...elementAssets.floor.creak.slice(0, 2),
        ...elementAssets.roof.break.slice(0, 2),
        ...elementAssets.roof.fall.slice(0, 2),
        ...elementAssets.beam.strain.slice(0, 2),
        ...elementAssets.beam.fall.slice(0, 2),
        ...elementAssets.metalStructure.slice(0, 2),
        elementAssets.window.frame[0],
        elementAssets.door.impact[0],
        elementAssets.door.hinge[0],
        elementAssets.stair.hit[0],
        elementAssets.stair.rattle[0],
        elementAssets.chain[0],
        ...dust.slice(0, 3),
      ]),
    ];
    const results = new Array(ordered.length);
    let cursor = 0;
    warming = Promise.all(
      Array.from({ length: 6 }, async () => {
        while (cursor < ordered.length) {
          const i = cursor++;
          try {
            results[i] = { status: "fulfilled", value: await load(ordered[i]) };
          } catch (reason) {
            results[i] = { status: "rejected", reason };
          }
        }
      }),
    )
      .then(() => results)
      .finally(() => {
        warming = null;
      });
    return warming;
  }

  const warmAll = () => {
    const results = new Array(all.length);
    let cursor = 0;
    return Promise.all(
      Array.from({ length: 8 }, async () => {
        while (cursor < all.length) {
          const i = cursor++;
          try {
            results[i] = { status: "fulfilled", value: await load(all[i]) };
          } catch (reason) {
            results[i] = { status: "rejected", reason };
          }
        }
      }),
    ).then(() => results);
  };

  void warm();

  function schedule(delayMs, fn) {
    const token = generation;
    if (delayMs <= 0) {
      fn();
      return;
    }
    const id = setTimeout(() => {
      timers.delete(id);
      if (token !== generation) return;
      fn();
    }, delayMs);
    timers.add(id);
  }

  function allowBucket(bucketKey, cooldownMs) {
    const now = nowMs();
    const last = throttleBuckets.get(bucketKey) ?? -Infinity;
    if (now - last < cooldownMs) return false;
    throttleBuckets.set(bucketKey, now);
    if (throttleBuckets.size > 192) {
      for (const [k, ts] of throttleBuckets) {
        if (now - ts > 5000) throttleBuckets.delete(k);
      }
    }
    return true;
  }

  function select(keys, n) {
    if (!Array.isArray(keys) || !keys.length) return null;
    const wanted = choose(keys, n);
    if (!wanted) return null;
    if (cache.has(wanted)) return wanted;
    // Lazily warm the desired variant in the background while immediately
    // playing an already-decoded sibling so there is zero audible delay.
    void load(wanted).catch(() => {});
    const loaded = keys.filter((k) => cache.has(k));
    return loaded.length ? choose(loaded, n) : wanted;
  }

  function playBuffer(b, p, g, profileKey = "break", extra = {}) {
    const profile = STAGE_SPATIAL_PROFILES[profileKey] ?? STAGE_SPATIAL_PROFILES.break;
    const radius = Math.max(profile.radius, Number(p?.radius) || 0, Number(extra.radius) || 0);
    const h = audio.playSpatialBuffer(b, p, {
      ...profile,
      radius,
      gain: g,
      occlusion: limit(p?.occlusion, 0, 1),
      ...extra,
    });
    if (h && !extra.loop) {
      voices.add(h);
      const cleanup = () => voices.delete(h);
      if (typeof h.source?.addEventListener === "function") {
        h.source.addEventListener("ended", cleanup, { once: true });
      }
      const rate = Math.max(0.5, Number(extra.playbackRate) || 1);
      const ttlMs = Math.min(14000, Math.max(3200, Math.round(((Number(b?.duration) || 3) / rate) * 1000) + 1200));
      schedule(ttlMs, cleanup);
    }
    return h;
  }

  function play(k, p, g, profileKey = "break", extra = {}, onAsyncHandle = null) {
    if (!k) return null;
    const b = cache.get(k);
    if (b) return playBuffer(b, p, g, profileKey, extra);
    // Cold-cache recovery (critical on iOS Safari when AudioContext unlocks late):
    // decode immediately and still trigger playback if it finishes within the freshness window.
    const token = generation;
    const requestedAt = nowMs();
    void load(k)
      .then((decoded) => {
        if (token !== generation) return;
        if (!extra.loop && nowMs() - requestedAt > COLD_CACHE_MAX_WAIT_MS) return;
        if (!extra.loop && voices.size >= MAX_ACTIVE_VOICES) return;
        const handle = playBuffer(decoded, p, g, profileKey, extra);
        if (typeof onAsyncHandle === "function") onAsyncHandle(handle);
      })
      .catch(() => {
        if (extra.loop && token === generation) onAsyncHandle?.(null);
      });
    return null;
  }

  function one(k, p, g, profileKey = "break", extra = {}) {
    const priority = profileKey === "collapse" || profileKey === "glass";
    if (voices.size >= MAX_ACTIVE_VOICES - (priority ? 0 : 14)) return null;
    return play(k, p, g, profileKey, extra);
  }

  function styleFlags(style) {
    const s = String(style ?? "interior");
    return {
      industrial: s === "industrial" || s === "underground",
      timber: s === "timber" || s === "multi-level",
      interior: s === "interior",
    };
  }

  function scheduleElementLayers(p, n, baseGain, stage, profileKey, rate) {
    const element = p.element;
    const { industrial, timber } = styleFlags(p.style);
    const isCollapse = stage === "collapse";
    const heavyScale = isCollapse ? 1.24 : 1.05;

    if (stage === "strain") {
      if (element === "building-door") {
        schedule(25, () => one(select(elementAssets.door.hinge, n), p, baseGain * 0.82, "strain", { playbackRate: rate }));
      } else if (element === "building-floor") {
        schedule(20, () => one(select(elementAssets.floor.creak, n), p, baseGain * 0.90, "strain", { playbackRate: rate }));
      } else if (element === "building-stair") {
        schedule(25, () => one(select(elementAssets.stair.rattle, n), p, baseGain * 0.92, "strain", { playbackRate: rate }));
      }
      if ((element === "building-wall" || element === "building-floor") && timber) {
        schedule(75, () => one(select(elementAssets.beam.strain, n + 1), p, baseGain * 0.94, "strain", { playbackRate: rate * 0.96 }));
      }
      if (industrial && element !== "building-window") {
        schedule(90, () => one(select(elementAssets.metalStructure, n + 2), p, baseGain * 0.86, "strain", { playbackRate: rate * 0.94 }));
      }
      return;
    }

    if (stage === "debris") {
      if (element === "building-wall") {
        schedule(30, () => one(select(elementAssets.wall.detail, n), p, baseGain * 0.88, "debris", { playbackRate: 1.02 }));
      } else if (element === "building-stair") {
        schedule(35, () => one(select(elementAssets.chain, n), p, baseGain * 0.84, "debris", { playbackRate: 1.03 }));
      } else if (element === "building-parapet") {
        schedule(30, () => one(select(elementAssets.roof.fall, n), p, baseGain * 0.86, "debris", { playbackRate: 1.02 }));
      }
      return;
    }

    if (stage !== "break" && stage !== "collapse") return;

    if (element === "building-window") {
      schedule(35, () => one(select(elementAssets.window.frame, n), p, baseGain * 1.02, "glass", { playbackRate: rate }));
      return;
    }

    if (element === "building-door") {
      one(select(elementAssets.door.impact, n), p, baseGain * 1.08 * heavyScale, profileKey, { playbackRate: rate });
      schedule(95, () => one(select(elementAssets.door.hinge, n + 1), p, baseGain * 0.88, profileKey, { playbackRate: rate * 1.02 }));
      if (industrial) {
        schedule(185, () => one(select(elementAssets.chain, n + 2), p, baseGain * 0.82, profileKey, { playbackRate: 1.0 }));
      }
      return;
    }

    if (element === "building-floor") {
      one(select(elementAssets.floor.break, n), p, baseGain * 1.12 * heavyScale, profileKey, { playbackRate: rate * 0.95 });
      schedule(95, () => one(select(elementAssets.floor.creak, n + 1), p, baseGain * 0.84, profileKey, { playbackRate: rate }));
      if (timber) {
        schedule(240, () => one(select(elementAssets.beam.fall, n + 2), p, baseGain * 0.98 * heavyScale, profileKey, { playbackRate: rate * 0.92 }));
      }
      if (Number(p.y) > 3.2 || isCollapse) {
        schedule(340, () => one(select(elementAssets.roof.fall, n + 3), p, baseGain * 0.86 * heavyScale, profileKey, { playbackRate: rate * 0.94 }));
      }
      return;
    }

    if (element === "building-stair") {
      one(select(elementAssets.stair.hit, n), p, baseGain * 1.08 * heavyScale, profileKey, { playbackRate: rate });
      schedule(120, () => one(select(elementAssets.stair.rattle, n + 1), p, baseGain * 0.98, profileKey, { playbackRate: rate * 1.01 }));
      schedule(240, () => one(select(elementAssets.chain, n + 2), p, baseGain * 0.82, profileKey, { playbackRate: 1.02 }));
      return;
    }

    if (element === "building-parapet") {
      one(select(elementAssets.roof.break, n), p, baseGain * 1.08 * heavyScale, profileKey, { playbackRate: rate });
      schedule(180, () => one(select(elementAssets.roof.fall, n + 1), p, baseGain * 1.02 * heavyScale, profileKey, { playbackRate: rate * 0.94 }));
      if (industrial) {
        schedule(260, () => one(select(elementAssets.metalStructure, n + 2), p, baseGain * 0.90, profileKey, { playbackRate: rate * 0.93 }));
      }
      return;
    }

    if (element === "building-wall") {
      one(select(elementAssets.wall.heavy, n), p, baseGain * 1.14 * heavyScale, profileKey, { playbackRate: rate * 0.93 });
      schedule(165, () => one(select(elementAssets.wall.rubble, n + 1), p, baseGain * 1.02 * heavyScale, profileKey, { playbackRate: rate * 0.96 }));
      schedule(340, () => one(select(elementAssets.wall.detail, n + 2), p, baseGain * 0.82, "debris", { playbackRate: 1.02 }));
      if (timber) {
        schedule(105, () => one(select(elementAssets.beam.strain, n + 3), p, baseGain * 0.84, profileKey, { playbackRate: rate * 0.95 }));
        schedule(290, () => one(select(elementAssets.beam.fall, n + 4), p, baseGain * 0.96 * heavyScale, profileKey, { playbackRate: rate * 0.91 }));
      }
      if (industrial) {
        schedule(135, () => one(select(elementAssets.metalStructure, n + 3), p, baseGain * 0.94 * heavyScale, profileKey, { playbackRate: rate * 0.92 }));
      }
    }
  }

  function onMaterialEvent(p) {
    const material = p.material && assets[p.material] ? p.material : "stone";
    const a = assets[material];
    const stage = String(p.stage ?? "break");
    const intensity = limit(p.intensity, 0.15, 1);
    const n = hash(p.id) + Math.abs(Number(p.variant) || 0) * 17 + hash(stage) + hash(p.now ?? 0);
    // Include 5m spatial cell in bucket key so opposite walls of a building crash distinctly in stereo!
    const cellX = Math.round((Number(p.x) || 0) / 5);
    const cellZ = Math.round((Number(p.z) || 0) / 5);
    const level = Math.floor((Number(p.y) || 0) / 3.2);
    const bucketKey = `${level}:${p.buildingId ?? "b"}:${cellX}:${cellZ}:${p.element ?? "part"}:${material}:${stage}`;

    if (stage === "chip" || stage === "fragment") {
      const loose = stage === "fragment";
      if (voices.size >= 40 || !allowBucket(bucketKey, loose ? 45 : 65)) return;
      const rate = 1.03 + (n % 7) * .035;
      const gain = loose ? .68 : .24 + intensity * .23;
      const detail = a.detail ?? a.hit;
      one(select(loose ? a.hit : detail, n), p, gain, stage, { playbackRate: rate });
      if (loose) {
        const scatter = material === "stone" ? elementAssets.wall.detail : a.fall;
        schedule(65 + n % 65, () => one(select(scatter, n + 2), p, gain * .74, stage, { playbackRate: rate }));
      }
      return;
    }
    if (stage === "strain") {
      if (voices.size >= 44) return;
      if (!allowBucket(bucketKey, 200)) return;
      const g = 0.68 + 0.62 * intensity;
      const rate = 0.91 + (n % 3) * 0.05;
      one(select(a.strain ?? a.hit, n), p, g * 0.92, "strain", { playbackRate: rate });
      scheduleElementLayers(p, n, g, "strain", "strain", rate);
      return;
    }

    if (stage === "debris") {
      if (voices.size >= 52) return;
      if (!allowBucket(bucketKey, 150)) return;
      const g = 0.56 + 0.54 * intensity;
      one(select(a.detail ?? a.fall, n), p, g * 0.92, "debris", { playbackRate: 1.02 + (n % 3) * 0.04 });
      scheduleElementLayers(p, n, g, "debris", "debris", 1.02);
      return;
    }

    if (stage !== "break" && stage !== "collapse") return;

    const isGlass = material === "glass" || p.element === "building-window";
    const isCollapse = stage === "collapse";
    const cooldownMs = isCollapse ? 130 : isGlass ? 95 : 115;
    if (!allowBucket(isGlass ? p.id ?? bucketKey : bucketKey, cooldownMs)) return;

    const profileKey = isCollapse ? "collapse" : isGlass ? "glass" : "break";
    const majorBoost = p.major || isCollapse ? 1.2 : 1.05;
    const baseGain = (isCollapse ? 1.02 + 0.52 * intensity : 0.84 + 0.56 * intensity) * majorBoost;
    const rate = isCollapse ? 0.86 + (n % 3) * 0.035 : 0.92 + (n % 3) * 0.05;
    const { industrial, timber, interior } = styleFlags(p.style);

    // 1. Primary impact transient at t = 0ms
    one(select(a.hit, n), p, baseGain * 1.05, profileKey, { playbackRate: rate });

    // 2. Specialized element layers (staggered internally)
    scheduleElementLayers(p, n, baseGain, stage, profileKey, rate);

    // 3. Secondary gravity fall & material scatter (staggered 95..220ms)
    const fallDelay = isGlass ? 85 : isCollapse ? 185 : 140;
    schedule(fallDelay, () => {
      one(select(a.fall, n + 1), p, baseGain * (isCollapse ? 1.04 : 0.92), profileKey, { playbackRate: rate * 0.96 });
    });

    if (isGlass && material !== "glass") {
      schedule(105, () => one(select(assets.glass.fall, n + 2), p, baseGain * 0.94, "glass", { playbackRate: 1.0 }));
    }
    if (p.element === "building-door" && material === "wood") {
      schedule(55, () => one(select(assets.wood.hit, n + 1), p, baseGain * 0.84, profileKey, { playbackRate: rate * 1.02 }));
    }
    if (p.element === "building-stair") {
      schedule(190, () => one(select(assets.metal.fall, n + 1), p, baseGain * 0.88, profileKey, { playbackRate: rate }));
    }
    if (industrial && material !== "metal" && !isGlass) {
      schedule(195, () => one(select(assets.metal.fall, n + 2), p, baseGain * 0.78, profileKey, { playbackRate: rate * 0.95 }));
    }
    if (timber && material !== "wood" && !isGlass) {
      schedule(210, () => one(select(assets.wood.fall, n + 2), p, baseGain * 0.80, profileKey, { playbackRate: rate * 0.94 }));
    }
    if (interior && material === "stone" && p.element !== "building-floor") {
      schedule(225, () => one(select(assets.tile.fall, n + 2), p, baseGain * 0.72, profileKey, { playbackRate: 1.0 }));
    }

    // 4. Fine material detail & dust cloud settling (280..480ms)
    if (a.detail) {
      schedule(isGlass ? 210 : 320, () => {
        one(select(a.detail, n + 2), p, baseGain * 0.78, "debris", { playbackRate: 1.02 });
      });
    }
    if (p.element === "building-floor" || p.element === "building-wall" || p.element === "building-parapet" || isCollapse) {
      schedule(isCollapse ? 460 : 370, () => {
        one(select(dust, n), p, baseGain * (isCollapse ? 1.02 : 0.88), profileKey, { playbackRate: 0.93 + (n % 2) * 0.06 });
      });
    }
  }

  // Dedicated multi-act cinematic collapse sequence (5.2s for breached, 10.6s for full collapse).
  // Spreads layers spatially around the building footprint so it wraps around the listener in 3D.
  function onBuildingCollapse(p) {
    const full = p.stage === "collapsed";
    const n = hash(p.buildingId ?? p.buildingName ?? "building") + (full ? 31 : 7);
    const { industrial, timber } = styleFlags(p.style);
    const baseAngle = ((n % 360) * Math.PI) / 180;
    const pos = {
      x: Number(p.x) || 0,
      y: Math.max(1.8, Number(p.y) || 2),
      z: Number(p.z) || 0,
      radius: Math.max(680, Number(p.radius) || 680),
      occlusion: limit(p.occlusion ?? 0.06, 0, 0.22),
    };
    // New servers report actual local breaches. Do not play a synthetic
    // building-wide collapse (roof, windows and fire) for an opening.
    if (!full && p.burning != null) {
      one(select(elementAssets.wall.rubble, n), p, .98, "break", { playbackRate: .92 });
      schedule(320, () => one(select(dust, n + 1), p, .74, "debris"));
      schedule(720, () => one(select(elementAssets.wall.detail, n + 2), p, .61, "debris"));
      return;
    }
    const leadGain = full ? 1.85 : 1.48;

    // --- ACT 1 (0ms – 550ms): Primary structural snap, blowout & torsion ---
    one(select(elementAssets.wall.heavy, n), pos, leadGain, "collapse", { playbackRate: full ? 0.86 : 0.92 });
    schedule(90, () => {
      one(select(assets.stone.hit, n + 1), offsetPos(pos, baseAngle + 0.9, 4.5, 0.5), leadGain * 0.92, "collapse", { playbackRate: 0.90 });
      if (p.hasGlass !== false) one(select(elementAssets.window.frame, n), offsetPos(pos, baseAngle - 1.1, 5.0, 1.0), leadGain * 0.68, "glass", { playbackRate: 0.98 });
    });
    schedule(260, () => {
      if (industrial) {
        one(select(elementAssets.metalStructure, n), offsetPos(pos, baseAngle + 2.1, 5.2, 1.4), leadGain * 0.94, "collapse", { playbackRate: 0.90 });
        one(select(assets.metal.strain, n + 1), offsetPos(pos, baseAngle - 2.0, 4.8, 1.8), leadGain * 0.86, "collapse", { playbackRate: 0.88 });
      } else if (timber) {
        one(select(elementAssets.beam.strain, n), offsetPos(pos, baseAngle + 2.0, 4.5, 1.6), leadGain * 0.96, "collapse", { playbackRate: 0.91 });
        one(select(elementAssets.floor.creak, n + 1), offsetPos(pos, baseAngle - 1.8, 4.0, 1.2), leadGain * 0.82, "collapse", { playbackRate: 0.93 });
      } else {
        one(select(elementAssets.floor.break, n), offsetPos(pos, baseAngle + 1.8, 4.2, 1.4), leadGain * 0.92, "collapse", { playbackRate: 0.90 });
        one(select(assets.tile.hit, n + 1), offsetPos(pos, baseAngle - 1.9, 4.6, 1.8), leadGain * 0.84, "collapse", { playbackRate: 0.95 });
      }
    });

    // --- ACT 2 (650ms – 2450ms): First avalanche, roof crack & frame failure ---
    schedule(650, () => {
      one(select(assets.stone.fall, n), offsetPos(pos, baseAngle, 3.5, 0.6), leadGain * 0.98, "collapse", { playbackRate: full ? 0.88 : 0.94 });
      one(select(elementAssets.wall.rubble, n + 1), offsetPos(pos, baseAngle + 3.0, 4.5, 0.4), leadGain * 0.92, "collapse", { playbackRate: 0.92 });
    });
    schedule(1050, () => {
      one(select(elementAssets.roof.fall, n + 2), offsetPos(pos, baseAngle + 1.3, 4.0, 3.2), leadGain * 0.90, "collapse", { playbackRate: 0.92 });
      if (p.hasGlass !== false) one(select(assets.glass.fall, n + 3), offsetPos(pos, baseAngle - 1.4, 5.5, 1.5), leadGain * 0.82, "glass", { playbackRate: 0.96 });
      if (industrial) {
        one(select(elementAssets.chain, n + 3), offsetPos(pos, baseAngle + 2.4, 4.2, 2.0), leadGain * 0.72, "break", { playbackRate: 0.96 });
      }
      one(select(dust, n + 4), offsetPos(pos, baseAngle + 0.5, 3.0, 0.5), leadGain * 0.82, "collapse", { playbackRate: 0.94 });
    });

    if (!full) {
      // Breached building: follow-through creak, settling rubble & fire ignition pop over ~5.2s
      schedule(2150, () => {
        one(select(elementAssets.floor.creak, n + 2), offsetPos(pos, baseAngle + 2.3, 4.0, 1.0), leadGain * 0.74, "strain", { playbackRate: 0.92 });
        one(select(elementAssets.wall.rubble, n + 3), offsetPos(pos, baseAngle - 2.2, 4.4, 0.4), leadGain * 0.78, "collapse", { playbackRate: 0.96 });
      });
      schedule(3350, () => {
        if (p.burning !== false) one(select(firePops, n), offsetPos(pos, baseAngle + 1.2, 4.2, 0.4), leadGain * 0.88, "fire", { playbackRate: 0.96 });
        one(select(elementAssets.wall.detail, n + 4), offsetPos(pos, baseAngle - 1.0, 3.8, 0.5), leadGain * 0.72, "debris", { playbackRate: 1.0 });
      });
      schedule(4650, () => {
        one(select(dust, n + 5), pos, leadGain * 0.76, "collapse", { playbackRate: 0.91 });
      });
      return;
    }

    // --- ACT 3 (1850ms – 4950ms): Upper floor & roof cave-in, groaning steel/timber ---
    schedule(1850, () => {
      one(select(elementAssets.wall.heavy, n + 2), offsetPos(pos, baseAngle + 2.8, 6.0, 1.0), leadGain * 0.94, "collapse", { playbackRate: 0.85 });
      one(select(elementAssets.floor.break, n + 2), offsetPos(pos, baseAngle - 2.4, 4.5, 2.8), leadGain * 0.92, "collapse", { playbackRate: 0.88 });
      one(select(elementAssets.door.impact, n + 1), offsetPos(pos, baseAngle + 0.4, 5.8, 0.8), leadGain * 0.74, "break", { playbackRate: 0.92 });
    });
    schedule(2650, () => {
      one(select(elementAssets.roof.break, n + 1), offsetPos(pos, baseAngle + 1.7, 4.2, 4.0), leadGain * 0.96, "collapse", { playbackRate: 0.89 });
      one(select(assets.tile.fall, n + 2), offsetPos(pos, baseAngle - 1.5, 5.2, 3.2), leadGain * 0.86, "collapse", { playbackRate: 0.92 });
      if (p.hasStairs !== false) one(select(elementAssets.stair.hit, n + 1), offsetPos(pos, baseAngle + 3.1, 3.5, 1.6), leadGain * 0.82, "collapse", { playbackRate: 0.93 });
      schedule(180, () => {
        if (p.hasStairs !== false) one(select(elementAssets.stair.rattle, n + 2), offsetPos(pos, baseAngle + 3.1, 3.5, 1.2), leadGain * 0.84, "break", { playbackRate: 0.95 });
      });
    });
    schedule(3650, () => {
      one(select(assets.stone.fall, n + 3), offsetPos(pos, baseAngle - 2.8, 5.4, 0.8), leadGain * 0.98, "collapse", { playbackRate: 0.84 });
      if (industrial) {
        one(select(assets.metal.fall, n + 2), offsetPos(pos, baseAngle + 1.9, 5.8, 1.2), leadGain * 0.90, "collapse", { playbackRate: 0.90 });
        one(select(elementAssets.metalStructure, n + 3), offsetPos(pos, baseAngle - 0.8, 5.0, 2.2), leadGain * 0.86, "collapse", { playbackRate: 0.87 });
      } else {
        one(select(elementAssets.beam.fall, n + 2), offsetPos(pos, baseAngle + 1.9, 5.2, 1.8), leadGain * 0.94, "collapse", { playbackRate: 0.88 });
        one(select(assets.wood.fall, n + 3), offsetPos(pos, baseAngle - 0.8, 4.8, 1.0), leadGain * 0.86, "collapse", { playbackRate: 0.91 });
      }
    });

    // --- ACT 4 (5100ms – 7800ms): Secondary aftershock wall drop & blazing fire flare-up ---
    schedule(5150, () => {
      one(select(elementAssets.wall.heavy, n + 4), offsetPos(pos, baseAngle - 1.9, 6.2, 0.6), leadGain * 0.84, "collapse", { playbackRate: 0.87 });
      one(select(elementAssets.wall.rubble, n + 4), offsetPos(pos, baseAngle + 2.2, 5.0, 0.4), leadGain * 0.88, "collapse", { playbackRate: 0.90 });
      if (p.hasGlass !== false) one(select(assets.glass.fall, n + 5), offsetPos(pos, baseAngle + 0.6, 6.0, 1.2), leadGain * 0.74, "glass", { playbackRate: 0.94 });
    });
    schedule(6250, () => {
      // Flames burst out across the collapsed perimeter!
      if (p.burning !== false) one(select(firePops, n), offsetPos(pos, baseAngle + 0.8, 5.2, 0.6), leadGain * 0.98, "fire", { playbackRate: 0.95 });
      schedule(320, () => {
        if (p.burning !== false) one(select(firePops, n + 1), offsetPos(pos, baseAngle - 2.1, 5.6, 0.6), leadGain * 0.92, "fire", { playbackRate: 1.02 });
      });
      one(select(assets.metal.strain, n + 3), offsetPos(pos, baseAngle + 2.5, 4.5, 1.0), leadGain * 0.72, "strain", { playbackRate: 0.86 });
    });
    schedule(7350, () => {
      one(select(timber ? elementAssets.beam.fall : elementAssets.roof.fall, n + 4), offsetPos(pos, baseAngle - 2.6, 5.2, 1.5), leadGain * 0.78, "collapse", { playbackRate: 0.90 });
      one(select(elementAssets.chain, n + 4), offsetPos(pos, baseAngle + 1.1, 4.6, 1.0), leadGain * 0.66, "debris", { playbackRate: 0.94 });
    });

    // --- ACT 5 (8400ms – 10600ms): Billowing dust plume & fine settling aftermath ---
    schedule(8450, () => {
      one(select(dust, n + 1), offsetPos(pos, baseAngle, 3.0, 0.5), leadGain * 0.94, "collapse", { playbackRate: 0.90 });
      one(select(elementAssets.wall.detail, n + 3), offsetPos(pos, baseAngle + 1.6, 5.0, 0.5), leadGain * 0.76, "debris", { playbackRate: 0.98 });
      one(select(assets.stone.detail, n + 2), offsetPos(pos, baseAngle - 1.7, 4.8, 0.4), leadGain * 0.74, "debris", { playbackRate: 1.0 });
    });
    schedule(9550, () => {
      if (p.hasGlass !== false) one(select(assets.glass.detail, n + 1), offsetPos(pos, baseAngle + 2.7, 5.2, 0.6), leadGain * 0.68, "debris", { playbackRate: 1.02 });
      one(select(industrial ? assets.metal.detail : assets.wood.detail, n + 2), offsetPos(pos, baseAngle - 2.5, 4.5, 0.5), leadGain * 0.72, "debris", { playbackRate: 0.97 });
      one(select(elementAssets.floor.creak, n + 4), offsetPos(pos, baseAngle + 0.3, 4.0, 0.8), leadGain * 0.68, "strain", { playbackRate: 0.90 });
    });
    schedule(10550, () => {
      if (p.burning !== false) one(select(firePops, n + 2), offsetPos(pos, baseAngle - 0.9, 5.0, 0.5), leadGain * 0.86, "fire", { playbackRate: 0.94 });
      one(select(dust, n + 5), offsetPos(pos, baseAngle + 2.0, 4.0, 0.4), leadGain * 0.74, "collapse", { playbackRate: 0.88 });
    });
  }

  function stopGroup(group, fade = 0.45) {
    for (const h of group?.handles ?? []) {
      try {
        h?.fadeOut?.(fade);
        if (!h?.fadeOut) h?.source?.stop?.();
      } catch {}
    }
  }

  function updateFire(snapshot) {
    const items = snapshot?.destruction?.fires ?? [];
    const ids = new Set(items.map((f) => f.id));
    for (const [id, g] of fires) {
      if (!ids.has(id)) {
        stopGroup(g);
        fires.delete(id);
      }
    }
    const now = nowMs();
    for (const p of items) {
      let g = fires.get(p.id);
      if (!g) {
        g = {
          handles: [null, null],
          starting: [false, false],
          p,
          nextPop: now + 900 + (hash(p.id) % 1200),
          keys: [choose(fireLow, hash(p.id)), choose(fireCrackle, hash(`${p.id}:crackle`))],
        };
        fires.set(p.id, g);
        // Immediate ignition flare-up pop when a new burning pocket appears in range!
        if (voices.size < 48) {
          one(
            select(firePops, hash(`${p.id}:ignite`)),
            p,
            1.32 * limit(p.intensity, 0.35, 1),
            "fire",
            { radius: 170, referenceDistance: 18, rolloffFactor: 0.095 },
          );
        }
      }
      g.p = p;
      if (now >= g.nextPop) {
        g.nextPop = now + 1500 + Math.random() * 1900;
        if (voices.size < 44) {
          one(
            select(firePops, hash(p.id) + Math.floor(now / 700)),
            p,
            1.28 * limit(p.intensity, 0.35, 1),
            "fire",
            { radius: 155, referenceDistance: 16, rolloffFactor: 0.10, playbackRate: 0.92 + Math.random() * 0.16 },
          );
        }
      }
      // Peak-compensated fire beds (fire-low / fire-crackle peak ~0.32..0.38 -> boost to cut cleanly)
      for (const [i, k] of g.keys.entries()) {
        const gain = (i === 0 ? 1.42 : 1.68) * limit(p.intensity, 0.35, 1);
        if (!g.handles[i] && !g.starting[i]) {
          g.starting[i] = true;
          const fireId = p.id;
          const handle = play(
            k,
            p,
            gain,
            "fire",
            {
              radius: 210,
              referenceDistance: 22,
              rolloffFactor: 0.085,
              airAbsorptionMinHz: 2800,
              loop: true,
              channel: `fire:${fireId}:${i}`,
              replace: true,
            },
            (asyncHandle) => {
              g.starting[i] = false;
              if (!asyncHandle) return;
              if (!fires.has(fireId) || fires.get(fireId) !== g) {
                try {
                  asyncHandle.fadeOut?.(0.15);
                  if (!asyncHandle.fadeOut) asyncHandle.source?.stop?.();
                } catch {}
                return;
              }
              g.handles[i] = asyncHandle;
            },
          );
          if (!handle && cache.has(k)) g.starting[i] = false;
          if (handle) {
            g.handles[i] = handle;
            g.starting[i] = false;
          }
        }
        const h = g.handles[i];
        h?.update?.(p);
        h?.setGain?.(gain, 0.18);
        h?.updateOcclusion?.(limit(p.occlusion, 0, 0.42));
      }
    }
  }

  // Living ruin ambience: creaking beams, shifting rubble, dripping glass chips, rattling chains & dust
  // whenever the player is within 68m of breached or collapsed buildings.
  function updateRuinAmbience(snapshot) {
    const buildings = snapshot?.destruction?.buildings;
    if (!Array.isArray(buildings) || !buildings.length) return;
    const now = nowMs();
    if (now < nextRuinCreakAt) return;
    if (voices.size >= 36) return;

    const listenerId = snapshot?.spectator?.active ? snapshot.spectator.targetId : network?.playerId;
    const entities = Array.isArray(snapshot?.entities) ? snapshot.entities : [];
    const players = Array.isArray(snapshot?.players) ? snapshot.players : [];
    const listener = entities.find((ent) => ent.id === listenerId)
      ?? players.find((pl) => pl.id === listenerId)
      ?? snapshot?.player
      ?? null;
    if (!listener || !Number.isFinite(Number(listener.x)) || !Number.isFinite(Number(listener.z))) return;

    let nearest = null;
    let nearestDist = 68;
    for (const b of buildings) {
      if (b.stage !== "breached" && b.stage !== "collapsed") continue;
      const dx = (Number(b.x) || 0) - Number(listener.x);
      const dz = (Number(b.z) || 0) - Number(listener.z);
      const dist = Math.hypot(dx, dz);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = b;
      }
    }
    if (!nearest) return;

    ruinCreakCounter += 1;
    nextRuinCreakAt = now + 2400 + (hash(`${nearest.id}:${ruinCreakCounter}`) % 2400);

    const { industrial, timber } = styleFlags(nearest.style);
    const seed = hash(nearest.id) + ruinCreakCounter * 13;
    const jitterAngle = (seed % 360) * (Math.PI / 180);
    const jitterRadius = 2.5 + (seed % 6);
    const pos = {
      x: (Number(nearest.x) || 0) + Math.cos(jitterAngle) * jitterRadius,
      y: Math.max(0.8, Number(nearest.y) || 1.6),
      z: (Number(nearest.z) || 0) + Math.sin(jitterAngle) * jitterRadius,
      occlusion: 0.12,
    };

    const pool = industrial
      ? [
          ...elementAssets.metalStructure,
          ...assets.metal.strain,
          ...elementAssets.chain,
          ...elementAssets.wall.detail,
          ...elementAssets.stair.rattle,
          ...dust,
        ]
      : timber
        ? [
            ...elementAssets.floor.creak,
            ...elementAssets.beam.strain,
            ...assets.wood.detail,
            ...elementAssets.wall.detail,
            ...dust,
          ]
        : [
            ...elementAssets.floor.creak,
            ...elementAssets.wall.detail,
            ...assets.glass.detail,
            ...assets.stone.detail,
            ...assets.metal.strain,
            ...dust,
          ];

    const key = select(pool, seed);
    const gain = (nearest.stage === "collapsed" ? 0.84 : 0.64) * (1 - nearestDist / 84);
    one(key, pos, Math.max(0.32, gain), "debris", {
      radius: 115,
      referenceDistance: 14,
      rolloffFactor: 0.14,
      playbackRate: 0.88 + (seed % 4) * 0.04,
    });
  }

  // Crate audio is delegated to the existing interaction plugin, so its
  // generation counters and stop/fade handling remain authoritative.
  async function crateLoop(p, options) {
    const token = generation;
    const buffers = await Promise.all(crateKeys.map(load));
    if (token !== generation) return null;
    const hs = buffers
      .map((b, i) =>
        audio.playSpatialBuffer(b, p, {
          ...options,
          gain: options.gain * [0.57, 0.7, 0.36][i],
          channel: options.channel,
          replace: i === 0,
        }),
      )
      .filter(Boolean);
    if (!hs.length) return null;
    const apply = (fn, ...a) => {
      for (const h of hs) h[fn]?.(...a);
    };
    return {
      source: { stop: () => apply("stop") },
      update: (pos) => apply("update", pos),
      updateOcclusion: (o) => apply("updateOcclusion", o),
      setGain: (g, s) => hs.forEach((h, i) => h.setGain?.(g * [0.57, 0.7, 0.36][i], s)),
      fadeOut: (s) => apply("fadeOut", s),
      stop: () => apply("stop"),
    };
  }

  function reset() {
    generation += 1;
    for (const id of timers) clearTimeout(id);
    timers.clear();
    throttleBuckets.clear();
    nextRuinCreakAt = 0;
    for (const g of fires.values()) stopGroup(g, 0.15);
    fires.clear();
    for (const h of voices) {
      try {
        if (h.stop) h.stop();
        else h.source?.stop?.();
      } catch {}
    }
    voices.clear();
  }

  ctx.events.on("game:event", (packet) => {
    if (packet?.event === "battle-royale:started") reset();
    else if (packet?.event === "building:material") onMaterialEvent(packet.payload ?? {});
    else if (packet?.event === "building:collapse") onBuildingCollapse(packet.payload ?? {});
  });
  ctx.events.on("game:snapshot", (s) => {
    if (s?.mode !== "battle-royale") {
      if (fires.size || timers.size) reset();
      return;
    }
    updateFire(s);
    updateRuinAmbience(s);
  });
  ctx.events.on("network:connected", () => {
    void warm();
  });
  ctx.events.on("network:disconnected", reset);

  ctx.services.provide("destruction-audio", {
    warm,
    warmAll,
    crateLoop,
    crateReady: () => crateKeys.every((k) => cache.has(k)),
    crateStart: (p, options) => play("crate-start", p, options.gain, "debris", options),
    crateStop: (p, options) => play("crate-stop", p, options.gain, "debris", options),
    assetCount: () => all.length,
  });
}
