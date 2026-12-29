import { createWorld, distance } from "./world.js";
import { aimNames, createSystems } from "./systems.js";
import { createRockets, modes } from "./rocket.js";

export const manifest = {
  id: "remote-vehicle", version: "1.0.0",
  requires: ["battle-royale-shop","building-destruction","battle-royale-ragdoll-integration",
    "battle-royale-crate-physics","social","weapons","combat","battle-royale-injury","movement"],
  capabilities: ["services.consume","services.provide","components.read","events.on","events.emit"],
};
const NAME = "Лукашенко на пульте управления";
const formName = { vehicle:"Транспорт", hero:"Сверхчеловек", off:"Транспорт сложен" };
function createState(now) {
  return {
    form:"vehicle", aim:0, bomb:0, scan:false, destroy:false, charge:100, cells:0, rechargeAt:0,
    readyAt:0, lock:null, confirmed:false, lockAt:0, shot:0, nextShot:0,
    speed:0, pollAt:0, pingAt:0, nearest:null, sweep:0, reportAt:0, contacts:[],
    ramAt:0, ramSoundAt:0, rammed:new Map(), lastTick:now, low:false, lastAction:-Infinity,
  };
}

export async function setup(ctx) {
  const match = ctx.services.get("match-api");
  const shop = ctx.services.get("shop");
  const br = ctx.services.get("battle-royale");
  const states = new Map();
  const w = createWorld(ctx);
  const systems = createSystems(ctx,w,states);
  const rockets = createRockets(ctx,w);

  shop.registerOffer({
    id:"remote-vehicle",name:NAME,cost:10000,
    hint:"Транспорт включён. Пульт в меню Отряд и инвентарь или на клавише ноль.",
    label:id => NAME + (states.has(id) ? ", уже куплен" : ", транспорт с автоприцелом"),
    grant(id,now) {
      if (states.has(id)) return "already-owned";
      if (!br.canAct(now) || !w.available(id)) return "busy";
      states.set(id,createState(now));
      w.sound(id,"deploy",w.pos(id));
      return null;
    },
  });
  shop.registerOffer({
    id:"remote-cell",name:"Подзарядка для пульта",cost:500,
    label:id => "Мгновенная подзарядка для пульта, в запасе " + (states.get(id)?.cells ?? 0),
    grant(id,now) {
      const s = states.get(id);
      if (!s) return "requires-vehicle";
      if (!br.canAct(now) || !w.available(id)) return "busy";
      s.cells++;
      return null;
    },
  });

  function pack(s) {
    s.form = null;
    s.aim = 0;
    s.scan = false;
    s.speed = 0;
    s.contacts = [];
    s.nearest = null;
    s.slam = null;
    s.impactTarget = null;
    systems.unlock(s);
  }
  function empty(id,s,now) {
    s.charge = 0;
    s.rechargeAt = now + 20000;
    pack(s);
    w.sound(id,"empty");
    w.say(id,"Пульт разряжен. Через 20 секунд заряд восстановится. Восемь — подзарядка.");
  }
  function charge(id,s,now) {
    s.charge = 100;
    s.rechargeAt = 0;
    s.lastTick = now;
    s.low = false;
    w.sound(id,"charge");
    w.say(id,"Заряд 100 процентов." + (s.form ? "" : " Один — включить транспорт."));
  }
  function describe(id,now) {
    const s = states.get(id);
    if (!s) return null;
    const remaining = time => Math.max(0, Math.ceil((time-now)/1000));
    return { name:NAME, form:s.form ?? "off", formName:formName[s.form ?? "off"], aim:s.aim,
      turnSpeed:s.form === "hero" ? 4.65 : s.form ? 2.45 : null,
      aimName:aimNames[s.aim], path:s.destroy ? "Разрушение" : "Отбрасывание",
      scan:s.scan, contacts:s.scan ? s.contacts.length : 0, bomb:s.bomb, bombName:modes[s.bomb],
      readyIn:remaining(s.readyAt), rechargeIn:remaining(s.rechargeAt), charge:Math.ceil(s.charge),
      cells:s.cells, target:s.lock ? w.entities.get(s.lock)?.name : null, locked:s.confirmed };
  }
  function command(id,key,now) {
    const s = states.get(id);
    if (!s || !br.canAct(now) || !w.entities.get(id)?.alive || typeof key !== "string") return;
    if (key === s.previous && now-s.lastAction < 45) return;
    s.lastAction = now;
    s.previous = key;
    const say = text => w.say(id,text);
    if (key === "contacts" && s.scan) return systems.scan(id,s,now,true,true);
    if (key === "status") {
      const a = describe(id,now);
      return say(a.formName + ". " + (a.rechargeIn ? "Заряд через " + a.rechargeIn + " секунд" :
        "Заряд " + a.charge + "%") + ". Подзарядок " + a.cells + ". " + a.aimName +
        (a.target ? (a.locked ? ". Цель " : ". Захват ") + a.target : "") +
        (a.scan ? ". Сканер, врагов " + a.contacts : "") + ". " + a.path + ". Бомба " + a.bombName +
        (a.readyIn ? ", через " + a.readyIn + " секунд." : "."));
    }
    const flying = w.airborne(id) && s.form;
    if (flying && ["form","toggle"].includes(key)) return say("Сменить форму можно после приземления.");
    if (!w.available(id, flying)) return say("Пульт доступен на земле, вне машины и в строю.");
    if (key === "charge") {
      if (!s.cells) return say("Подзарядок нет. В магазине одна стоит 500 долларов.");
      if (s.charge >= 99.5) return say("Заряд полный.");
      s.cells--;
      return charge(id,s,now);
    }
    if (s.rechargeAt) return say("До заряда " + Math.ceil(Math.max(0,s.rechargeAt-now)/1000) + " секунд.");
    if (key === "toggle") {
      if (s.form) {
        pack(s);
        w.sound(id,"pack",w.pos(id));
        return say("Пульт выключен. Вы пешком.");
      }
      s.form = "vehicle";
      s.lastTick = now;
      w.sound(id,"deploy",w.pos(id));
      return say("Транспорт включён.");
    }
    if (!s.form) return say("Сначала включите транспорт. Клавиша один.");
    if (key === "aim") {
      s.aim = (s.aim+1) % aimNames.length;
      systems.unlock(s);
      s.slam = null;
      s.pollAt = now + 650;
      w.sound(id,"confirm");
      say(aimNames[s.aim]);
    } else if (key === "scan") {
      s.scan = !s.scan;
      s.pingAt = now + 750;
      s.sweep = 0;
      w.sound(id,s.scan ? "scan" : "pack");
      if (s.scan) systems.scan(id,s,now,true);
      else say("Сканер выключен.");
    } else if (key === "form") {
      s.form = s.form === "hero" ? "vehicle" : "hero";
      s.speed = 0;
      w.sound(id,s.form === "hero" ? "hero" : "deploy",w.pos(id));
      say(formName[s.form]+(s.form === "hero" ? ". "+describe(id,now).path+". Доступен суперпрыжок." : ""));
    } else if (key === "path") {
      s.destroy = !s.destroy;
      w.sound(id,"confirm");
      say("Сверхчеловек. "+describe(id,now).path);
    } else if (key === "bomb") {
      s.bomb = (s.bomb+1) % modes.length;
      w.sound(id,"confirm");
      say("Бомба. " + modes[s.bomb]);
    } else if (key === "launch") {
      rockets.launch(id,s,now);
      if (s.charge<=0) empty(id,s,now);
    }
  }

  const handle = match.handleInput.bind(match);
  match.handleInput = (id,input={},now=Date.now()) => {
    if (input.remoteAction) command(id,input.remoteAction,now);
    return handle(id,input,now);
  };

  function update(id,s,now) {
    const elapsed = Math.max(0,now-s.lastTick)/1000;
    s.lastTick = now;
    if (s.rechargeAt && now >= s.rechargeAt) charge(id,s,now);
    if (!s.form) return;
    if (w.ragdoll.isActive(id) && !w.injury.isDowned(id)) {
      s.speed=0;
      systems.unlock(s);
      return;
    }
    if (!w.available(id,true)) { pack(s); return; }
    if (w.airborne(id)) s.speed = 0;
    s.charge -= elapsed*(.55 + (s.speed > 0 ? (s.form === "hero" ? 2 : 1) : 0) + (s.scan ? 1 : 0) + (s.aim ? .45 : 0));
    if (s.charge > 0) systems.tick(id,s,now);
    if (s.charge <= 0) empty(id,s,now);
    else if (!s.low && s.charge <= 20) {
      s.low = true;
      w.say(id,"Мало заряда. " + Math.ceil(s.charge) + "%.");
    }
  }
  const step = match.step.bind(match);
  match.step = (dt,now=Date.now()) => {
    if (br.isActive()) {
      rockets.tick(now);
      for (const [id,s] of states) update(id,s,now);
    }
    return step(dt,now);
  };
  const filter = match.eventsForPlayer.bind(match);
  match.eventsForPlayer = (id,packets=[]) => systems.zoom(id,packets,filter(id,packets));
  const snapshot = match.snapshotFor.bind(match);
  match.snapshotFor = (id,now=Date.now()) => {
    const snap = snapshot(id,now);
    if (!states.size) return snap;
    const p = w.pos(match.listenerIdFor?.(id) ?? id);
    const drives = [];
    for (const [key,s] of states) {
      const at = w.pos(key);
      if (s.form && p && at && distance(p,at)<80) drives.push({id:key,x:at.x,y:at.y,z:at.z,form:s.form,speed:s.speed});
    }
    return {...snap, remote:describe(id,now), drives, jets:rockets.visible(p)};
  };

  function suspend(id) {
    const s = states.get(id);
    if (s) pack(s);
  }
  const suspendHuman = match.suspendHuman.bind(match);
  match.suspendHuman = id => { suspend(id); return suspendHuman(id); };
  for (const name of ["vehicle:entered","vehicle:passenger-entered","injury:downed"]) {
    ctx.events.on(name,({entityId})=>suspend(entityId));
  }
  ctx.events.on("entity:died", ({entityId})=>{
    suspend(entityId);
    rockets.clear(entityId);
  });
  ctx.events.on("entity:removed",({entityId})=>{
    states.delete(entityId);
    rockets.clear(entityId);
  });
  ctx.events.on("battle-royale:ended",()=>{states.clear();rockets.reset();});
  ctx.services.provide("remote-vehicle",{describe, superJump: id => states.get(id)?.form === "hero"});
}
