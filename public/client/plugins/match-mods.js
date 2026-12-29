export const manifest = {
  id:"match-mods-ui",
  requires:["accessible-menus","cloudflare-session","speech-settings"],
};

export async function setup(ctx) {
  const net=ctx.services.get("network");
  const menus=ctx.services.get("menus");
  const speech=ctx.services.get("speech");
  const toggle=document.querySelector("#mods-switch");
  const button=document.createElement("button");
  button.type="button";
  button.id="match-mods-menu";
  button.className="remote-button";
  button.hidden=true;
  button.textContent="Меню модов";
  document.querySelector(".touch-menu-actions")?.append(button);
  const live=document.createElement("div");
  live.className="sr-only";
  live.setAttribute("role","status");
  live.setAttribute("aria-atomic","true");
  document.body.append(live);

  function announce(text) {
    if (speech.enabled) speech.say(text,{interrupt:true});
    live.textContent="";
    requestAnimationFrame(()=>{live.textContent=text;});
  }

  toggle?.addEventListener("click",()=>{
    if (net.connected || net.reconnecting || toggle.disabled) return;
    const enabled=toggle.getAttribute("aria-pressed")!=="true";
    toggle.setAttribute("aria-pressed",String(enabled));
    toggle.textContent=enabled ? "Моды включены" : "Моды выключены";
    announce(enabled ? "Моды включены. Подбор только с другими игроками с модами." : "Моды выключены. Обычные матчи.");
  });

  let latest=null;
  function send(action,details={}) {
    menus.close({announceClose:false});
    if (net.mods && net.connected && latest?.mods) net.send("input",{input:{modAction:{action,...details}}});
  }
  const item=(label,action)=>({label,action});
  const child=(title,items)=>menus.showChild({id:"mods",title,items:[...items,item("Назад",menus.back)]});
  function supplies() {
    const data=latest.mods;
    const rows=data.catalog.map(entry=>item(entry.name,()=>{
      const details={item:entry.id};
      if (entry.id==="buyback") {
        const mates=latest.shop?.deadTeammates??[];
        return child(mates.length ? "Вернуть напарника" : "Все напарники в строю",
          mates.map(m=>item(m.name,()=>send("take",{...details,target:m.id}))));
      }
      if (entry.id==="bounty-contract") return send("take",details);
      const isCrate=["juggernaut-drop","electro-drop"].includes(entry.id);
      child(entry.name,[
        ...(!isCrate ? [item("Получить сразу",()=>send("take",details))] : []),
        item(isCrate ? "Создать ящик перед собой" : "Положить перед собой",()=>send("place",details)),
      ]);
    }));
    child("Снаряжение бесплатно",rows);
  }

  function players() {
    const people=latest.mods.players;
    const row=p=>item(p.name+(p.air ? ", в воздухе" : ""),()=>{
      const target=p.id;
      child(p.name,[
        item("Перенестись к игроку",()=>send("teleport",{target})),
        item("Идти за игроком",()=>send("follow",{target})),
        item("Перенестись и следовать",()=>send("join",{target})),
      ]);
    });
    child(people.length ? "Игроки в матче" : "Других игроков пока нет",[
      ...people.map(row),item("Обновить список",()=>{menus.back();players();}),
    ]);
  }

  function revivePlayers() {
    const dead=Array.isArray(latest?.mods?.deadPlayers) ? latest.mods.deadPlayers : [];
    child(dead.length ? "Вернуть игроков" : "Погибших игроков пока нет",[
      ...(dead.length > 1 ? [item(`Вернуть всех погибших (${dead.length})`,()=>send("revive-players"))] : []),
      ...dead.map(p=>item(`Вернуть игрока ${p.name || "Игрок"}`,()=>send("revive-players",{target:p.id}))),
      ...(dead.length === 0 ? [item("Все игроки сейчас живы",()=>announce("Погибших игроков пока нет."))] : []),
      item("Обновить список",()=>{menus.back();revivePlayers();}),
    ]);
  }

  const open=menus.registerEquipment("mods",{
    label:"Меню модов",main:true,
    visible:s=>Boolean(net.mods && s?.mods && latest?.mods),
    build:()=>{
      const autoOn=Boolean(latest.mods.autoRespawn);
      const deadCount=Array.isArray(latest.mods.deadPlayers) ? latest.mods.deadPlayers.length : 0;
      return {id:"mods",title:"Меню модов",items:[
        item(autoOn ? "Автоматическое возрождение: Включено" : "Автоматическое возрождение: Выключено",()=>send("toggle-auto-respawn")),
        item(deadCount > 0 ? `Вернуть игроков (${deadCount})` : "Вернуть игроков",revivePlayers),
        ...(latest.mods.following ? [item("Остановить следование за игроком "+latest.mods.following,()=>send("stop"))] : []),
        ...latest.mods.nearby.map(d=>item("Подобрать. "+d.name,()=>send("pickup",{key:d.id}))),
        item(net.mode==="battle-royale" ? "Всё из магазина бесплатно" : "Оружие и броня бесплатно",supplies),
        item("Игроки. Перенос и следование",players),
        item("Назад",menus.back),
      ]};
    },
  });
  button.addEventListener("click",open);
  window.addEventListener("keydown",event=>{
    if (event.code!=="KeyO" || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
        event.repeat || !net.connected || !latest?.mods || event.target?.isContentEditable ||
        event.target?.closest?.("input,textarea,select,dialog")) return;
    event.preventDefault();
    if (menus.screen==="mods") menus.close();
    else open();
  },true);
  ctx.events.on("game:snapshot:raw",snap=>{
    latest=snap;
    const hide=!net.mods || !snap.mods;
    if (button.hidden!==hide) button.hidden=hide;
  });
  ctx.events.on("network:disconnected",()=>{latest=null;button.hidden=true;});
  ctx.events.on("game:event",packet=>{
    if (packet.event==="special:mod-message" && packet.payload?.entityId===net.playerId)
      announce(packet.payload.text);
  });
}
