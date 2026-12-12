// Sound stage for the whole structure. No dependency on match state or rendering.
export function collapseScene(event, seed, assets, cue) {
  const { materials: m, elements: e, dust, firePops } = assets;
  const industrial = ["industrial", "underground"].includes(event.style);
  const wood = ["timber", "multi-level"].includes(event.style);
  const full = event.stage === "collapsed";
  const x = Number(event.x) || 0, z = Number(event.z) || 0;
  const [left, right] = event.bounds?.x ?? [x - 6, x + 6];
  const [back, front] = event.bounds?.z ?? [z - 6, z + 6];
  const [bottom, top] = event.bounds?.y ?? [0, Math.max(4, (Number(event.y) || 2) * 2)];
  const dx = right - left, dz = front - back;
  const alongX = dx >= dz;
  const start = alongX ? event.origin?.x : event.origin?.z;
  const sign = Number.isFinite(start)
    ? (start < (alongX ? left + right : back + front) / 2 ? 1 : -1)
    : (seed % 2 ? 1 : -1);
  function point(u, v, height) {
    return {
      x: (left + right) / 2 + dx * (alongX ? sign * u : v) * .46,
      z: (back + front) / 2 + dz * (alongX ? v : sign * u) * .46,
      y: bottom + .2 + (top - bottom - .2) * height,
      radius: Math.max(680, Number(event.radius) || 0),
      occlusion: Math.min(.22, Math.max(0, Number(event.occlusion) || 0)),
    };
  }
  let variant = seed;
  function at(ms, pool, u, v, height, gain, rate, landing = null) {
    cue(ms, pool, variant++, point(u, v, height), gain, rate, landing);
  }

  // Failure travels from the first falling section across the roof.
  at(0, e.wall.heavy, -.78, .35, .58, full ? 1.65 : .94, .81);
  at(90, industrial ? e.metalStructure : wood ? e.beam.strain : e.floor.creak, -.6, -.55, .81, .94, .8);
  at(205, industrial ? m.metal.strain : wood ? m.wood.hit : m.tile.hit, -.23, .42, .94, .74, .89);
  if (event.hasGlass !== false) at(280, e.window.frame, -.85, .96, .55, .63, 1);
  at(370, e.roof.break, -.4, -.4, 1, .9, .87);
  at(485, e.floor.break, .18, .53, .55, .98, .83);
  at(570, m.stone.fall, -.7, .45, .8, 1.06, .82, point(-.4, .94, 0));
  at(760, e.wall.rubble, -.92, -.5, .15, .95, .88);
  if (industrial) at(865, e.chain, .48, .6, .69, .58, .92);
  at(920, e.roof.fall, .32, -.3, .92, 1.1, .64, point(.52, -.65, 0));
  at(1090, dust, -.5, .35, .04, .85, .9);
  if (!full) return;

  // Separate the load hitting the ground from the initiating explosion.
  const impact = 1150 + Math.min(780, Math.max(0, top - bottom) * 54);
  at(impact, e.wall.heavy, -.36, .12, 0, 1.72, .62);
  at(impact + 45, m.stone.hit, -.45, .7, .02, 1.05, .73);
  at(impact + 165, industrial ? m.metal.fall : e.beam.fall, .04, -.77, .12, .95, .82);
  at(impact + 310, e.wall.rubble, .31, -.71, .02, 1.05, .8);
  if (event.hasStairs !== false) {
    at(impact + 420, e.stair.hit, .2, .15, .26, .9, .87);
    at(impact + 540, e.stair.rattle, .28, .12, .04, .66, .91);
  }
  at(impact + 690, e.wall.heavy, .8, -.23, 0, 1.34, .71);
  at(impact + 830, wood ? m.wood.fall : m.stone.fall, .75, .6, .12, .9, .86);
  if (event.hasGlass !== false) at(impact + 1000, m.glass.fall, .8, .97, .04, .75, 1);
  at(impact + 1190, industrial ? e.metalStructure : e.beam.fall, .75, -.64, .1, .81, .79);
  at(impact + 1510, dust, .25, -.45, .02, .94, .86);
  at(impact + 1940, e.wall.rubble, .72, .86, 0, .85, .89);
  at(impact + 2450, m.stone.detail, -.67, .78, 0, .66, 1.04);
  at(impact + 2910, industrial ? m.metal.detail : m.wood.detail, .92, .47, .02, .58, .92);
  at(impact + 3590, e.wall.detail, -.43, -.92, .02, .65, .95);
  if (event.burning !== false) at(impact + 4320, firePops, -.4, -.33, .05, .75, .97);
  at(impact + 4900, wood ? e.floor.creak : m.stone.detail, .55, -.2, .06, .54, .87);
  at(impact + 6110, e.wall.detail, .82, -.9, 0, .43, .9);
}
