// Damage lives in the plane of a panel. Only the surviving rectangles need
// Rapier colliders. A solid, untouched wall costs exactly one collider.
import { clamp } from "../../game/building-destruction-model.js";

export function panelShape(spec, material) {
  const horizontal = spec.kind === "building-floor";
  const height = horizontal ? (spec.thickness ?? spec.height ?? .18) : (spec.height ?? spec.rise ?? 2);
  const x = spec.x, z = spec.z;
  const bottom = (spec.y ?? 0) - (horizontal && spec.thickness ? height : 0);
  const hx = spec.hx ?? spec.run / 2, hz = spec.hz ?? spec.width / 2;
  const center = { x, y: bottom + height / 2, z };
  const extent = { x: hx, y: height / 2, z: hz };
  const u = horizontal || hx >= hz ? "x" : "z";
  const v = horizontal ? "z" : "y";
  const span = 2 * extent[u], rise = 2 * extent[v];
  const wood = material === "wood";
  const pairs = !horizontal && !wood && material !== "metal";
  const cols = Math.max(1, Math.round(span / (horizontal ? 1.15 : wood ? .65 : .26))) * (pairs ? 2 : 1);
  const rows = Math.max(1, Math.round(rise / (horizontal ? 1.15 : wood ? .18 : .10)));
  const count = pairs ? cols / 2 * rows + Math.floor(rows / 2) : cols * rows;
  return { center, extent, u, v, horizontal, cols, rows, pairs, count,
    du: span / cols, dv: rise / rows, left: center[u] - span / 2, low: center[v] - rise / 2 };
}

export function nearestPoint(shape, p) {
  const { center: c, extent: e } = shape;
  return {
    x: clamp(p.x, c.x - e.x, c.x + e.x),
    y: clamp(p.y, c.y - e.y, c.y + e.y),
    z: clamp(p.z, c.z - e.z, c.z + e.z),
  };
}

function unitBounds(s, col, row) {
  if (!s.pairs) return [col, col + 1];
  // Stagger the joints. Two adjacent half-cells always share damage.
  const start = col - ((col + row) & 1);
  return [Math.max(0, start), Math.min(s.cols, start + 2)];
}

function unitIndex(value, start, step, count) {
  return clamp(Math.floor((value - start) / step), 0, count - 1);
}

export function hasMaterial(part, p) {
  if (part.state === "broken") return false;
  if (!part.grid) return true;
  const s = part.shape;
  const row = unitIndex(p[s.v], s.low, s.dv, s.rows);
  const col = unitIndex(p[s.u], s.left, s.du, s.cols);
  return !part.grid.gone[row * s.cols + col];
}

export function damagePanel(part, origin, now, delay, context, damageAt) {
  const s = part.shape;
  const size = s.rows * s.cols;
  const grid = part.grid ??= {
    hp: new Float32Array(size).fill(part.maxHp),
    gone: new Uint8Array(size), due: new Float64Array(size).fill(Infinity),
    next: Infinity, removed: 0, lostUnits: 0,
  };
  const direct = typeof damageAt === "number";
  const firstRow = direct ? unitIndex(origin[s.v], s.low, s.dv, s.rows) : 0;
  const lastRow = direct ? firstRow : s.rows - 1;
  const firstCol = direct ? unitIndex(origin[s.u], s.left, s.du, s.cols) : 0;
  const p = nearestPoint(s, origin);
  let peak = 0;
  for (let r = firstRow; r <= lastRow; r++) {
    p[s.v] = s.low + (r + .5) * s.dv;
    for (let c = firstCol; c < s.cols;) {
      const [a, b] = unitBounds(s, c, r);
      c = direct ? s.cols : b;
      const i = r * s.cols + a;
      if (grid.gone[i]) continue;
      p[s.u] = s.left + (a + b) * s.du / 2;
      const damage = direct ? damageAt : damageAt(p);
      if (!(damage > 0)) continue;
      peak = Math.max(peak, damage);
      const hp = Math.max(0, grid.hp[i] - damage);
      grid.hp.fill(hp, i, i + b - a);
      if (hp > 1e-6) continue;
      const due = now + delay;
      if (due >= grid.due[i]) continue;
      grid.due.fill(due, i, i + b - a);
      if (due < grid.next) grid.next = due;
      (grid.waves ??= new Map()).set(due, context);
    }
  }
  return peak;
}

