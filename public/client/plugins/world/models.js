import {materialDetail} from "./surfaces.js";
import * as T from "../../vendor/three.js";

export const clamp=(n,min,max)=>Math.min(max,Math.max(min,n));
export const tau=2*Math.PI;
export function seed(i){return ()=>((i=Math.imul(i,1664525)+1013904223>>>0)/4294967296);}

// Each mesh family uses one draw call, including articulated characters.
// Child frames reuse a small pool of matrices on every traversal.
export function models(scene,lightweight=false){
  const solid=new T.MeshLambertMaterial({flatShading:true});
  materialDetail(solid,seed(665));
  const light=new T.MeshBasicMaterial();
  const glass=new T.MeshBasicMaterial({transparent:true,opacity:.27,depthWrite:false});
  const shade=new T.MeshBasicMaterial({transparent:true,opacity:.28,depthWrite:false});
  const cube=new T.BoxGeometry(),round=new T.IcosahedronGeometry(.53,lightweight?0:1);
  const shapes={
    box:[cube,solid],glow:[cube,light],glass:[cube,glass],orb:[round,solid],
    peak:[new T.ConeGeometry(.5,1,lightweight?5:7),solid],
    tube:[new T.CylinderGeometry(.5,.5,1,lightweight?7:10),solid],
    drum:[new T.CylinderGeometry(.43,.5,1,8),solid],
    blob:[new T.CircleGeometry(.5,12).rotateX(-Math.PI/2),shade]
  };
  const sets=[], pivot=new T.Object3D(), tint=new T.Color();
  function batch(dynamic=false){
    const groups={}, stack=[new T.Matrix4()];
    let depth=0;
    sets.push(groups);
    function place(x,y,z,rx,ry,rz,w=1,h=1,d=1){
      pivot.position.set(x,y,z);
      pivot.rotation.set(rx,ry,rz,"YXZ");
      pivot.scale.set(w,h,d);
      pivot.updateMatrix();
      return pivot.matrix.premultiply(stack[depth]);
    }
    function push(x,y,z,rx=0,ry=0,rz=0){
      const m=place(x,y,z,rx,ry,rz);
      depth++;
      (stack[depth]??=new T.Matrix4()).copy(m);
    }
    function pop(){depth--;}
    function part(shape,color,x,y,z,w,h,d,rx=0,ry=0,rz=0){
      let mesh=groups[shape];
      if(!mesh || mesh.count>=mesh.instanceMatrix.count){
        const [geometry,material]=shapes[shape];
        const next=new T.InstancedMesh(geometry,material,mesh ? mesh.count*2 : 128);
        next.count=0;
        next.setColorAt(0,tint);
        if(mesh){
          next.instanceMatrix.array.set(mesh.instanceMatrix.array);
          next.instanceColor.array.set(mesh.instanceColor.array);
          next.count=mesh.count;
          scene.remove(mesh);
          mesh.dispose();
        }
        next.frustumCulled=!dynamic;
        next.receiveShadow=material===solid;
        next.castShadow=material===solid && (dynamic || shape!=="peak");
        mesh=groups[shape]=next;
        scene.add(mesh);
      }
      mesh.setMatrixAt(mesh.count,place(x,y,z,rx,ry,rz,w,h,d));
      mesh.setColorAt(mesh.count++,tint.set(color));
    }
    function clear(){depth=0; for(const m of Object.values(groups)) m.count=0;}
    function finish(){
      for(const m of Object.values(groups)){
        m.visible=m.count>0;
        if(!m.visible)continue;
        if(!dynamic)m.computeBoundingSphere();
        for(const a of [m.instanceMatrix,m.instanceColor]){
          a.clearUpdateRanges();
          a.addUpdateRange(0,m.count*a.itemSize);
          a.needsUpdate=true;
        }
      }
    }
    return {push,pop,part,clear,finish};
  }
  function dispose(){
    for(const groups of sets)for(const m of Object.values(groups))m.dispose();
    for(const g of new Set(Object.values(shapes).flat()))g.dispose();
  }
  return {batch,dispose};
}

const black=0x172636,sole=0x111921,armor=0x344656,metal=0x657783,snow=0xeee9cc;
function limb(b,c,p,q,r,shape="drum"){
  const dx=q[0]-p[0],dy=q[1]-p[1],dz=q[2]-p[2];
  const h=Math.hypot(dx,dz);
  b.part(shape,c,p[0]+dx/2,p[1]+dy/2,p[2]+dz/2,r,Math.hypot(h,dy)+r*.14,r,
    Math.atan2(h,dy),Math.atan2(dx,dz));
}
export function canopy(b,tint,fill){
  const span=1.05+fill*2.35;
  for(let i=-5;i<=5;i++){
    const u=i/5, y=4.8-.93*u*u;
    b.part("drum",Math.abs(i)===3?snow:Math.abs(i)>3?black:tint,u*span,y,0,
      span*.274,2.13,.683,Math.PI/2,u*.07,0);
    if(i%2!==0) for(const side of [-1,1])
      limb(b,black,[.32*Math.sign(i),1.69,side*.08],[span*u,y-.18,side*.81],.014,"box");
  }
}

