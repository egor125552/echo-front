import {graphicsBudget} from "./performance.js";
import * as T from "../../vendor/three.js";
import {models,clamp,car,canopy,drone,soldier,fallen,tau} from "./models.js";
import {terrain} from "./terrain.js";

const blue={color:0x148b9c,trim:0x85ffff},orange={color:0xde5631,trim:0xffbb60};
const pulse={color:0x58448e,trim:0x70eeff},heavy={color:0x8c7847,trim:0xffd675};
const weapons={rifle:"Автомат",marksman:"Винтовка",sniper:"Снайпер",pistol:"Пистолет","electro-rifle":"Шокер",cannon:"Пушка"};
const V=(...v)=>new T.Vector3(...v);
const vec=e=>V(e.x,e.y??0,e.z);
const diff=(a,b)=>Math.atan2(Math.sin(a-b),Math.cos(a-b));
const text=(el,s)=>{if(el.textContent!==s)el.textContent=s;};
export function world(box,canvas,layout){
  const mobile=matchMedia("(pointer:coarse)").matches;
  const gl=canvas.getContext("webgl2",{antialias:!mobile,alpha:false,powerPreference:"high-performance"});
  if(!gl)throw new Error("WebGL2 unavailable");
  const info=gl.getExtension("WEBGL_debug_renderer_info");
  const software=!!info && /swiftshader|llvmpipe|software/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
  const renderer=new T.WebGLRenderer({canvas,context:gl});
  const scene=new T.Scene(),camera=new T.PerspectiveCamera(59,1,.045,3600);
  scene.fog=new T.FogExp2(0xf5dfbd,.003);
  const sun=new T.DirectionalLight(0xffe3b2,2.4);
  sun.castShadow=true;
  const extent=17;
  Object.assign(sun.shadow.camera,{left:-extent,right:extent,bottom:-extent,top:extent,near:1,far:90});
  sun.shadow.mapSize.set(1024,1024);sun.shadow.normalBias=.027;sun.shadow.bias=-.00038;
  renderer.shadowMap.enabled=!mobile&&!software;renderer.shadowMap.type=T.PCFShadowMap;
  scene.add(sun,sun.target,new T.HemisphereLight(0xceebff,0xd7bba2,1.93));
  const budget=graphicsBudget(mobile,software);
  const kit=models(scene,budget.light),batch=kit.batch(true);
  let map,br,width=0,height=0;
  let previousHP,hitTo=0,smoothYaw,prevActor,prevView,airBlend=0;
  const users=new Map(),vehicles=new Map(),shots=new Map(),effects=[],labels=[];
  const visor=box.querySelector(".visor");
  const [location,score,hp,ammo,caption]=visor.children;
  function event({event,payload:p}){
    if(!p)return;
    const time=performance.now();
    if(event==="weapon:fired"){
      shots.set(p.entityId,time);
      if(Number.isFinite(p.directionX))effects.push({p,time,shot:true});
    }
    if(["mine:detonated","nuke:detonated","cannon:detonated"].includes(event) ||
       event==="sound:spatial" && /^remote\.(wave|blast|chaos|slam)$/.test(p.key)){
      if(Number.isFinite(p.x))effects.push({p,time});
    }
    if(effects.length>100)effects.shift();
  }
  function resize(){
    const x=box.clientWidth,y=box.clientHeight;
    if(!x||!y)return false;
    if(x===width&&y===height)return true;
    width=x;height=y;
    const ratio=Math.min(devicePixelRatio,budget.scale,Math.sqrt(budget.pixelLimit/(x*y)));
    renderer.setSize(Math.round(x*ratio),Math.round(y*ratio),false);
    camera.aspect=x/y;
    camera.fov=x<y?73:58;
    camera.updateProjectionMatrix();
    return true;
  }
  function follow(e,v,view,dt,look){
    const base=vec(v||e),air=e.parachute?.airborne;
    const fov=(width<height?73:58)*(look?.zoom?.53:1);
    if(camera.fov!==fov){camera.fov=fov;camera.updateProjectionMatrix();}
    scene.fog.density=br?.00085:.003;
    sun.position.copy(base).add(V(-22,30,-25));sun.target.position.copy(base);
    if(look){
      const yaw=v?v.angle+look.orbit:(look.yaw??e.angle??0), pitch=look.pitch;
      const forward=V(Math.sin(yaw)*Math.cos(pitch),Math.sin(pitch),-Math.cos(yaw)*Math.cos(pitch));
      const origin=base.clone();
      origin.y+=v?.9:e.downed?.46:e.crouching?.92:1.16;
      const distance=v?7:look.zoom?.66:air?5.4:3.74;
      const offset=forward.clone().multiplyScalar(-distance);
      const shoulder=width<height?.69:1.09;
      if(!look.zoom&&!v)offset.add(V(shoulder*Math.cos(yaw),.46,shoulder*Math.sin(yaw)));
      if(v)offset.y+=1.17;
      const length=offset.length();
      offset.normalize();
      let free=map.trace(origin,offset,length+.15)-.15;
      if(offset.y<0 && origin.y>0)free=Math.min(free,(origin.y-.17)/-offset.y);
      camera.position.copy(origin).addScaledVector(offset,Math.max(0,free));
      camera.lookAt(origin.addScaledVector(forward,25));
      camera.updateMatrixWorld();
      prevActor=null;
      return free;
    }
    const targetAngle=v?.angle??e.angle??0;
    const reset=e.id!==prevActor||prevView!==view;
    const a=1-Math.exp(-dt*12);
    smoothYaw=reset?targetAngle:smoothYaw+diff(targetAngle,smoothYaw)*a;
    const yaw=smoothYaw+(view===2?Math.PI:0);
    prevActor=e.id;prevView=view;
    const goal=air?clamp((e.parachute.groundDistance??base.y)/28,0,1):0;
    airBlend=reset?goal:airBlend+(goal-airBlend)*(1-Math.exp(-dt*5));
    const top=view===1, driver=!!v;
    const reach=top?4:driver?7.4:!e.alive||e.downed?4.6:3.64+airBlend*2.9;
    const climb=top?11+airBlend*9:driver?2.77:!e.alive||e.downed?2.9:1.08+airBlend*5.45;
    const side=top||driver?0:.56*(1-airBlend);
    const origin=base.clone();
    origin.y+=driver?.71:e.downed?.46:e.crouching?.97:1.24;
    const direction=V(-Math.sin(yaw)*reach+Math.cos(yaw)*side,climb,Math.cos(yaw)*reach+Math.sin(yaw)*side);
    const length=direction.length();direction.normalize();
    const available=Math.max(.08,map.trace(origin,direction,length+.12)-.12);
    camera.position.copy(origin).addScaledVector(direction,available);
    const aim=origin.clone().addScaledVector(V(Math.sin(yaw),0,-Math.cos(yaw)),top?.13:driver?4:1.92);
    aim.y+=top?0:driver?-.28:.14-airBlend*1.6;
    // When the camera is pushed right up to a wall, keep looking along
    // the same line instead of looking at the player's feet.
    if(available<1.05)aim.y=origin.y;
    camera.lookAt(aim);
    camera.updateMatrixWorld();
    return available;
  }

  // Sample velocity on the server clock. Render cadence and packet interval
  // can be very different, particularly with uneven mobile frame delivery.
  const velocities=new Map();
  function receive(s){
    if(!Number.isFinite(s.now))return;
    const active=new Set();
    for(const e of s.entities??[]){
      active.add(e.id);
      const old=velocities.get(e.id);
      const sec=old?(s.now-old.time)/1000:0;
      if(sec===0&&old)continue;
      let vx=0,vz=0;
      if(sec>0&&sec<.65){
        vx=(e.x-old.x)/sec;vz=(e.z-old.z)/sec;
        if(Math.hypot(vx,vz)>55)vx=vz=0;
      }
      velocities.set(e.id,{vx,vz,x:e.x,z:e.z,time:s.now,arrival:performance.now()});
    }
    for(const id of velocities.keys())if(!active.has(id))velocities.delete(id);
  }
  function pose(e,now,dt){
    const rot=e.angle||0;
    let m=users.get(e.id);
    if(!m){
      m={rot,speed:0,step:0,side:0,forward:1,roll:0,ammo:e.ammo,reload:0};
      users.set(e.id,m);
    }
    const v=velocities.get(e.id);
    const dx=v?.vx||0,dz=v?.vz||0;
    const dist=Math.hypot(dx,dz);
    const k=1-Math.exp(-dt*11);
    const walking=dist>.035 && e.alive && now-v.arrival<400;
    m.speed+=((walking?Math.min(dist,9):0)-m.speed)*k;
    m.step+=dt*m.speed*(m.speed>4?2.23:2.99);
    if(walking){
      m.forward+=(Math.sin(rot)*dx/dist-Math.cos(rot)*dz/dist-m.forward)*k;
      m.side+=((Math.cos(rot)*dx+Math.sin(rot)*dz)/dist-m.side)*k;
    }
    m.roll+=(diff(rot,m.rot)*-3.1-m.roll)*k;
    m.recoil=clamp(1-(now-(shots.get(e.id)??-500))/149,0,1);
    m.reload=e.ammo>m.ammo?.35:Math.max(0,m.reload-dt);
    m.ammo=e.ammo;
    m.rot=rot;
    return m;
  }
  function updateCars(s,dt){
    const occupied=new Map(),seen=new Set();
    for(const v of s.vehicles??[]){
      const p=vec(v);
      seen.add(v.id);
      let m=vehicles.get(v.id);
      if(!m || p.distanceTo(m)>14)m={x:p.x,y:p.y,z:p.z,angle:v.angle,spin:0};
      const k=1-Math.exp(-dt*17);
      for(const axis of ["x","y","z"])m[axis]+=(p[axis]-m[axis])*k;
      m.angle+=diff(v.angle,m.angle)*k;
      m.spin-=(v.forwardSpeed||0)*dt/.44;
      vehicles.set(v.id,m);
      for(const id of [v.driverId,...(v.passengerIds??[])])if(id)occupied.set(id,m);

    }
    for(const id of vehicles.keys())if(!seen.has(id))vehicles.delete(id);
    return occupied;
  }

  const probe=V();
  function visible(p,radius=2){
    probe.set(p.x,p.y??0,p.z).applyMatrix4(camera.matrixWorldInverse);
    const depth=-probe.z, margin=radius*3;
    if(depth<-radius)return false;
    return Math.abs(probe.x)*camera.projectionMatrix.elements[0]<depth+margin &&
      Math.abs(probe.y)*camera.projectionMatrix.elements[5]<depth+margin;
  }
  function drawCars(s){
    for(const v of s.vehicles??[]){
      const m=vehicles.get(v.id);
      if(!visible(m,5))continue;
      batch.push(m.x,Math.max(0,m.y-.72),m.z,0,-m.angle);
      car(batch,v,m.spin,camera.position.distanceTo(m)>(budget.light?46:96));
      batch.pop();
    }
  }

  function nameplate(e,index,ally){
    const p=vec(e);p.y+=e.crouching?1.59:2.13;
    const dir=p.clone().sub(camera.position),d=dir.length();
    p.project(camera);
    if(d>68 || p.z>1||p.z<0||Math.abs(p.x)>.95||Math.abs(p.y)>.92||
        map.trace(camera.position,dir.normalize(),d)<d-.12)return index;
    if(!labels[index]){
      const label=document.createElement("span");
      label.className="world-name";
      visor.append(label);labels.push(label);
    }
    const label=labels[index];
    if(label.hidden)label.hidden=false;
    label.style.transform="translate("+Math.round((p.x+1)*width*.5)+"px,"+Math.round((1-p.y)*height*.5)+"px) translate(-50%,-100%)";
    label.style.color=ally?"#9cffff":"#ffc494";
    text(label,(ally?"◆ ":"▴ ")+(e.bot?"":e.name));
    return index+1;
  }
  function actors(s,me,driver,near,now,dt){
    const seen=new Set(),rags=new Map((s.ragdolls??[]).map(r=>[r.entityId,r]));
    const forms=new Map((s.drives??[]).map(d=>[d.id,d.form]));
    let count=0;
    for(const e of s.entities){
      if(driver.has(e.id))continue;
      const self=e.id===me.id;
      if(self && near<1.02)continue;
      const distance=vec(e).distanceTo(camera.position);
      if(distance>280)continue;
      if(!self && distance>14){
        const screen=vec(e).project(camera);
        const limit=1.15+8/distance;
        if(screen.z>1||screen.z<0||Math.abs(screen.x)>limit||Math.abs(screen.y)>limit)continue;
      }
      seen.add(e.id);
      const ally=e.friendly || (!!me.team&&me.team===e.team);
      const form=forms.get(e.id);
      const style=form==="hero"||e.electroLukashenko?pulse:e.juggernaut?heavy:ally||self?blue:orange;
      const rag=rags.get(e.id);
      if(rag?.parts?.length){fallen(batch,rag,style.color);continue;}
      const m=pose(e,now,dt);
      const phase=e.jumpPhase??(self&&!s.spectator?.active?s.specialOps?.electroJumpPhase:null);
      m.jump=["rising","gliding","diving"].includes(phase)?phase:null;
      batch.push(e.x,e.y||0,e.z,0,-m.rot);
      if(!e.parachute?.airborne && !m.jump)
        batch.part("blob",0x172327,0,.022,0,.94,1,.64);
      if(distance>70&&!e.parachute?.airborne&&e.alive){
        batch.part("box",0x29354a,0,.524,0,.365,1.04,.263);
        batch.part("box",style.color,0,1.257,0,.568,.571,.359);
        batch.part("orb",style.color,0,1.716,0,.386,.397,.38);
      }else if(form==="vehicle")drone(batch,now/1000);
      else soldier(batch,e,m,style,now/1000,distance<28);
      batch.pop();
      if(!self && e.alive && !e.downed && count<18)count=nameplate(e,count,ally);
    }
    for(let i=count;i<labels.length;i++)if(!labels[i].hidden)labels[i].hidden=true;
    for(const id of users.keys())if(!seen.has(id))users.delete(id);
    for(const [id,t] of shots)if(t<now-500)shots.delete(id);
  }
  function supplies(s,t){
    const {part,push,pop}=batch;
    for(const c of s.map?.crates??[]){
      if(c.opened||!visible(c,c.airdrop?7:2))continue;
      push(c.x,c.y,c.z);
      part("box",0x364b4b,0,.331,0,1.205,.66,.821);
      part("box",0xb08b52,0,.687,0,1.237,.144,.86);
      for(const j of [-1,1])part("box",0x17232b,j*.35,.399,0,.114,.798,.902);
      part("glow",c.airdrop?0x80eaff:0xffd269,0,.579,0,.21,.103,.872);
      if(c.airdrop&&c.y>9)canopy(batch,0xee783e,1);
      pop();
    }
    for(const d of s.mods?.supplies??[]){
      if(!visible(d))continue;
      push(d.x,d.y,d.z,0,t*.84);
      part("box",0x304353,0,.22,0,.715,.37,.449);
      part("glow",0x5ffbea,0,.32,0,.734,.068,.466);
      part("orb",0x5ffbea,0,.711+Math.sin(t*3)*.06,0,.213,.305,.213);
      pop();
    }
    for(const a of s.shops??[]){
      if(!visible(a,3))continue;
      push(a.x,a.y,a.z);
      part("box",0x234752,0,.71,0,1.44,1.42,.74);
      part("glow",0x5beabc,0,1,0,1.26,.526,.758);
      part("box",0x237264,0,1.54,0,1.86,.24,1.077);
      push(0,2.17+Math.sin(t*2)*.045,0,0,Math.atan2(camera.position.x-a.x,camera.position.z-a.z));
      part("glow",0x64ffbc,0,0,0,.63,.40,.09);
      part("box",0x20444a,0,0,.051,.23,.09,.024);
      part("glow",0x64ffbc,0,.361,0,.32,.068,.084);
      for(const side of [-1,1])part("glow",0x64ffbc,side*.138,.255,0,.06,.192,.07);
      pop();
      pop();
    }
    for(const [i,p] of (s.specialOps?.bunkerPoints??[]).entries()){
      if(i===2 && s.specialOps.vaultLooted)continue;
      push(p.x,p.y,p.z);
      part("box",0x33404a,0,i===2?.55:.036,0,1.58,i===2?1.1:.075,1.42);
      for(const sign of [-1,1])part("glow",i===2?0x9efdff:0xffb94a,sign*.55,i===2?1.12:.088,0,.108,.042,1.29);
      pop();
    }
    const zone=s.match?.zone;
    if(zone && zone.radius<1420){
      const r=zone.radius;
      for(let i=0;i<160;i++){
        const a=tau*i/160;
        push(Math.sin(a)*r,0,Math.cos(a)*r,0,a);
        part("glass",0x68b4ff,0,70,0,r*.0393,140,.13);
        part("glow",0x8eeeff,0,.12,0,r*.0393,.228,.14);
        pop();
      }
    }
    for(const p of [...(s.cannonballs??[]),...(s.jets??[])])
      part("orb",0xff8e32,p.x,p.y,p.z,.426,.43,.423);
    for(const f of s.destruction?.fires??[]){
      if(!visible(f,3))continue;
      for(let i=0;i<6;i++)part("glow",i%2?0xff7936:0xffcd46,f.x+Math.sin(i)*.45,f.y+.47,f.z+Math.cos(i)*.45,.38,1+.69*Math.sin(i+14*t),.36,.1,0,.1);
    }
  }
  function particles(now){
    for(let i=effects.length-1;i>=0;i--){
      const {p,time,shot}=effects[i];
      const life=(now-time)/(shot?174:547);
      if(life>=1){effects.splice(i,1);continue;}
      if(shot){
        const origin=V(p.x,(p.y||0)+1.356,p.z);
        const dir=V(p.directionX,p.directionY??0,p.directionZ).normalize();
        const range=map.trace(origin,dir,85);
        const end=Math.min(range,3+life*78),length=Math.min(end-.52,6);
        if(length<=0)continue;
        origin.addScaledVector(dir,end-length/2);
        batch.part("glow",0xffe188,origin.x,origin.y,origin.z,.036,.035,length,-Math.asin(dir.y),Math.atan2(dir.x,dir.z));
      }else{
        const r=.55+life*6;
        if(!visible(p,9))continue;
        for(let j=0;j<(budget.light?12:21);j++)batch.part("orb",j%3===0?0xffc752:life>.5?0x544e4b:0xfe7837,
          p.x+Math.sin(j*3.1)*r,(p.y||0)+life*(j%8)-life*life*2,p.z+Math.cos(j*2.74)*r,
          2-life,2.4-life,2-life);
      }
    }
  }
  function hud(s,e,now){
    const m=s.match||{},a=e.parachute;
    if(e.health<previousHP)hitTo=now+235;
    previousHP=e.health;
    visor.classList.toggle("hit",hitTo>now);
    text(location,(s.spectator?.active?"Наблюдение · "+e.name:e.location||"Лесной полигон"));
    text(score,br?"В живых  "+m.alive:[m.score?.[1]??0,m.score?.[2]??0].join("   /   "));
    text(hp,"Жизнь "+Math.round(e.health||0)+"  ·  Броня "+Math.round(e.armor||0));
    text(ammo,(weapons[e.weapon]||"Оружие")+"  "+(e.ammo??0)+" / "+(e.reserve??0));
    text(caption,m.ended?"Матч завершён":!e.alive?"Выбыли":e.downed?"Нужна помощь":
      a?.airborne?(a.deployed?"Парашют":"Свободное падение")+" · "+Math.round(a.groundDistance??e.y)+" м":
      [s.landingShield>0?"Защита · "+s.landingShield+" с":"",
        s.shop?.nearbyShop?"Магазин":s.specialOps?.nearbyBunkerPrompt||s.mods?.nearby?.[0]?.name].filter(Boolean).join(" · "));
  }
  function draw(s,id,view,now,dt,look){
    const actor=s.spectator?.active?s.spectator.targetId:id;
    const me=s.entities?.find(e=>e.id===actor);
    if(!me)return;
    if(budget.update(now)){
      width=0;
      if(budget.light)renderer.shadowMap.enabled=false;
    }
    if(!resize())return;
    if(!map){br=s.mode==="battle-royale";map=terrain(scene,kit,br,layout,budget.light);}
    batch.clear();
    const cars=updateCars(s,dt);
    map.update(vec(me),s);
    const available=follow(me,cars.get(actor),view,dt,s.spectator?.active?null:look);
    drawCars(s);
    actors(s,me,cars,available,now,dt);
    supplies(s,now/1000);particles(now);
    batch.finish();hud(s,me,now);
    renderer.render(scene,camera);
  }
  function dispose(){
    for(const l of labels)l.remove();
    scene.traverse(m=>{
      if(!m.isMesh||m.isInstancedMesh)return;
      m.geometry.dispose();m.material.map?.dispose();m.material.aoMap?.dispose();m.material.dispose();
    });
    kit.dispose();sun.shadow.dispose();renderer.dispose();
  }
  return {draw,event,receive,dispose,interval:()=>budget.interval()};
}