// Flood from the base, or from the supported ends of a lintel. An isolated
// island of material drops with the rest of the damaged section.
function discardIslands(part) {
  const { rows, cols, horizontal } = part.shape;
  const { gone } = part.grid;
  const seen = new Uint8Array(gone.length);
  const queue = [];
  function visit(i) {
    if (gone[i] || seen[i]) return;
    seen[i] = 1;
    queue.push(i);
  }
  if (!part.lintel) for (let i = 0; i < cols; i++) visit(i);
  if (horizontal || part.lintel) {
    for (let i = 0; i < gone.length; i += cols) {
      visit(i);
      visit(i + cols - 1);
    }
  }
  if (horizontal) for (let i = (rows - 1) * cols; i < gone.length; i++) visit(i);
  for (let k = 0; k < queue.length; k++) {
    const i = queue[k];
    if (i % cols) visit(i - 1);
    if ((i + 1) % cols) visit(i + 1);
    if (i >= cols) visit(i - cols);
    if (i + cols < gone.length) visit(i + cols);
  }
  for (let i = 0; i < gone.length; i++) if (!seen[i]) gone[i] = 1;
}

export function releaseUnits(part, now) {
  const g = part.grid, s = part.shape;
  const before = g.gone.slice();
  const context = g.waves.get(g.next);
  let next = Infinity;
  for (let i = 0; i < g.gone.length; i++) {
    if (g.gone[i]) continue;
    if (g.due[i] <= now) g.gone[i] = 1;
    else next = Math.min(next, g.due[i]);
  }
  for (const due of g.waves.keys()) if (due <= now) g.waves.delete(due);
  g.next = next;
  discardIslands(part);
  let units = 0, sumU = 0, sumV = 0;
  for (let r = 0; r < s.rows; r++) {
    for (let c = 0; c < s.cols;) {
      const [a,b] = unitBounds(s, c, r);
      c = b;
      const i = r * s.cols + a;
      if (before[i] || !g.gone[i]) continue;
      g.removed += b - a;
      units++;
      sumU += (a + b) / 2;
      sumV += r + .5;
    }
  }
  if (!units) return null;
  g.lostUnits += units;
  part.loss = g.removed / g.gone.length;
  const pos = { ...s.center, [s.u]: s.left + sumU / units * s.du, [s.v]: s.low + sumV / units * s.dv };
  return { pos, units, context };
}

// Merge runs with identical endpoints across successive courses.
export function remainingBoxes(part) {
  const s = part.shape, gone = part.grid.gone;
  const boxes = [];
  let previous = new Map();
  for (let r = 0; r < s.rows; r++) {
    const runs = new Map();
    for (let c = 0; c < s.cols;) {
      if (gone[r * s.cols + c]) { c++; continue; }
      const a = c;
      while (c < s.cols && !gone[r * s.cols + c]) c++;
      const key = a * (s.cols + 1) + c;
      const rect = previous.get(key);
      if (rect) rect.rowEnd++;
      else boxes.push({ a, b: c, row: r, rowEnd: r + 1 });
      runs.set(key, rect ?? boxes.at(-1));
    }
    previous = runs;
  }
  return boxes.map(({ a, b, row, rowEnd }) => {
    const p = { ...s.center, [s.u]: s.left + (a + b) / 2 * s.du, [s.v]: s.low + (row + rowEnd) / 2 * s.dv };
    const h = { ...s.extent, [s.u]: (b - a) / 2 * s.du, [s.v]: (rowEnd - row) / 2 * s.dv };
    return { x: p.x, y: p.y - h.y, z: p.z, hx: h.x, hz: h.z, height: 2 * h.y };
  });
}
