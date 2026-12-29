export const manifest = {
  id:"visual-touch", requires:["visual-world","touch-control-settings","accessible-menus"],
};

export function setup(ctx){
  const input=ctx.services.get("input"), net=ctx.services.get("network");
  const mode=ctx.services.get("touch-control-settings"), menus=ctx.services.get("menus");
  const find=id=>document.getElementById(id);
  const world=find("world-view"), show=find("show-world"), quick=find("visual-play");
  const hud=document.createElement("div");
  hud.id="field-controls";
  hud.hidden=true;
  hud.innerHTML=`
    <div class="field-look" aria-hidden="true"></div>
    <div class="field-top">
      <button data-key="exit">Кнопки</button><button data-key="mods">Моды</button>
      <button data-key="map">Карта</button><button data-key="menu">Меню</button>
    </div>
    <div class="field-stick" aria-hidden="true"><span>БЕГ</span><i></i></div>
    <button data-key="again" hidden>Новый матч</button>
    <div class="field-sight" aria-hidden="true"></div>
    <button class="field-fire" data-key="fire">Огонь</button>
    <button data-key="zoom" aria-pressed="false">Прицел</button>
    <button data-key="interact">Действие</button>
    <button data-key="stance">Присесть</button>
    <button data-key="armor-plate">Броня</button>
    <button data-key="weapon-next">Сменить</button>
    <button data-key="reload">Зарядить</button>`;
  world.append(hud);
  const stick=hud.querySelector(".field-stick"), thumb=stick.querySelector("i");
  const key=name=>hud.querySelector('[data-key="'+name+'"]');
  const held=new Map(), pending=new Map();
  let active=false, zoom=false, forward=0, strafe=0, pitch=0, delta=0, seq=0, frame=0;
  let alive=false, air=false, driving=false, orbit=0, rawYaw, clearLook=false;
  const send=()=>ctx.events.emit("input:changed",{reason:"visual-touch"});
  function queue(){
    if(!frame)frame=requestAnimationFrame(()=>{frame=0;send();});
  }
  function magnify(on){
    zoom=on;
    key("zoom").setAttribute("aria-pressed",String(on));
    hud.classList.toggle("scoped",on);
  }
  function center(){
    forward=strafe=0;
    thumb.style.transform="";
    stick.classList.remove("running");
  }
  function reset(){
    cancelAnimationFrame(frame);frame=0;
    held.clear();center();magnify(false);
    key("fire").classList.remove("held");
    input.setVirtualControl("fire",false);
    delta=orbit=0;
  }
  function sync(){
    const visual=mode.mode==="visual";
    quick.setAttribute("aria-pressed",String(visual));
    const next=visual && !world.hidden && show.checked && !find("game-panel").hidden;
    if(next===active)return;
    if(world.classList.contains("expanded"))find("world-expand").click();
    active=next;
    hud.hidden=!active;
    world.classList.toggle("combat-view",active);
    document.documentElement.classList.toggle("visual-combat",active);
    reset();pending.clear();pitch=air?-.43:0;
    clearLook=!active;
    send();
  }
  function enable(){
    if(!show.checked){show.checked=true;show.dispatchEvent(new Event("change"));}
    mode.setMode("visual");
    sync();
  }
  quick.addEventListener("click",()=>mode.mode==="visual"?mode.setMode("buttons"):enable());
  find("world-touch").addEventListener("click",enable);
  show.addEventListener("change",()=>{if(!show.checked && mode.mode==="visual")mode.setMode("buttons");});
  ctx.events.on("touch-control:mode-changed",({mode:value})=>value==="visual"?enable():sync());
  const observer=new MutationObserver(sync);
  for(const el of [world,find("game-panel")])observer.observe(el,{attributeFilter:["hidden"]});
  ctx.events.on("world:failed",()=>{if(mode.mode==="visual")mode.setMode("buttons");});
  ctx.events.on("game:snapshot:raw",s=>{
    const me=s.entities?.find(e=>e.id===net.playerId);
    if(!me)return;
    rawYaw=me.angle;
    for(const n of pending.keys())if(n<=s.lookAck)pending.delete(n);
    const flight=Boolean(me.parachute?.airborne);
    const car=s.vehicles?.some(v=>v.driverId===me.id||v.passengerIds?.includes(me.id))||false;
    if(alive!==me.alive || flight!==air || car!==driving){
      if(active && !me.alive)reset();
      if(alive!==me.alive)pending.clear();
      pitch=flight?-.43:car?-.18:0;
      orbit=0;air=flight;alive=me.alive;driving=car;
      if(active)queue();
    }
    key("mods").hidden=!s.mods;
    const battle=s.mode==="battle-royale";
    key("map").hidden=!battle;
    key("again").hidden=!battle || !s.match?.ended;
    key("interact").hidden=!battle && !s.mods?.nearby?.length;
    const jump=me.electroLukashenko||s.remote?.form==="hero";
    const action=!battle?"center":air?"parachute":jump?"electro-jump":"crouch";
    const stance=key("stance");
    stance.dataset.action=action;
    const label=!battle?"Горизонт":air?(me.parachute.deployed?"Отцепить":"Парашют"):jump?"Прыжок":me.crouching?"Встать":"Присесть";
    if(stance.textContent!==label)stance.textContent=label;
  });
  const sample=input.sample.bind(input);
  input.sample=()=>{
    const packet=sample();
    if(clearLook){packet.visualLook=null;clearLook=false;}
    if(!active || menus.open || !alive)return packet;
    if(forward || strafe){
      packet.forward=forward;
      packet.strafe=strafe;
      packet.sprint=forward>.83;
    }
    if(delta){
      pending.set(++seq,delta);
      if(pending.size>96)pending.delete(pending.keys().next().value);
    }
    packet.visualLook={seq,delta,pitch};
    delta=0;
    return packet;
  };
  ctx.services.provide("visual-touch",{
    view(){
      if(!active||!alive)return null;
      let yaw=rawYaw;
      if(Number.isFinite(yaw)){
        yaw+=delta+orbit;
        for(const d of pending.values())yaw+=d;
      }
      return {yaw,pitch,zoom,orbit};
    }
  });
  function moveStick(e){
    const r=stick.getBoundingClientRect(),radius=r.width*.37;
    const x=e.clientX-r.left-r.width/2,y=e.clientY-r.top-r.height/2;
    const length=Math.hypot(x,y), scale=Math.max(length,radius);
    strafe=length<radius*.1?0:x/scale;
    forward=length<radius*.1?0:-y/scale;
    thumb.style.transform="translate("+strafe*radius+"px,"+(-forward*radius)+"px)";
    stick.classList.toggle("running",forward>.83);
    queue();
  }
  hud.addEventListener("pointerdown",e=>{
    if(!active || !alive || menus.open || e.button!==0)return;
    const role=e.target.closest(".field-stick")?"stick":e.target.closest(".field-fire")?"fire":
      e.target.matches(".field-look")?"look":null;
    if(!role || [...held.values()].some(t=>t.role===role))return;
    e.preventDefault();
    hud.setPointerCapture(e.pointerId);
    held.set(e.pointerId,{role,x:e.clientX,y:e.clientY});
    if(role==="stick")moveStick(e);
    if(role==="fire"){
      key("fire").classList.add("held");
      input.setVirtualControl("fire",true);
    }
  });
  hud.addEventListener("pointermove",e=>{
    const t=held.get(e.pointerId);
    if(!t)return;
    if(t.role==="stick")return moveStick(e);
    const rate=(zoom?1.12:2.55)/Math.max(300,Math.min(hud.clientWidth,hud.clientHeight));
    const dx=(e.clientX-t.x)*rate;
    if(driving)orbit+=dx;
    else delta=Math.atan2(Math.sin(delta+dx),Math.cos(delta+dx));
    pitch=Math.max(-1.32,Math.min(1.15,pitch-(e.clientY-t.y)*rate*.78));
    t.x=e.clientX;t.y=e.clientY;
    queue();
  });
  function release(e){
    const t=held.get(e.pointerId);
    if(!t)return;
    held.delete(e.pointerId);
    if(t.role==="stick")center();
    if(t.role==="fire"){
      key("fire").classList.remove("held");
      input.setVirtualControl("fire",false);
    }
    send();
  }
  for(const event of ["pointerup","pointercancel","lostpointercapture"])hud.addEventListener(event,release);
  hud.addEventListener("contextmenu",e=>e.preventDefault());
  hud.addEventListener("click",e=>{
    const action=e.target.closest("button")?.dataset.key;
    if(!action || menus.open)return;
    if(action==="exit"){mode.setMode("buttons");find("world-touch").focus();return;}
    if(action==="again")return find("new-match-button").click();
    if(action==="mods")return find("match-mods-menu")?.click();
    if(action==="menu")return menus.openMain();
    if(action==="map")return menus.openMap();
    if(!alive)return;
    if(action==="zoom")return magnify(!zoom);
    if(action==="stance" && key("stance").dataset.action==="center"){pitch=0;send();return;}
    if(action==="fire"){
      if(e.detail===0){input.setVirtualControl("fire",true);input.setVirtualControl("fire",false);}
      return;
    }
    input.triggerVirtualAction(action==="stance"?key("stance").dataset.action:action);
  });
  function stop(){if(active){reset();send();}}
  ctx.events.on("ui:menu",({open})=>{if(open)stop();});
  ctx.events.on("input:reset",stop);
  window.addEventListener("blur",stop);
  document.addEventListener("visibilitychange",()=>{if(document.hidden)stop();});
  ctx.events.on("network:disconnected",()=>{pending.clear();alive=false;rawYaw=undefined;});
  if(mode.mode==="visual")enable();else sync();
  quick.disabled=false;
}
