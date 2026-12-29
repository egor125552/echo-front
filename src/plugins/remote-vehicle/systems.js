import { ahead, bearing, distance } from "./world.js";

export const aimNames = ["Орудие выключено","Автоогонь","Подброс","Удар об землю"];
const LOCK_MS = 2800;
const SCAN_RADIUS = 90;

export function createSystems(ctx,w,states) {
  function unlock(s) {
    s.lock = null;
    s.confirmed = false;
    s.lockAt = 0;
  }
  function aim(id,s,now) {
    const p = w.pos(id);
    if (!s.aim || s.nextShot > now) return;
    if (s.lock && (!w.enemy(id,s.lock) || w.injury.isDowned(s.lock) || distance(w.pos(s.lock),p)>85 ||
      !w.clear(id,s.lock))) {
      if (s.confirmed) w.say(id,"Цель потеряна.");
      unlock(s);
    }
    if (!s.lock) {
      const t = w.inRange(id,p,85).find(t => !w.airborne(t.id) && !w.ragdoll.isActive(t.id) && w.clear(id,t.id));
      if (!t) return;
      s.lock = t.id;
      s.lockAt = now + LOCK_MS;
      w.sound(id,"lock");
      w.say(id,"Захват. " + t.name + " " + bearing(p,t.p));
      return;
    }
    if (s.lockAt > now) return;
    const target = s.lock, at = w.pos(target);
    if (!s.confirmed) {
      s.confirmed = true;
      w.sound(id,"confirm");
    }
    if (s.aim === 1) {
      ctx.events.emit("combat:attack",{entityId:id,now});
      s.nextShot = now + 190;
      s.charge -= 1.15;
      w.sound(id, s.shot++ % 2 ? "shot-a" : "shot-b", p, 130);
      w.combat.damage(target,38,{attackerId:id, weaponId:"remote-turret", distance:distance(at,p), now});
      if (!w.enemy(id,target) || w.injury.isDowned(target)) unlock(s);
    } else {
      const slam = s.aim === 3;
      if (w.launch(id,target,p,slam ? 13 : 20,slam ? 2 : 16,now)) {
        w.sound(target,"lift",at);
        s.charge -= slam ? 12 : 9;
        if (slam) s.slam = { target, at:now+510 };
      }
      s.nextShot = now + 1150;
      unlock(s);
    }
  }

  function scan(id,s,now,report=false,detail=false) {
    const p = w.pos(id);
    const targets = w.inRange(id,p,SCAN_RADIUS,false);
    const first = targets[0];
    s.contacts = targets.map(t => t.id);
    if (first && now >= s.pingAt) {
      const contact = targets[s.sweep++ % Math.min(4,targets.length)];
      ctx.events.emit("special:remote-cue", {entityId:id,cue:"contact",
        x:contact.p.x,y:contact.p.y,z:contact.p.z});
      s.pingAt = now + 1650;
    }
    if (report || (s.nearest !== (first?.id ?? null) && now >= s.reportAt)) {
      s.nearest = first?.id ?? null;
      s.reportAt = now + 4400;
      const names = targets.slice(0,detail ? 5 : 1).map(t => t.name+" "+bearing(p,t.p)).join(". ");
      w.say(id,first ? "Сканер. Врагов " + targets.length + ". " + names :
        "В радиусе 90 метров врагов нет.");
    }
  }

  // Expand acoustic interest for this listener only. Pass the original direction
  // and a private zoom factor. Keep shot positions and every other listener intact.
  function zoom(id,packets,base) {
    const s = states.get(id);
    if (!s?.scan || !s.form || !w.available(id)) return base;
    const p = w.pos(id);
    const boosted = new Set();
    function allows(e) {
      return e.event === "sound:spatial" && /^(footstep\.|weapon\.|injury\.crawl|remote\.shot)/.test(e.payload?.key)
        && w.enemy(id,e.payload.entityId) && distance(p,{...e.payload,y:e.payload.y??0}) <= SCAN_RADIUS;
    }
    function enhance(e) {
      boosted.add(e.payload.entityId + ":" + e.payload.key + ":" + e.payload.x + ":" + e.payload.z);
      return {...e,payload:{...e.payload,radius:SCAN_RADIUS+5,zoom:.20}};
    }
    const result = base.map(e => allows(e) ? enhance(e) : e);
    for (const e of packets) {
      if (!allows(e)) continue;
      const a = e.payload;
      if (!boosted.has(a.entityId + ":" + a.key + ":" + a.x + ":" + a.z)) result.push(enhance(e));
    }
    return result;
  }

  ctx.events.on("movement:profile", profile => {
    const {entityId:id,dt,input,transform:p,now} = profile;
    const s = states.get(id);
    if (!s?.form || !w.available(id)) return;
    const hero = s.form === "hero";
    const speed = hero ? (input.sprint ? 29 : 19) : (input.sprint ? 18 : 12);
    const mag = Math.hypot(input.forward,input.strafe);
    s.speed = mag < .01 ? 0 : hero ? speed : Math.min(speed,s.speed+dt*27);
    profile.speed = s.speed;
    profile.turnSpeed = hero ? 4.65 : 2.45;
    profile.silentSteps = !hero;
    profile.stride = 3.2;
    if (!hero || !mag || s.ramAt > now) return;
    s.ramAt = now + 75;
    const angle = p.angle + input.turn*profile.turnSpeed*dt + Math.atan2(input.strafe,input.forward);
    const direction = {x:Math.sin(angle),z:-Math.cos(angle)};
    const reach = 1.2 + s.speed * Math.min(mag,1) * Math.max(dt,.075);
    const sense = ahead({...p,angle},reach*.5,.92);
    const radius = Math.max(1.45,reach*.54);
    let count = w.displace(id,sense,radius,s.destroy,now,false,direction);
    for (const t of w.inRange(id,sense,radius+.4)) {
      if (w.ragdoll.isActive(t.id) || w.airborne(t.id) || !w.clear(id,t.id)) continue;
      if ((s.rammed.get(t.id) ?? 0) > now) continue;
      s.rammed.set(t.id,now+1200);
      ctx.events.emit("combat:attack",{entityId:id,now});
      if (s.destroy) w.combat.damage(t.id,260,{attackerId:id,weaponId:"ram",now});
      if (w.enemy(id,t.id)) w.launch(id,t.id,p,9,21,now);
      count++;
    }
    if (count && now >= s.ramSoundAt) {
      s.ramSoundAt = now+270;
      w.sound(id,"ram",sense,80);
    }
  });

  function tick(id,s,now) {
    if (s.slam && now >= s.slam.at) {
      const {target} = s.slam;
      s.slam = null;
      if (w.enemy(id,target) && w.ragdoll.isActive(target) && !w.injury.isDowned(target)) {
        if (w.launch(id,target,w.pos(id),-27,1,now,"ground-slam")) s.impactTarget = target;
      }
    }
    if (now < s.pollAt) return;
    s.pollAt = now + 90;
    if (s.scan) scan(id,s,now);
    aim(id,s,now);
  }
  ctx.events.on("ragdoll:impact",e => {
    if (e.reason !== "ground-slam" || e.severity < 4) return;
    for (const [id,s] of states) if (s.impactTarget === e.entityId) {
      s.impactTarget = null;
      if (!w.enemy(id,e.entityId)) continue;
      w.sound(e.entityId,"slam",e,100);
      w.combat.damage(e.entityId,95,{attackerId:id,weaponId:"ground-slam",now:e.now});
    }
  });
  return { tick, zoom, unlock, scan };
}
