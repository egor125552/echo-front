export function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function ahead(p, range, height = 0) {
  return { x: p.x + Math.sin(p.angle) * range, y: p.y + height, z: p.z - Math.cos(p.angle) * range };
}

export function bearing(listener, p) {
  const relative = Math.atan2(p.x - listener.x, listener.z - p.z) - listener.angle;
  const hours = ((Math.round(relative * 6 / Math.PI) % 12) + 12) % 12 || 12;
  const clock = hours === 1 ? "час" : hours <= 4 ? hours + " часа" : hours + " часов";
  return "на " + clock + ", " + Math.round(distance(listener,p)) + " м";
}

export function createWorld(ctx) {
  const service = name => ctx.services.get(name);
  const entities = service("entities"), teams = service("teams"), social = service("social");
  const vehicles = service("vehicles"), physics = service("physics");
  const injury = service("injury"), ragdoll = service("ragdoll");
  const crates = service("crate-physics"), map = service("map");
  const buildings = service("building-destruction");
  const pos = id => ctx.components.get(id, "Transform");
  const riding = id => vehicles.isDriving(id) || vehicles.isPassenger?.(id);
  const airborne = id => ctx.components.get(id, "Parachute")?.airborne || entities.get(id)?.electroJumpActive;
  const available = (id, allowFlight = false) => entities.get(id)?.alive && pos(id) && !injury.isDowned(id)
    && !ragdoll.isActive(id) && (allowFlight || !airborne(id)) && !riding(id);
  function ally(id, other) {
    const owner = entities.get(id), target = entities.get(other);
    return id === other || !owner || !target || (teams.teamOf(id) > 0 && teams.teamOf(id) === teams.teamOf(other))
      || Boolean(owner.squadId && owner.squadId === target.squadId)
      || social.protectsFriendlyFire(id, other) || service("combat").shielded(other);
  }
  function enemy(id, other) {
    const e = entities.get(other);
    return e?.alive && (e.bot || e.kind === "human") && pos(other) && !ally(id, other);
  }
  function inRange(id, center, radius, standing = true) {
    const list = [];
    for (const e of entities.all()) {
      if (!enemy(id, e.id) || (standing && injury.isDowned(e.id))) continue;
      const p = pos(e.id), d = distance(p, center);
      if (d <= radius) list.push({ id: e.id, name: e.name || "Противник", p, d });
    }
    return list.sort((a,b) => a.d - b.d);
  }
  function clear(fromId, toId) {
    const a = pos(fromId), b = pos(toId);
    if (!a || !b) return false;
    const d = distance(a, b);
    if (d < .5) return true;
    const hit = physics.raycast({ x:a.x, y:a.y + 1, z:a.z },
      { x:(b.x-a.x)/d, y:(b.y-a.y)/d, z:(b.z-a.z)/d }, d - .22, fromId);
    return !hit || hit.entityId === toId || (hit.worldObject?.vehicleId != null &&
      (vehicles.vehicleForDriver?.(toId) ?? vehicles.vehicleForPassenger?.(toId))?.id === hit.worldObject.vehicleId);
  }
  function sound(id, cue, p = null, radius = 70, extra = {}) {
    if (!p) {
      ctx.events.emit("special:remote-cue", { entityId: id, cue });
      return;
    }
    ctx.events.emit("sound:spatial", { key: "remote." + cue, entityId:id, x:p.x, y:p.y, z:p.z, radius, ...extra });
  }
  const say = (entityId, text) => ctx.events.emit("special:info", {entityId, text});
  function launch(owner, id, center, up, out, now, reason = "pulse") {
    if (!enemy(owner,id) || airborne(id)) return false;
    if (riding(id)) {
      const car = vehicles.vehicleForDriver(id);
      if (car && vehicles.passengerIds(car.id).some(pid => ally(owner,pid))) return false;
      vehicles.exit(id, now, "pulse");
      if (riding(id)) return false;
    }
    const p = pos(id), d = Math.hypot(p.x - center.x, p.z - center.z);
    const angle = d < .1 ? pos(owner).angle : Math.atan2(p.x-center.x, center.z-p.z);
    ctx.events.emit("combat:attack",{entityId:owner,now});
    return ragdoll.trigger(id, { reason, vx: Math.sin(angle)*out, vy: up, vz:-Math.cos(angle)*out,
      allowDowned:true, now, spin: reason === "feedback" ? 8 : 5 });
  }

  // Move only eligible bodies. Never throw an ally's car or its passengers.
  function displace(owner, center, radius, destroy, now, major = false, direction = null) {
    let count = destroy ? buildings.breach(center, radius, now, {major, direction}) : 0;
    function impulse(body, p, speed) {
      if (!body) return;
      const a = direction ? Math.atan2(direction.x, -direction.z) : Math.atan2(p.x-center.x,center.z-p.z);
      body.setLinvel({x:Math.sin(a)*speed,y:major ? 12 : 4,z:-Math.cos(a)*speed},true);
      body.setAngvel({x:2,y:3,z:-2},true);
      count++;
    }
    for (const crate of crates.crates()) {
      if (distance(crate, center) > radius + .6) continue;
      if (destroy) {
        const index = map.crates.findIndex(c => c.id === crate.id);
        if (index >= 0) map.crates.splice(index, 1);
        crates.unregisterCrate(crate.id);
        count++;
      } else impulse(physics.dynamicBody(crate.bodyId), crate, 18);
    }
    for (const car of vehicles.navigationSnapshot()) {
      if (distance(car,center) > radius + 1.4) continue;
      if ((car.driverId && ally(owner,car.driverId)) ||
        vehicles.passengerIds(car.id).some(pid => ally(owner,pid))) continue;
      if (destroy && vehicles.removeEmpty?.(car.id,now,"breach")) {
        if (!major) sound(owner,"slam",car,65);
        count++;
      } else impulse(physics.dynamicBody(car.id), car, major ? 28 : 18);
    }
    return count;
  }
  return {entities, injury, physics, ragdoll, pos, available, ally, enemy, inRange, clear, sound, say,
    riding, airborne, launch, displace, combat:service("combat")};
}