export function soldier(b,e,m,style,time,near){
  const {push,pop,part}=b;
  const {color,trim}=style;
  const flight=e.parachute, chute=flight?.deployed, flying=flight?.airborne && !chute;
  const down=e.downed || !e.alive, low=e.crouching;
  const jet=m.jump, air=chute||flying||jet;
  const amp=air||down?0:clamp(m.speed/3,0,1);
  const stride=m.step, run=clamp((m.speed-3)/4,0,1);
  const bounce=amp*Math.cos(2*stride)*.04;
  const height=low?.677:.896;
  const pitch=down?-1.53:flying?-1.13:jet==="diving"?-1.42:jet==="gliding"?-.88:chute?.20:0;
  push(0,down?.31:air?1:height+bounce,0,pitch,0,air?clamp(m.roll,-.38,.38):0);
  part("box",black,0,0,0,.39,.2,.29);
  for(const s of [-1,1]){
    const flex=amp*Math.sin(stride)*s;
    const knee=low?.82:air?.43: .12+Math.max(0,-s*Math.cos(stride))*amp*(.75+run*.68);
    const swing=down?.08*s:air?.42+s*.21:low?.76+.26*flex: .06+flex*(.63+run*.31)+knee*.34;
    push(.115*s,0,0,swing*m.forward,0,s*(air?.26:.07)+flex*m.side*.7);
    part("drum",armor,0,-.205,0,.219,.427,.233);
    if(near)part("box",black,.085*s,-.22,.012,.09,.16,.17);
    push(0,-.404,0,-knee);
    part("drum",black,0,-.19,0,.172,.39,.192);
    if(near){
      part("orb",metal,0,-.015,-.061,.197,.218,.173);
      part("box",trim,0,-.15,-.085,.114,.046,.026);
    }
    push(0,-.365,0,knee-swing*m.forward);
    part("box",sole,0,-.051,-.041,.19,.15,.322);
    if(near)part("box",armor,0,-.008,-.139,.189,.09,.14);
    pop();pop();pop();
  }
  const fire=m.recoil;
  push(0,.085,0,(air?0:-.11-run*.16*amp-(low?.25:0))+fire*.11,
    Math.sin(stride)*amp*.135,Math.sin(stride*.5)*amp*.032);
  part("drum",black,0,.158,0,.43,.32,.335);
  part("box",armor,0,.36,0,.49,.33,.31);
  part("box",color,0,.43,.011,.526,.21,.342);
  if(near){
    part("box",black,0,.023,0,.429,.1,.337);
    for(let i=-1;i<2;i++)part("box",metal,i*.13,.243,-.178,.105,.174,.064);
    part("box",black,0,.34,.222,.385,.466,.197);
    part("box",armor,0,.307,.30,.306,.316,.101);
    part("box",color,0,.455,.337,.317,.103,.057);
    for(const s of [-1,1]){
      part("box",sole,s*.115,.292,.355,.034,.32,.023);
      part("glow",trim,s*.049,.31,.36,.086,.038,.018,0,0,s*.60);
      part("tube",metal,s*.188,.392,.218,.078,.34,.078);
    }
    for(const s of [-1,1]){
      part("drum",armor,s*.233,.255,.18,.104,.235,.123);
      part("box",metal,s*.115,.182,.371,.05,.055,.021);
      part("box",sole,s*.193,.54,.092,.063,.132,.334,-.15);
      for(let i=0;i<3;i++)part("box",black,s*.147,.226+.048*i,.357,.067,.017,.022);
    }
    part("tube",black,-.167,.655,.195,.02,.325,.02,-.09);
    part("glow",trim,-.167,.82,.18,.029,.04,.029);
    if(jet)for(const s of [-1,1])part("glow",0x50eaff,s*.184,-.03,.22,.07,.45+Math.sin(time*42)*.08,.07);
  }
  const breath=Math.sin(time*2.5)*.009;
  part("tube",trim,0,.561,0,.402,.094,.405);
  push(0,.701+breath,-.029,air?.45:.06+amp*.11);
  part("drum",black,0,0,0,.353,.309,.375);
  part("drum",color,0,.103,0,.414,.171,.439);
  if(near){
    part("orb",color,0,.163,0,.375,.182,.411);
    for(const s of [-1,1]){
      part("box",armor,.192*s,.041,.016,.047,.125,.203);
      part("box",metal,.217*s,.045,.02,.018,.036,.127);
    }
  }
  part("box",sole,0,.013,-.156,.31,.136,.096);
  part("glow",trim,0,.016,-.209,.253,.061,.019);
  if(near){
    part("box",armor,0,.101,-.173,.36,.056,.152);
    part("box",trim,0,.047,.205,.168,.03,.021);
    part("box",black,0,.195,0,.075,.016,.323);
    for(const s of [-1,1])part("tube",black,s*.19,-.01,0,.149,.061,.156,0,0,Math.PI/2);
  }
  pop();
  const lift=e.plating||e.stimulantUse||m.reload>0;
  for(const s of [-1,1]){
    const shoulder=[s*.293,.448,0];
    const elbow=chute?[s*.45,.572,-.09]:flying?[s*.609,.324,0]:[s*.361,.162,-.123];
    const hand=chute?[s*.322,.859,-.068]:flying?[s*.88,.46,-.08]:
      lift?[s*.105,.25+Math.sin(time*12)*.067,-.302]:[s===1?.176:.114,.352,(s===1?-.323:-.57)+fire*.079];
    limb(b,armor,shoulder,elbow,.18);
    part("orb",color,...shoulder,.275,.25,.27);
    limb(b,black,elbow,hand,.149);
    part("orb",sole,...hand,.174,.16,.186);
  }
  if(!air&&!down&&!lift){
    const length=e.weapon==="pistol"?.308:e.weapon==="sniper"?1.17:.89;
    push(.161,.402,-.291+fire*.085,fire*.085,0,0);
    part("box",sole,0,.007,-length*.33,.117,.157,length*.75);
    part("tube",black,0,.031,-length*.802,.069,.365*length,.069,Math.PI/2);
    if(near){
      part("box",metal,0,.012,-length*.339,.12,.058,length*.66);
      part("box",black,0,-.12,-.109,.089,.226,.13,-.15);
      if(length>.5)part("tube",black,0,.127,-.144,.101,.161,.101,Math.PI/2);
    }
    if(fire>.18)part("glow",0xffd074,0,.024,-length-.08,.153*fire,.145*fire,.35*fire);
    pop();
  }
  pop();pop();
  if(chute)canopy(b,color,flight.inflation??1);
}

