import * as T from "../../vendor/three.js";
import {seed,tau} from "./models.js";

// Painted terrain atlas. Roads and markings are flush with the physics ground.
function landscape(br,size){
  const rnd=seed(356), c=document.createElement("canvas");
  c.width=c.height=2048;
  const g=c.getContext("2d");
  g.fillStyle="#98a96a";g.fillRect(0,0,2048,2048);
  for(let i=0;i<20000;i++){
    const r=2+Math.pow(rnd(),6)*125;
    g.fillStyle=["#385e5044","#b5bc6644","#d7c17f44","#51776248","#65885552"][i%5];
    g.beginPath();g.ellipse(rnd()*2048,rnd()*2048,r,r*.49,rnd()*1.8,0,tau);g.fill();
  }
  g.translate(1024,1024);g.scale(2048/size,2048/size);
  function stroke(points,width,color){
    g.beginPath();g.lineWidth=width;g.strokeStyle=color;
    for(const [x,z] of points)g.lineTo(x,z);g.stroke();
  }
  g.lineJoin="round";
  if(br){
    g.fillStyle="#dcc18b";g.fillRect(-235,90,90,100);
    g.fillStyle="#959a8d";g.fillRect(38,-20,44,40);
    for(const line of [
      [[-954,798],[-375,212],[-145,120],[12,-12],[108,-32],[144,-160],[95,-300],[164,-774]],
      [[-720,-490],[-223,-147],[-85,-75],[12,-12],[96,12],[112,99],[212,175],[870,302]],
      [[-145,120],[-202,23],[-158,-50],[-85,-75],[30,-170],[144,-160]],
      [[96,12],[70,72],[112,99],[134,150],[135,302],[37,912]]]){
      stroke(line,12,"#968760");stroke(line,9,"#d1b782");stroke(line,5,"#bca87c");
    }
  }else{
    for(const z of [-20,20]){
      stroke([[-50,z],[50,z]],10,"#ac996d");stroke([[-50,z],[50,z]],7,"#c4ae7f");
      for(const s of [-1,1])stroke([[-50,z+s*1.35],[50,z+s*1.35]],.5,"#987e5e88");
    }
    g.lineWidth=.135;g.strokeStyle="#f2dfa6";
    g.strokeRect(-42,-33,84,66);g.beginPath();g.arc(0,0,9,0,tau);g.stroke();
    g.setLineDash([1,1]);stroke([[0,-46],[0,46]],.25,"#fff2bf");
    for(const s of [-1,1]){
      g.fillStyle=s<0?"#468e93":"#d4774c";
      for(let j=-3;j<=3;j++)g.fillRect(40*s-1,j*9-1,2,2);
    }
  }
  g.resetTransform();
  const data=g.getImageData(0,0,2048,2048);
  for(let i=0;i<data.data.length;i+=4){
    const l=(rnd()-.5)*27;
    for(let n=i;n<i+3;n++)data.data[n]+=l;
  }
  g.putImageData(data,0,0);
  const texture=new T.CanvasTexture(c);
  texture.colorSpace=T.SRGBColorSpace;
  texture.anisotropy=4;
  return texture;
}

