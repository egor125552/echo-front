const clamp = x => Math.max(-1, Math.min(1,x));
const flat = (a,b) => Math.hypot(a.x-b.x,a.z-b.z);
const diff = (a,b) => Math.atan2(Math.sin(a-b),Math.cos(a-b));

export function createTravel(w) {
  const { physics, map, pos, flight, motion, chute, nav, say, entity, valid, busy } = w;
  const following = new Map();

  // Probe at foot level and at shoulder height. Never put a player through
  // a wall or onto a floor above or below the selected player's floor.
  function placement(id, origin, behind=false, air=false, cargo=false) {
    const heading = origin.angle + (behind ? Math.PI : 0);
    const angles = behind ? [0,.5,-.5,1,-1,1.57,-1.57,2.4,-2.4,Math.PI] : [0,.24,-.24];
    for (const range of air ? [4,2.6] : behind ? [2,1.15,3.8] : [1.85,1.4]) {
      for (const offset of angles) {
        const a = heading + offset, dx = Math.sin(a), dz = -Math.cos(a);
        const x = origin.x + range*dx, z = origin.z + range*dz;
        if (Math.max(Math.abs(x),Math.abs(z)) > (map.halfSize ?? Infinity)-1) continue;
        let y = origin.y;
        if (!air) {
          const ground = physics.raycastSupportWorld({x,y:y+.75,z},{x:0,y:-1,z:0},1.6);
          if (!ground || !Number.isFinite(ground.distance)) continue;
          y += .75-ground.distance;
        }
        const radius = cargo ? .86 : .34;
        const wall = physics.shapeCastCapsule({...origin,y:Math.max(origin.y,y)+.94},
          {x:dx,z:dz},range,{radius,halfHeight:cargo ? .04 : .45,worldOnly:true});
        if (wall) continue;
        const occupied = physics.shapeCastCapsule({x,y:y+.95,z},{x:0,y:1,z:0},.06,
          {radius, halfHeight:cargo ? .04 : .48, excludeEntityId:id});
        if (!occupied) return {x,y,z,angle:origin.angle};
      }
    }
    return null;
  }

  function stop(id,message) {
    if (!following.delete(id)) return;
    motion.setInput(id,{});
    if (message) say(id,message);
  }
  function release(id) {
    stop(id);
    for (const [other,s] of following) {
      if (s.target===id) stop(other,"Цель выбыла. Следование остановлено.");
    }
  }
  function teleport(id,target,now) {
    const dest = pos(target), other = flight(target);
    const air = chute && (other?.airborne || entity(target).electroJumpActive);
    const to = placement(id,dest,true,air);
    if (!to) return say(id,"Рядом с игроком нет свободного места. Попробуй ещё раз.");
    stop(id);
    nav?.stop(id,now,"teleport");
    motion.setInput(id,{});
    if (air) {
      chute.launch(id,{...to,altitude:to.y},now);
      if (other?.phase === "deployed" || !other?.airborne) {
        chute.deploy(id,now,{initialGlideSpeed:other?.glideSpeed});
      }
      const f = flight(id);
      // Start at the same stage of descent. Canopy damage, inventory and
      // cooldowns are never copied from the other player.
      if (other?.airborne && f.phase === other.phase) {
        f.simulatedVerticalVelocity = other.simulatedVerticalVelocity;
        pos(id).verticalVelocity = other.simulatedVerticalVelocity;
        if (f.phase==="deployed") {
          f.deployedAt = other.deployedAt;
          f.inflation = other.inflation;
        }
      }
    } else {
      motion.teleport(id,to);
      const f = flight(id);
      if (f?.airborne) {
        // Let normal landing logic close the canopy and end deployment.
        f.simulatedVerticalVelocity = 0;
        f.glideSpeed = 0;
        f.turnRate = 0;
        f.beforeMovementY = null;
      }
    }
    say(id,"Перенос к игроку " + entity(target).name + (air ? ". В воздухе." : ". Рядом на земле."));
    return true;
  }

  function follow(id,target,now) {
    let cursor = target;
    while (following.has(cursor)) {
      cursor = following.get(cursor).target;
      if (cursor === id) return say(id,"Этот игрок уже следует за тобой.");
    }
    nav?.stop(id,now,"follow");
    following.set(id,{target,trail:[],route:[],replan:0,lastPos:{...pos(id)},moved:now});
    say(id,"Следую за игроком " + entity(target).name + ". Движение вручную отменит следование.");
  }

  function clear(a,b,id,target) {
    const d = flat(a,b);
    if (d<.1) return true;
    const hit = physics.shapeCastCapsule({...a,y:a.y+.93},
      {x:b.x-a.x,y:b.y-a.y,z:b.z-a.z},d,{excludeEntityId:id});
    return !hit || hit.entityId === target;
  }
  function route(id,s,p,q,now) {
    // Following the actual turns also works in rooms where no navigation
    // service is installed. Use the BR route planner for distant players.
    const trail = s.trail;
    if (!trail.length || flat(q,trail.at(-1))>.72) trail.push({...q});
    if (trail.length>90) trail.shift();
    while (trail.length && flat(p,trail[0])<.64) trail.shift();
    if (Math.abs(p.y-q.y)<.8 && clear(p,q,id,s.target)) {
      trail.length=0;
      s.route=[];
      return q;
    }
    if (trail.length>1 && clear(p,trail[0],id,s.target)) return trail[0];
    if (now>=s.replan) {
      s.replan=now+850;
      s.route=nav?.buildRoute(p,{position:q})?.checkpoints ?? [];
    }
    while (s.route.length && flat(p,s.route[0])<.62) s.route.shift();
    if (s.route.length) return s.route[0];
    // Walk round a corner on the team arena.
    const a = Math.atan2(q.x-p.x,p.z-q.z);
    for (const turn of [.64,-.64,1.24,-1.24,1.65,-1.65]) {
      const t = {x:p.x+2*Math.sin(a+turn),z:p.z-2*Math.cos(a+turn),y:p.y};
      if (clear(p,t,id,s.target)) return t;
    }
    return q;
  }
  function guide(id,s,now) {
    if (!valid(id) || busy(id) || !valid(s.target)) return stop(id,"Следование остановлено.");
    const p = pos(id), q = pos(s.target), d = flat(p,q);
    const f = flight(id);
    const fireHeld = w.input(id)?.fireHeld;
    if (f?.airborne) {
      s.moved = now;
      if (flight(s.target)?.phase === "deployed" && f.phase !== "deployed") chute.deploy(id,now);
      const delta = diff(Math.atan2(q.x-p.x,p.z-q.z),p.angle);
      const forward = d<3 ? (f.phase==="deployed" ? -1 : 0) : clamp((d-3)/6);
      if (f.phase==="deployed") {
        motion.setInput(id,{forward,strafe:d>1.5 ? clamp(delta*1.35-(f.turnRate||0)*.35) : 0,fireHeld});
      } else {
        motion.setInput(id,{forward:forward*Math.cos(delta),strafe:forward*Math.sin(delta),fireHeld});
      }
      return;
    }
    if ((d<2.1 && Math.abs(p.y-q.y)<1.5) || (d<2 && flight(s.target)?.airborne)) {
      s.moved=now;
      s.trail.length=0;
      motion.setInput(id,{fireHeld});
      return;
    }
    if (flat(p,s.lastPos)>.4) {
      s.lastPos={...p};
      s.moved=now;
    }
    const point = flight(s.target)?.airborne ? {...q,y:p.y} : q;
    const to = route(id,s,p,point,now);
    if (now-s.moved>1000 && now-(s.tried ?? 0)>1500) {
      s.tried=now;
      const door=map.doors?.find(t=>!t.open && flat(t,p)<2 && Math.abs((t.y||0)-p.y)<2);
      if (door && !(map.crates??[]).some(c=>!c.opened && flat(p,c)<2.5)) map.interact?.({entityId:id,...p});
    }
    if (now-s.moved>5500) return stop(id,"Путь перекрыт. Можно перенестись к игроку.");
    const delta=diff(Math.atan2(to.x-p.x,p.z-to.z),p.angle);
    const speed = Math.min(1, Math.max(.22,(d-1.6)/2),flat(p,to)/.75);
    motion.setInput(id,{forward:Math.cos(delta)*speed,strafe:Math.sin(delta)*speed,
      turn:clamp(delta*2), sprint:d>4.5, fireHeld});
  }
  return {placement,teleport,follow,release,stop,following,
    tick(now) { for (const [id,s] of following) guide(id,s,now); }};
}
