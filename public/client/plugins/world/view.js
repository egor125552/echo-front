export const manifest={id:"visual-world",requires:["snapshot-smoothing","cloudflare-session"]};

export function setup(ctx){
  const net=ctx.services.get("network");
  const box=document.querySelector("#world-view"), toggle=document.querySelector("#show-world");
  if(!box || !toggle) return;
  const camera=box.querySelector("#world-camera"), expand=box.querySelector("#world-expand");
  const status=document.querySelector("#world-status"), root=document.documentElement;
  let visible=true;
  if(typeof IntersectionObserver!=="undefined"){
    new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;}).observe(box);
  }
  let scene, snapshot, layout, epoch=0, loading=false, frame=0, last=0, angle=0, joined=false;
  const key="echo-front.graphics";
  try{ toggle.checked=localStorage.getItem(key)!=="off"; }catch{}
  function resizeMode(expanded){
    box.classList.toggle("expanded",expanded);
    expand.setAttribute("aria-pressed",String(expanded));
    expand.textContent=expanded?"Свернуть":"На весь экран";
  }
  function stop(){
    ++epoch;
    cancelAnimationFrame(frame);
    frame=0;last=0;loading=false;
    resizeMode(false);
    box.hidden=true;
    scene?.dispose();
    scene=null;
  }
  function failure(error){
    console.warn("3D",error);
    stop();
    toggle.checked=false;
    ctx.events.emit("world:failed",{});
    status.hidden=false;
    status.textContent="Не удалось показать 3D. Можно продолжать играть по звуку.";
  }
  function draw(now){
    frame=0;
    if(!scene || !joined || !toggle.checked) return;
    if(visible && !document.hidden && snapshot && !document.querySelector("#accessible-game-menu:not([hidden])") &&
        now-last>=scene.interval()){
      try {
        const view=ctx.services.has("visual-touch")?ctx.services.get("visual-touch").view():null;
        scene.draw(snapshot,net.playerId,angle,now,Math.min(.1,(now-last)/1000),view);
        last=now;
      }
      catch(e){failure(e);return;}
    }
    frame=requestAnimationFrame(draw);
  }
  async function start(){
    if(!toggle.checked || !joined || scene || loading) return;
    const generation=++epoch;
    loading=true;
    try{
      const {world}=await import("./scene.js");
      if(epoch!==generation) return;
      const canvas=box.querySelector("canvas");
      scene=world(box,canvas,layout);
      loading=false;
      status.hidden=true;
      box.hidden=false;
      if(root.dataset.touchMode!=="gestures" && scrollY<document.querySelector(".main-menu").offsetHeight+40)
        box.scrollIntoView({block:"start",behavior:"instant"});
      frame=requestAnimationFrame(draw);
    }catch(e){if(epoch===generation) failure(e);}
  }
  box.querySelector("canvas").addEventListener("webglcontextlost",e=>{
    e.preventDefault();
    if(scene) failure("Контекст потерян");
  });
  toggle.addEventListener("change",()=>{
    try{localStorage.setItem(key,toggle.checked?"on":"off");}catch{}
    status.hidden=true;
    if(toggle.checked) start();else stop();
  });
  function changeCamera(){
    angle=(angle+1)%3;
    const label=["Камера от третьего лица","Камера сверху","Камера спереди"][angle];
    camera.textContent=label;
    ctx.services.get("speech")?.say(label,{interrupt:true});
  }
  // A mouse click shouldn't leave movement keys bound to the camera button.
  for(const control of [camera,expand]){
    control.addEventListener("mousedown",event=>event.preventDefault());
  }
  camera.addEventListener("click",changeCamera);
  expand.addEventListener("click",()=>resizeMode(!box.classList.contains("expanded")));
  window.addEventListener("keydown",e=>{
    if(!scene || box.classList.contains("combat-view") || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
      e.target?.closest?.("dialog,input,textarea,select") || document.querySelector("#accessible-game-menu:not([hidden])")) return;
    if(e.code==="F6"){e.preventDefault();changeCamera();}
  });
  ctx.events.on("network:welcome",data=>{
    stop();joined=true;layout=data.layout||[];snapshot=data.snapshot;start();
  });
  ctx.events.on("game:snapshot:raw",s=>{scene?.receive(s);});
  ctx.events.on("game:snapshot",s=>{snapshot=s;});
  ctx.events.on("game:event",p=>{if(scene) scene.event(p);});
  function leave(){joined=false;snapshot=null;stop();}
  ctx.events.on("network:disconnected",leave);
  ctx.events.on("tutorial:battle-royale-section-complete",leave);
  ctx.events.on("tutorial:requested",leave);
}
