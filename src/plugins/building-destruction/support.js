// Match only surviving faces. Windows and doors may hang on a jamb,
// but neither can carry a slab or hold the next storey up.
function faces(part) {
  if (part.state === "broken") return [];
  if (part.fragments.length) return part.fragments;
  const { center: c, extent: e } = part.shape;
  return [{ x: c.x, y: c.y - e.y, z: c.z, hx: e.x, hz: e.z, height: e.y * 2 }];
}

function overlap(a, b, pad = .025) {
  return Math.abs(a.x - b.x) < a.hx + b.hx + pad
    && Math.abs(a.z - b.z) < a.hz + b.hz + pad;
}

export function localFailures(parts) {
  const floors = parts.filter(p => p.type === "building-floor");
  const live = parts.filter(p => p.state !== "broken" && p.floorBand >= 0);
  const walls = live.filter(p => p.type === "building-wall" && !p.lintel && !p.sill);
  const occupied = new Map(live.map(p => [p, faces(p)]));
  const failures = [];
  for (const p of live) {
    if (p.state === "queued" || p.protectedSupport) continue;
    const boxes = occupied.get(p);
    if (p.lintel || p.type === "building-window" || p.type === "building-door") {
      const attached = walls.some(w => w.floorBand === p.floorBand && occupied.get(w).some(a =>
        boxes.some(b => overlap(a,b) && a.y < b.y + b.height && a.y + a.height > b.y)));
      if (!attached) failures.push(p);
      continue;
    }
    if (!p.floorBand || p.type === "building-floor") continue;
    const level = floors.filter(f => f.floorBand === p.floorBand);
    if (level.length && !level.some(f => occupied.get(f)?.some(a =>
      boxes.some(b => overlap(a,b) && Math.abs(a.y + a.height - b.y) < .35)))) failures.push(p);
  }
  // An isolated floor section must have a wall below or a path to an
  // adjacent supported slab. Ignore levels without authored supports.
  const decks = live.filter(p => p.type === "building-floor" && p.floorBand > 0);
  const supported = new Set(decks.filter(f =>
    !parts.some(p => p.type === "building-wall" && p.floorBand === f.floorBand - 1)
    || walls.some(w => w.floorBand === f.floorBand - 1 && occupied.get(w).some(a =>
      occupied.get(f).some(b => overlap(a,b) && Math.abs(b.y - a.y - a.height) < .5)))));
  for (const f of supported) {
    for (const other of decks) {
      if (supported.has(other) || other.floorBand !== f.floorBand) continue;
      if (occupied.get(f).some(a => occupied.get(other).some(b => overlap(a,b)))) supported.add(other);
    }
  }
  for (const f of decks) if (!supported.has(f)) failures.push(f);
  return failures;
}

// Find standing-height gaps along exterior ground-floor faces, including
// openings crossing a panel seam. Leave a margin for the character capsule.
export function breachRoutes(topology, parts) {
  const bounds = topology.bounds;
  if (!bounds) return [];
  const routes = [];
  for (const axis of ["x", "z"]) {
    const along = axis === "x" ? "z" : "x";
    const low = along === "x" ? bounds.minX : bounds.minZ;
    const high = along === "x" ? bounds.maxX : bounds.maxZ;
    for (const sign of [-1,1]) {
      const side = axis === "x" ? (sign < 0 ? bounds.minX : bounds.maxX) : (sign < 0 ? bounds.minZ : bounds.maxZ);
      const intervals = [];
      for (const p of parts) {
        if (p.floorBand !== 0 || !["building-wall","building-window","building-door"].includes(p.type)) continue;
        // Doors already have their own navigation transitions.
        const boxes = p.door ? [p.shape] : faces(p);
        for (const b of boxes) {
          if (!p.door && (b.y >= 1.65 || b.y + b.height <= .04)) continue;
          const center = p.door ? b.center : b;
          const extent = p.door ? b.extent : { x: b.hx, z: b.hz };
          if (Math.abs(center[axis] - side) > extent[axis] + .36) continue;
          intervals.push([center[along] - extent[along], center[along] + extent[along]]);
        }
      }
      intervals.sort((a,b) => a[0] - b[0]);
      intervals.push([high,high]);
      let cursor = low;
      for (const [a,b] of intervals) {
        if (a - cursor >= 1.05) {
          const mid = (cursor + a) * .5;
          const inside = { [axis]: side - sign * 1.15, [along]: mid, y: 0 };
          const region = topology.regions.find(({bounds: r}) => inside.x >= r.minX && inside.x <= r.maxX
            && inside.z >= r.minZ && inside.z <= r.maxZ && r.minY <= 0 && r.maxY >= 0);
          if (region) routes.push({
            id: "breach-" + axis + sign + "-" + mid.toFixed(2), kind: "passage",
            from: "outside", to: region.id, fromPoint: { ...inside, [axis]: side + sign * 1.15 }, toPoint: inside,
          });
        }
        cursor = Math.max(cursor, b);
      }
    }
  }
  return routes;
}
