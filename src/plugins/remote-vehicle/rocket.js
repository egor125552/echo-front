import { ahead, distance } from "./world.js";

export const modes = ["Нокаут", "Уничтожение", "Раздор", "Отдача"];
const RADIUS = 36;
const EFFECT_MS = 10000;
const COOLDOWN_MS = 15000;
const COST = 35;

export function createRockets(ctx, w) {
  const flights = new Map(), marks = new Map(), impulses = new Map();
  const weapons = ctx.services.get("weapons");
  let serial = 0;
  let clock = 0;
  function clear(id) {
    for (const [k,v] of flights) if (v.owner === id) flights.delete(k);
    for (const [k,v] of marks) if (k === id || v.owner === id) marks.delete(k);
    impulses.delete(id);
  }
  function launch(id, state, now) {
    if (now < state.readyAt) return w.say(id, "Пуск через " + Math.ceil((state.readyAt - now) / 1000) + " секунд.");
    if (state.charge < COST) return w.say(id, "Для пуска нужно 35 процентов заряда.");
    const p = w.pos(id), start = ahead(p,0,1.15);
    const candidates = w.inRange(id,p,105,state.bomb !== 1).filter(t => state.bomb !== 0 || !w.airborne(t.id));
    const target = candidates.find(t => t.id === state.lock && w.clear(id,t.id)) ?? candidates.find(t => {
      const angle = Math.atan2(t.p.x-p.x,p.z-t.p.z);
      return Math.cos(angle-p.angle) > .65 && w.clear(id,t.id);
    });
    const end = target ? { x:target.p.x, y:target.p.y + .75, z:target.p.z } : ahead(p,65,1.15);
    const key = "jet-" + (++serial);
    flights.set(key,{ id:key, owner:id, start, end, point:start, launched:now, mode:state.bomb,
      duration:Math.max(300,Math.round(distance(start,end)*12)) });
    ctx.events.emit("combat:attack",{entityId:id,now});
    state.charge -= COST;
    state.readyAt = now + COOLDOWN_MS;
    w.sound(id,"launch",start,145);
    w.say(id,"Пуск. " + (target ? target.name : "Прямо по курсу") + ".");
  }
  function burst(f,center,now) {
    const { owner,mode } = f;
    const pulse = mode >= 2;
    const targets = w.inRange(owner, center, RADIUS, mode !== 1).filter(t=>mode !== 0 || !w.airborne(t.id));
    w.sound(owner,mode === 2 ? "chaos" : mode === 3 ? "wave" : "blast",center,pulse ? 140 : 420);
    if (!pulse) {
      // Occupants leave before the chassis is released. Don't throw a downed
      // enemy into another impact, which could turn a knockout into a kill.
      for (const t of targets) if (w.riding(t.id)) {
        const cars = ctx.services.get("vehicles");
        const car = cars.vehicleForDriver(t.id);
        if (!car || !cars.passengerIds(car.id).some(id => w.ally(owner,id))) cars.exit(t.id,now,"blast");
      }
      w.displace(owner,center,RADIUS,true,now,true);
    }
    for (const t of targets) {
      if (!w.enemy(owner,t.id)) continue;
      if (pulse) {
        marks.set(t.id,{mode,owner,until:now+EFFECT_MS,next:now+250,lastWave:-Infinity});
        if (!w.entities.get(t.id).bot) w.say(t.id, mode === 2 ?
          "Раздор на 10 секунд. Огонь перенаправлен." : "Отдача на 10 секунд. Выстрел подбросит вас.");
        continue;
      }
      if (mode === 0 && w.ragdoll.isActive(t.id)) w.ragdoll.cancel(t.id,now,"knockout");
      // The injury plugin owns bleeding, team revives and elimination credit.
      const hp = ctx.components.get(t.id,"Health");
      const armor = ctx.components.get(t.id,"Armor");
      if (hp) w.combat.damage(t.id, hp.current + (armor?.current ?? 0) + 1000, {
        attackerId:owner, weaponId:"jet-bomb", now, forceDown:mode === 0, finish:mode === 1,
      });
    }
    w.say(owner, modes[mode] + ". Целей в радиусе " + targets.length + (pulse ? ". Действует 10 секунд." : "."));
  }

  function active(id,now,mode) {
    const m = marks.get(id);
    return m && m.mode === mode && m.until > now && w.enemy(m.owner,id) && w.entities.get(m.owner)?.alive ? m : null;
  }

  // Consume the real shot, magazine and cooldown. Redirect only this shot,
  // never change team membership or enable friendly fire for the whole room.
  ctx.events.on("weapon:aim", aim => {
    const id = aim.entityId, mark = active(id,aim.now,2);
    if (!mark) return;
    const p = w.pos(id);
    const other = w.inRange(mark.owner,p,Math.min(aim.range,80)).find(t =>
      t.id !== id && !w.ally(mark.owner,t.id) && w.clear(id,t.id));
    aim.replacementId = "diverted-" + (++serial);
    aim.targetId = other?.id ?? null;
    if (!other) return;
    const d = Math.max(.001,other.d);
    aim.direction = {x:(other.p.x-p.x)/d,y:(other.p.y-p.y)/d,z:(other.p.z-p.z)/d};
    w.combat.damage(other.id,aim.damage,{attackerId:mark.owner,weaponId:"crossfire",distance:d,now:aim.now});
    w.sound(id,"contact",other.p,48);
  });

  function kick(owner,id,center,now,strong) {
    if (!w.enemy(owner,id) || w.injury.isDowned(id)) return;
    const previous = impulses.get(id);
    if (previous && now - previous.at < (strong && !previous.strong ? 0 : 1100)) return;
    if (w.launch(owner,id,center,strong ? 17 : 10,strong ? 11 : 6,now,"feedback")) {
      impulses.set(id,{at:now,strong});
      w.sound(id,"lift",w.pos(id),50);
    }
  }
  ctx.events.on("weapon:fired", p => {
    const now = p.now ?? clock;
    const m = active(p.entityId,now,3);
    if (!m || now - m.lastWave < 1100) return;
    m.lastWave = now;
    // Resolve the projectile before changing the colliders along its path.
    m.wave = {at:{...w.pos(p.entityId)}, due:now+120};
  });
  ctx.events.on("projectile:impact", p => {
    const now = p.now ?? clock;
    const m = active(p.shooterId,now,3);
    if (m && p.targetId && !p.blockedByCover) {
      // The physics engine is still dispatching contacts. Queue body changes.
      m.direct = p.targetId;
    }
  });

  function tick(now) {
    clock = now;
    for (const [id,m] of marks) {
      if (!active(id,now,m.mode)) {
        marks.delete(id);
        if (w.entities.get(id)?.alive && !w.entities.get(id).bot) w.say(id,"Действие бомбы закончилось.");
        continue;
      }
      if (m.direct) {
        kick(m.owner,m.direct,w.pos(id),now,true);
        m.direct = null;
      }
      if (m.wave && now >= m.wave.due) {
        const {at} = m.wave;
        m.wave = null;
        for (const t of w.inRange(m.owner,at,15)) kick(m.owner,t.id,at,now,false);
      }
      if (m.mode === 2 && now >= m.next && w.entities.get(id).bot && w.available(id)) {
        m.next = now + 380;
        if (w.inRange(m.owner,w.pos(id),80).some(t => t.id !== id && w.clear(id,t.id))) weapons.fire(id,now,{pressed:true});
      }
    }
    for (const [key,f] of flights) {
      const t = Math.min(1,Math.max(0,(now-f.launched)/f.duration));
      const next = {};
      for (const k of ["x","y","z"]) next[k] = f.start[k] + (f.end[k]-f.start[k])*t;
      const d = distance(next,f.point);
      const dir = d > .001 ? {x:(next.x-f.point.x)/d,y:(next.y-f.point.y)/d,z:(next.z-f.point.z)/d} : null;
      const hit = dir && w.physics.raycast(f.point,dir,d,f.owner);
      if (hit) for (const k of ["x","y","z"]) next[k] = f.point[k] + dir[k]*hit.distance;
      if (hit || t === 1) {
        flights.delete(key);
        burst(f,next,now);
      } else f.point = next;
    }
  }
  return { launch, tick, clear, reset() { flights.clear(); marks.clear(); impulses.clear(); },
    visible(p) { return p ? [...flights.values()].filter(f => distance(p,f.point)<170)
      .map(f => ({id:f.id,...f.point})) : []; } };
}