export function fallen(b,rag,color){
  for(const p of rag.parts){
    const n=p.name;
    const [w,h,d]=n==="head"?[.36,.36,.36]:n==="chest"?[.5,.34,.30]:
      n==="pelvis"||n==="abdomen"?[.36,.258,.278]:n.includes("foot")?[.18,.14,.322]:
      n.includes("hand")?[.16,.16,.16]:n.includes("leg")?[.193,.38,.20]:[.164,.402,.161];
    const q=p.rotation;
    const rx=Math.asin(clamp(2*(q.w*q.x-q.y*q.z),-1,1));
    const ry=Math.atan2(2*(q.w*q.y+q.x*q.z),1-2*(q.x*q.x+q.y*q.y));
    const rz=Math.atan2(2*(q.w*q.z+q.x*q.y),1-2*(q.z*q.z+q.x*q.x));
    b.part(n==="head"?"orb":"box",n==="chest"||n==="head"?color:armor,p.x,p.y,p.z,w,h,d,rx,ry,rz);
  }
}

export function car(b,v,spin,distant=false){
  const {part}=b;
  const truck=v.kind==="offroad", paint=truck?0xe6893b:0x399791;
  part("box",black,0,.48,0,1.87,.36,4.24);
  part("box",paint,0,.834,0,1.994,.47,4.19);
  part("box",0x263e50,0,1.285,.195,1.77,.625,truck?2.45:2.17);
  part("box",paint,0,1.64,.211,1.85,.13,2.38);
  if(distant)return;
  for(const s of [-1,1]){
    part("box",black,s*.879,1.31,.13,.076,.59,.109);
    part("box",black,s*.99,1.215,-.85,.229,.124,.197);
    part("glow",0xfff2c6,s*.672,.896,-2.108,.458,.165,.053);
    part("glow",0xfd4835,s*.736,.827,2.108,.382,.154,.058);
    for(const z of [-1.348,1.348]){
      b.push(s*.925,.436,z,spin);
      part("tube",sole,0,0,0,.88,.37,.88,0,0,Math.PI/2);
      part("tube",metal,s*.19,0,0,.53,.031,.53,0,0,Math.PI/2);
      part("box",black,s*.21,0,0,.017,.089,.45);
      b.pop();
    }
    if(v.nitro?.active)part("glow",0x65eaff,s*.704,.418,2.52,.157,.157,.98);
  }
}

export function drone(b,time){
  b.push(0,.97+Math.sin(time*4)*.068,0);
  b.part("orb",armor,0,0,0,1.24,.806,1.59);
  b.part("box",black,0,.06,0,.86,.296,1.49);
  b.part("glow",0x67f7ff,0,.09,-.75,.587,.067,.042);
  for(const s of [-1,1]){
    b.part("box",0xff9337,s*.48,0,0,.159,.219,1.475);
    for(const z of [-.54,.54]){
      b.part("tube",black,s*.734,.107,z,.472,.205,.472);
      b.part("glow",0x7defff,s*.734,.088,z,.48,.042,.48);
      b.part("box",metal,s*.734,.247,z,.54,.026,.067,0,s*time*28);
    }
  }
  b.pop();
}