export function terrain(scene,models,br,layout,light){
  const edge=br?1000:50, size=2*edge+8;
  const floor=new T.Mesh(new T.PlaneGeometry(size,size),
    new T.MeshLambertMaterial({map:landscape(br,size)}));
  if(br){
    // Fine-grained detail at foot scale, without an enormous world texture.
    const micro=document.createElement("canvas");
    micro.width=micro.height=256;
    const g=micro.getContext("2d"),random=seed(223);
    g.fillStyle="#e1e1e1";g.fillRect(0,0,256,256);
    for(let i=0;i<16500;i++){
      const n=125+Math.floor(random()*131);
      g.fillStyle="rgb("+n+","+n+","+n+")";
      g.fillRect(random()*256,random()*256,1+random()*2,1.3);
    }
    const detail=new T.CanvasTexture(micro);
    detail.wrapS=detail.wrapT=T.RepeatWrapping;
    detail.repeat.set(size/9,size/9);
    detail.anisotropy=4;
    floor.material.aoMap=detail;
    floor.material.aoMapIntensity=.86;
  }
  floor.rotation.x=-Math.PI/2;floor.receiveShadow=true;scene.add(floor);
  const sky=new T.Mesh(new T.SphereGeometry(2900,32,18),new T.ShaderMaterial({
    side:T.BackSide,depthWrite:false,
    vertexShader:`varying vec3 dir;
    void main(){dir=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
    fragmentShader:`varying vec3 dir;
    void main(){
      vec3 n=normalize(dir);
      float sun=max(dot(n,normalize(vec3(-.6,.38,-.72))),0.);
      vec3 col=mix(vec3(.94,.81,.62),vec3(.11,.49,.82),smoothstep(-.04,.43,n.y));
      col=mix(col,vec3(.035,.18,.45),smoothstep(.38,1.,n.y));
      col+=vec3(1.,.75,.34)*(pow(sun,18.)*.56+smoothstep(.998,.9989,sun)*1.6);
      gl_FragColor=vec4(col,1.);
      #include <colorspace_fragment>
    }`
  }));
  sky.renderOrder=-2;scene.add(sky);
  const rnd=seed(646), scenery=models.batch(), buildings=models.batch(), grass=models.batch();
  const {part,push,pop}=scenery;
  function pine(x,z,h){
    part("tube",0x634f3d,x,h*.23,z,h*.069,h*.5,h*.07);
    for(let i=0;i<3;i++)part("peak",[0x204d49,0x356454,0x467658][i],x,h*(.42+.167*i),z,h*(.43-.066*i),h*.51,h*(.43-.066*i),0,rnd()*5);
  }
  for(let i=0;i<64;i++){
    const a=tau*(i+rnd())/64,r=(br?1610:202)+rnd()*(br?320:100),h=r*(.19+rnd()*.36);
    const x=Math.sin(a)*r,z=Math.cos(a)*r;
    const c=[0x526581,0x728198,0x537483,0x7d8c86][i%4];
    const turn=rnd();
    part("peak",c,x,h*.24,z,r*.84,h,r*.73,0,turn);
    if(h>r*.38)part("peak",0xe7e2d5,x,h*.652,z,r*.152,h*.18,r*.132,0,turn);
  }
  for(let k=0;k<4;k++){
    push(0,0,0,0,k*Math.PI/2);
    const n=light?(br?47:38):(br?180:90);
    for(let i=0;i<n;i++)pine((rnd()-.5)*edge*2.7,-edge-4-rnd()*(br?145:34),5+rnd()*(br?38:14));
    const units=br?80:20,w=edge*2/units;
    for(let i=0;i<units;i++){
      const x=-edge+(i+.5)*w;
      part("box",i%2?0x63767b:0x768584,x,1.16,-edge,w-.035,2.32,br?2:1);
      part("box",0x37484e,x,2.28,-edge,w,.17,br?2.04:1.04);
      part("box",k%2?0xe37b42:0xe9b24d,x,1.84,-edge,w-.09,.25,br?2.06:1.06);
      if(!br && i%5===1){
        part("box",0x33424c,x,4.76,-edge-2.6,.44,9.55,.44);
        part("box",0x2a3640,x,9.5,-edge-2.66,3.8,1.36,.3);
        for(let l=-2;l<=2;l++)part("glow",0xffedb5,x+l*.696,9.5,-edge-2.48,.55,.932,.07);
        part("box",i%2?0x007e88:0xee603d,x,5.75,-edge-2.39,1.48,4.23,.09);
        part("box",0xffedc4,x,6.45,-edge-2.32,1.51,.274,.07);
      }
    }
    pop();
  }
  scenery.finish();
  let gx,gz;
  function meadow(p){
    if(p.y>28||p.y<-.5){grass.clear();grass.finish();gx=undefined;return;}
    const X=Math.floor(p.x/12),Z=Math.floor(p.z/12);
    if(X===gx&&Z===gz)return;
    gx=X;gz=Z;grass.clear();
    if(br){
      // Low scrub is decorative, never a new wall or hiding place.
      for(let x=X-7;x<=X+7;x++)for(let z=Z-7;z<=Z+7;z++){
        const rand=seed(x*912495+z*3664933);
        if(rand()<.4)continue;
        const u=(x+rand())*12,w=(z+rand())*12;
        if((u>=36&&u<84&&Math.abs(w)<22)||bounds.some(o=>o.containsPoint({x:u,y:1,z:w})))continue;
        const r=.55+rand()*1.28;
        grass.part("blob",0x41593d,u,.02,w,2*r,1,r*1.35);
        for(let i=-2;i<=2;i+=light?2:1){
          const h=.34+.59*rand();
          grass.part("orb",[0x527542,0x84934a,0x3e7356,0x527448,0x77944b][i+2],
            u+i*r*.355,.08,w+Math.sin(i)*.314,r*.779,h*1.5,r*.867,0,rand()*3);
        }
      }
    }
    for(let x=X-2;x<=X+2;x++)for(let z=Z-2;z<=Z+2;z++){
      const rand=seed(x*941+z*789113);
      for(let i=0;i<(light?12:39);i++){
        const px=(x+rand())*12,pz=(z+rand())*12;
        if(!br && Math.abs(Math.abs(pz)-20)<4.8)continue;
        if(br && ((px>38 && px<82 && Math.abs(pz)<20)||bounds.some(o=>o.containsPoint({x:px,y:1,z:pz}))))continue;
        const h=.055+rand()*.16;
        const c=[0x577543,0x9dab51,0xc3b866,0x7f954b][i%4];
        grass.part("peak",c,px,h*.4,pz,.106,h,.085,.38,rand()*3,.37);
        grass.part("peak",c,px-.089,h*.35,pz,.085,h*.84,.085,0,rand()*3,-.48);
        if(i%11===0)grass.part("orb",i%2?0xf9df8a:0xf9eacb,px,h,pz,.087,.063,.078);
      }
    }
    grass.finish();
  }
  const walls=[],bounds=[],groupBoxes=new Map();
  const obstructions=[];
  const ray=new T.Ray(),hit=new T.Vector3(),pad=new T.Vector3(.13,.13,.13);
  function wall(x,y,z,a,h,d){
    const box=new T.Box3(new T.Vector3(x-a,y-h,z-d),new T.Vector3(x+a,y+h,z+d));
    walls.push(box.expandByVector(pad));
  }
  for(const [,group,, ,x,y,z,a,h,d] of layout){
    const box=groupBoxes.get(group)??new T.Box3();
    box.expandByPoint(new T.Vector3(x-a,y-h,z-d));box.expandByPoint(new T.Vector3(x+a,y+h,z+d));
    groupBoxes.set(group,box);
  }
  bounds.push(...groupBoxes.values());
  const paving=models.batch();
  for(const [name,box] of groupBoxes){
    if(name==="underground")continue;
    const c=box.getCenter(new T.Vector3()),size=box.getSize(new T.Vector3());
    const industrial=name==="warehouse";
    paving.part("box",industrial?0x919999:0xb3916c,c.x,-.036,c.z,size.x,.09,size.z);
    const step=industrial?3:1.75;
    for(let x=box.min.x+step;x<box.max.x;x+=step)
      paving.part("box",industrial?0x747f84:0x9b7856,x,.009,c.z,.036,.007,size.z);
    if(industrial){
      for(const sign of [-1,1]){
        paving.part("box",0xf4c654,c.x,.015,c.z+sign*3.4,size.x,.008,.157);
        for(let x=box.min.x+1;x<box.max.x;x+=2)
          paving.part("box",0xe6e1bb,x,.018,c.z+sign*3.69,1.3,.01,.095);
      }
    }
  }
  paving.finish();
  let revision,doors;
  function rebuild(s){
    const open=s.openDoors??[];
    if(revision===s.revision && doors===open.join())return;
    doors=open.join();revision=s.revision;walls.length=0;buildings.clear();
    const changes=new Map((s.parts??[]).map(d=>[d.id,d]));
    const draw=buildings.part;
    for(const [id,group,type,m,x,y,z,a,h,d,extra] of layout){
      const damage=changes.get(id);
      if(damage?.state==="broken" || (type==="door" && open.includes(extra)))continue;
      const stone=group==="warehouse"?0xd4cabe:group==="residence"?0xe0b68a:0xc2c3b4;
      const paint=group==="warehouse"?0x277780:0xa54d34;
      const c=type==="door"?paint:m==="wood"?0xb38054:m==="metal"?0x617079:stone;
      if(type==="stair"){
        const dir=extra==="west"?-1:1;
        for(let i=0;i<16;i++){
          const px=x+dir*((i+.5)*a/8-a),py=y-h+h*(i+1)/8;
          draw("box",0x52646b,px,py-.085,z,a/8+.01,.17,d*2);
          draw("box",0xeab45a,px-dir*a/16,py,z,.054,.03,d*2);
          wall(px,py-.085,z,a/16,.085,d);
        }
        continue;
      }
      const spans=damage?.spans?.length?damage.spans:[[x,y,z,a,h,d]];
      for(const [u,v,w,A,H,D] of spans){
        wall(u,v,w,A,H,D);
        draw(type==="window"?"glass":"box",type==="window"?0x52cbe9:c,u,v,w,A*2,H*2,D*2);
      }
      if(damage?.spans?.length)continue;
      if(type==="floor")continue;
      if(type==="window"){
        for(const sy of [-1,1])draw("box",0x334955,x,y+sy*h,z,2*a+.036,.055,2*d+.036);
        draw("box",0x466573,x,y,z,a>d?.047:a*2+.013,h*2,a>d?d*2+.013:.047);
      }else if(type==="door"){
        for(const sy of [-1,1])draw("box",0x233d46,x,y+sy*h*.74,z,2*a+.018,.136,2*d+.018);
        draw("box",0xf4c562,x+(a>d?a*.7:0),y-.07,z+(a>d?0:d*.7),a>d?.09:a*2+.18,.29,a>d?d*2+.18:.09);
      }else if(h>.27){
        draw("box",paint,x,y-h+.113,z,2*a+.016,.219,2*d+.016);
        if(h>1)draw("box",0x485e65,x,y+h-.076,z,2*a+.015,.15,2*d+.015);
      }
    }
    for(const s of [-1,1]){
      wall(s*edge,1.15,0,br?1:.5,1.15,edge);
      wall(0,1.15,s*edge,edge,1.15,br?1:.5);
    }
    buildings.finish();
  }
  function trace(origin,dir,range){
    ray.set(origin,dir);
    for(const box of walls){
      if(ray.intersectBox(box,hit))range=Math.min(range,hit.distanceTo(origin));
    }
    for(const box of obstructions){
      if(!box.containsPoint(origin) && ray.intersectBox(box,hit))range=Math.min(range,hit.distanceTo(origin));
    }
    return range;
  }
  return {trace,update(p,s){
    obstructions.length=0;
    for(const shop of s.shops??[]){
      const {x,y,z}=shop;
      obstructions.push(new T.Box3(new T.Vector3(x-1,y,z-.66),new T.Vector3(x+1,y+2.55,z+.66)));
    }
    for(const car of s.vehicles??[]){
      const {x,y,z}=car;
      if(Math.hypot(p.x-x,p.z-z)>16)continue;
      obstructions.push(new T.Box3(new T.Vector3(x-1.42,y-.9,z-1.42),new T.Vector3(x+1.42,y+1.2,z+1.42)));
    }
    sky.position.copy(p);floor.visible=true;
    rebuild(s.destruction??{});meadow(p);
  }};
}
