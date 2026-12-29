import { createTravel } from "./travel.js";

export const manifest = {
  id:"match-mods", version:"1.0.0",
  requires:["match-api","entities","movement","weapons","armor","rapier-physics"],
  capabilities:["services.consume","components.read","events.on","events.emit"],
};
const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
const services = new Set(["bounty-contract","buyback"]);
const crates = new Set(["juggernaut-drop","electro-drop"]);

export async function setup(ctx) {
  const get = name => ctx.services.has(name) ? ctx.services.get(name) : null;
  const match=get("match-api"), entities=get("entities"), shop=get("shop"), weapons=get("weapons");
  const cars=get("vehicles"), injury=get("injury"), rag=get("ragdoll");
  const br=get("battle-royale"), tdm=get("tdm"), respawn=get("respawn");
  const AUTO_RESPAWN_DELAY_MS=1800;
  const entity=id=>entities.get(id);
  const pos=id=>ctx.components.get(id,"Transform");
  const flight=id=>br && ctx.components.get(id,"Parachute");
  const disconnected=new Set(), last=new Map(), drops=new Map();
  const autoRespawn=new Set(), pendingAutoRespawn=new Map(), lastAlivePos=new Map();
  let serial=0;
  const valid=id=>entity(id)?.alive && !disconnected.has(id) && Boolean(pos(id));
  const busy=id=>injury?.isDowned(id) || rag?.isActive(id) || cars?.isDriving(id) ||
    cars?.isPassenger?.(id) || entity(id)?.electroJumpActive;
  const say=(entityId,text)=>ctx.events.emit("special:mod-message",{entityId,text});
  br?.setAutoRespawnCheck?.(id=>autoRespawn.has(id) && !disconnected.has(id));
  function deadHumanPlayers(excludeId=null) {
    return entities.all().filter(p=>p && p.id!==excludeId && !p.bot && p.kind==="human" && !p.alive && !disconnected.has(p.id));
  }
  function revivePlayerNow(targetId,now,reason,buyerId=null) {
    const target=entity(targetId);
    if (!target || target.alive) return false;
    pendingAutoRespawn.delete(targetId);
    if (br) {
      if (!br.isActive()) return false;
      const anchor=(buyerId && pos(buyerId)) || lastAlivePos.get(targetId) || pos(targetId) || {x:0,z:0};
      return Boolean(shop?.redeployPlayer?.(targetId,{
        id:reason==="auto-respawn" ? "auto-respawn" : "mods",
        name:reason==="auto-respawn" ? "Автовозрождение" : "Меню модов",
        x:Number(anchor.x)||0,
        z:Number(anchor.z)||0,
      },now,{buyerId,reason,cost:0,emitEvent:false}));
    }
    return Boolean(respawn?.respawnNow?.(targetId,now,reason));
  }
  const travel=createTravel({physics:get("physics"),map:get("map"),motion:get("movement"),
    chute:get("parachute"),nav:get("navigation"),entity,pos,flight,valid,busy,say,
    input:id=>ctx.components.get(id,"Input")});
  const arsenal = Object.values(weapons.definitions)
    .filter(x=>!x.customBallistics && x.id!=="electro-rifle").map(({id,name})=>({id,name}));
  arsenal.push({id:"armor-plates",name:"Бронепластины"});
  const catalog=id=>shop ? shop.catalog(id) : arsenal;
  function supply(id,item,target,point,now) {
    if (shop) {
      const result=shop.deliver(id,item.id,target,point,now);
      if (!result.ok && result.reason==="busy") say(id,"Сначала приземлись и выйди из машины.");
      return result.ok;
    }
    const ok=item.id==="armor-plates" ? get("armor").grantPlates(id,3)>0 :
      weapons.grant(id,item.id) || weapons.restock(id,item.id,60)>0;
    if (ok && item.id!=="armor-plates") weapons.selectById(id,item.id);
    say(id,ok ? "Получено. "+item.name : "Запас уже полон.");
    return ok;
  }
  function nearby(id) {
    const p=pos(id);
    if (!p) return [];
    return [...drops.values()].filter(d=>{
      const r=distance(p,d);
      return r<2.45 && (r<.08 || !get("physics").raycastWorld({...p,y:p.y+.7},
        {x:d.x-p.x,y:d.y-p.y,z:d.z-p.z},r-.08));
    }).sort((a,b)=>distance(a,p)-distance(b,p));
  }
  function pickup(id,now,key) {
    const d=nearby(id).find(x=>!key || x.id===key);
    if (!d) return say(id,"Рядом нет выбранного предмета.");
    if (supply(id,d.item,null,d,now)) drops.delete(d.id);
  }
  function order(id,m,now) {
    if (!m || typeof m!=="object" || entity(id)?.bot || disconnected.has(id)) return;
    if (m.action==="toggle-auto-respawn") {
      if (autoRespawn.has(id)) {
        autoRespawn.delete(id);
        pendingAutoRespawn.delete(id);
        return say(id,"Автоматическое возрождение выключено.");
      }
      autoRespawn.add(id);
      const matchActive=br ? br.isActive() : !tdm?.status(now).ended;
      if (matchActive && entity(id) && !entity(id).alive) {
        pendingAutoRespawn.set(id,now+400);
        return say(id,"Автоматическое возрождение включено. Возвращаешься в матч.");
      }
      return say(id,"Автоматическое возрождение включено.");
    }
    if (!valid(id)) return say(id,"Моды доступны живому игроку.");
    if (m.action==="stop") {
      if (!travel.following.has(id)) return say(id,"Следование уже выключено.");
      return travel.stop(id,"Следование выключено.");
    }
    if (now-(last.get(id)??-Infinity)<140) return;
    last.set(id,now);
    if (br ? !br.canAct(now) : tdm.status(now).ended) return say(id,"Дождись начала боя.");
    if (m.action==="revive-players") {
      const deadList=deadHumanPlayers(id);
      const targets=typeof m.target==="string" && m.target
        ? deadList.filter(p=>p.id===m.target)
        : deadList;
      if (!targets.length) {
        return say(id,typeof m.target==="string" && m.target
          ? "Этот игрок уже жив или вышел из матча."
          : "Погибших игроков пока нет.");
      }
      const revived=[];
      for (const target of targets) {
        if (revivePlayerNow(target.id,now,"revive-players",id)) {
          revived.push({id:target.id,name:target.name || "Игрок"});
        }
      }
      if (!revived.length) return say(id,"Не удалось вернуть игроков.");
      const targetIds=revived.map(r=>r.id);
      if (br) {
        ctx.events.emit("shop:players-revived",{
          buyerId:id,buyerName:entity(id)?.name || "Игрок",
          teamId:Number(ctx.components.get(id,"Team")?.id ?? entity(id)?.team)||0,
          targetIds,targets:revived,count:revived.length,
          shopId:"mods",shopName:"Меню модов",cost:0,free:true,now,
        });
      } else {
        say(id,revived.length===1
          ? "Игрок "+revived[0].name+" возвращён в бой."
          : "Возвращено игроков: "+revived.length+".");
        for (const r of revived) say(r.id,"Тебя вернули в бой.");
      }
      return;
    }
    if (busy(id)) return say(id,"Сначала заверши прыжок, встань или выйди из машины.");
    if (["teleport","follow","join"].includes(m.action)) {
      if (typeof m.target!=="string" || m.target===id || !valid(m.target) || entity(m.target).bot) return say(id,"Игрок уже недоступен.");
      if (m.action==="follow") return travel.follow(id,m.target,now);
      if (travel.teleport(id,m.target,now) && m.action==="join") travel.follow(id,m.target,now);
      return;
    }
    if (flight(id)?.airborne) return say(id,"Снаряжение доступно после приземления.");
    if (m.action==="pickup") return pickup(id,now,m.key);
    if (!["take","place"].includes(m.action)) return;
    const item=catalog(id).find(x=>x.id===m.item);
    if (!item) return say(id,"Предмет недоступен в этом режиме.");
    const crate=crates.has(item.id);
    if (!crate && (services.has(item.id) || m.action==="take")) return supply(id,item,m.target,pos(id),now);
    const point=travel.placement(id,pos(id),false,false,crate);
    if (!point) return say(id,"Впереди нет места. Повернись или отойди.");
    if (crate) return supply(id,item,null,point,now);
    const key="supply-"+(++serial);
    if (drops.size>=64) drops.delete(drops.keys().next().value);
    drops.set(key,{...point,item,id:key,expires:now+120000});
    ctx.events.emit("sound:spatial",{...point,entityId:id,key:"armor.plate.start",radius:24});
    say(id,item.name+". Перед тобой. Нажми взаимодействие или выбери Подобрать в меню модов.");
  }

  const handle=match.handleInput.bind(match);
  match.handleInput=(id,input={},now=Date.now())=>{
    if (input.modAction) order(id,input.modAction,now);
    else if (input.forward || input.strafe || input.turn || input.visualLook?.delta || input.navigationSelectTargetId ||
      input.navigationTogglePressed || input.navigationFacePressed || input.electroJumpPressed)
      travel.stop(id,"Ручное управление.");
    if (input.interactPressed && drops.size && valid(id) && !busy(id) && !flight(id)?.airborne &&
        nearby(id).length && (br ? br.canAct(now) : !tdm.status(now).ended)) {
      pickup(id,now);
      input={...input,interactPressed:false};
    }
    return handle(id,input,now);
  };
  const step=match.step.bind(match);
  match.step=(dt,now=Date.now())=>{
    for (const [k,d] of drops) if (now>=d.expires) drops.delete(k);
    for (const p of entities.all()) {
      if (p && !p.bot && p.kind==="human" && p.alive) {
        const pt=pos(p.id);
        if (pt) lastAlivePos.set(p.id,{x:pt.x,y:pt.y,z:pt.z});
      }
    }
    for (const [id,at] of [...pendingAutoRespawn]) {
      if (now<at) continue;
      pendingAutoRespawn.delete(id);
      if (!autoRespawn.has(id) || disconnected.has(id)) continue;
      const target=entity(id);
      if (!target || target.alive) continue;
      if (br ? !br.isActive() : tdm?.status(now).ended) continue;
      if (revivePlayerNow(id,now,"auto-respawn")) {
        say(id,br
          ? "Автоматическое возрождение. Высадка на парашюте."
          : "Автоматическое возрождение. Вы снова в бою.");
      }
    }
    travel.tick(now);
    return step(dt,now);
  };
  const snapshot=match.snapshotFor.bind(match);
  match.snapshotFor=(id,now=Date.now())=>{
    const base=snapshot(id,now);
    const target=travel.following.get(id)?.target;
    const players=entities.all().filter(p=>p.id!==id && !p.bot && p.kind==="human" && valid(p.id))
      .map(p=>({id:p.id,name:p.name,air:Boolean(flight(p.id)?.airborne)}));
    const deadPlayers=deadHumanPlayers(id).map(p=>({id:p.id,name:p.name || "Игрок"}));
    const origin=pos(id);
    const supplies=origin ? [...drops.values()].filter(d=>distance(origin,d)<65)
      .map(({id,x,y,z})=>({id,x,y,z})) : [];
    return {...base,mods:{players,deadPlayers,autoRespawn:autoRespawn.has(id),supplies,catalog:catalog(id),following:target ? (entity(target)?.name || "Игрок") : null,
      nearby:nearby(id).map(d=>({id:d.id,name:d.item.name}))}};
  };
  const connect=match.connectHuman.bind(match);
  match.connectHuman=(id,...args)=>{
    const result=connect(id,...args);
    disconnected.delete(id);
    return result;
  };
  const suspend=match.suspendHuman.bind(match);
  match.suspendHuman=(id,...args)=>{
    disconnected.add(id);
    pendingAutoRespawn.delete(id);
    travel.release(id);
    return suspend(id,...args);
  };
  for (const name of ["entity:removed","entity:died"]) ctx.events.on(name,({entityId:id,now=Date.now()})=>{
    travel.release(id);
    last.delete(id);
    if (name==="entity:died" && autoRespawn.has(id) && !disconnected.has(id) && !entity(id)?.bot) {
      const matchActive=br ? br.isActive() : !tdm?.status(now).ended;
      if (matchActive) pendingAutoRespawn.set(id,(Number(now)||Date.now())+AUTO_RESPAWN_DELAY_MS);
    }
    if (name==="entity:removed") {
      disconnected.delete(id);
      autoRespawn.delete(id);
      pendingAutoRespawn.delete(id);
      lastAlivePos.delete(id);
    }
  });
  for (const name of ["battle-royale:ended","match:ended"]) ctx.events.on(name,()=>{
    drops.clear();
    pendingAutoRespawn.clear();
    if (name==="battle-royale:ended") autoRespawn.clear();
    for (const id of travel.following.keys()) travel.stop(id);
  });
}
