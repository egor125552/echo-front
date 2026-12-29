import * as T from "../../vendor/three.js";

// Periodic, layered value noise. Generate once on scene creation, not per frame.
function noise(n,rand){
  const grid=Float32Array.from({length:n*n},()=>rand()-.5);
  const smooth=t=>t*t*(3-2*t);
  return (u,v)=>{
    const x=u*n,y=v*n,i=Math.floor(x),j=Math.floor(y),a=smooth(x-i),b=smooth(y-j);
    const l=i%n,r=(i+1)%n,t=(j%n)*n,s=((j+1)%n)*n;
    return (grid[t+l]*(1-a)+grid[t+r]*a)*(1-b)+(grid[s+l]*(1-a)+grid[s+r]*a)*b;
  };
}

function tile(size,rand,paint){
  const c=document.createElement("canvas");
  c.width=c.height=size;
  const g=c.getContext("2d"), pixels=g.createImageData(size,size);
  const layers=[4,12,32,96].map(n=>noise(n,rand));
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const u=x/size,v=y/size;
    const value=paint(u,v,layers[0](u,v),layers[1](u,v),layers[2](u,v),layers[3](u,v));
    const i=(y*size+x)*4;
    pixels.data[i]=pixels.data[i+1]=pixels.data[i+2]=value;
    pixels.data[i+3]=255;
  }
  g.putImageData(pixels,0,0);
  const map=new T.CanvasTexture(c);
  map.wrapS=map.wrapT=T.RepeatWrapping;
  map.anisotropy=4;
  return map;
}

export function groundDetail(mat,size,rand,light){
  const map=tile(512,rand,(x,y,a,b,c,d)=>173+72*a+74*b+68*c+58*d+88*(rand()-.5));
  if(light)map.anisotropy=1;
  const g=map.image.getContext("2d");
  // Litter, blades, pebbles and their contact shadows at foot scale.
  for(let i=0;i<17600;i++){
    const x=rand()*512,y=rand()*512,h=1+rand()*7,w=(rand()-.5)*8;
    g.lineWidth=.6+rand()*1.5;
    g.beginPath();g.moveTo(x,y);g.lineTo(x+w,y-h);
    g.strokeStyle=i%2?"#faffd783":"#28372177";g.stroke();
    if(i%11===0){
      g.fillStyle="#44322183";g.fillRect(x,y,h*.6,h*.46);
      g.fillStyle="#f1debd9a";g.fillRect(x,y-1,h*.49,h*.27);
    }
  }
  mat.onBeforeCompile=shader=>{
    shader.uniforms.detail={value:map};
    shader.fragmentShader="uniform sampler2D detail;\n"+shader.fragmentShader.replace("#include <map_fragment>",`
      #include <map_fragment>
      vec2 meters=vMapUv*${size.toFixed(1)};
      vec3 grit=texture2D(detail,meters/5.3).rgb;
      float patches=texture2D(detail,meters.yx/13.7).g;
      float grass=smoothstep(-.02,.04,diffuseColor.g-diffuseColor.r);
      diffuseColor.rgb*=max(vec3(.24),1.0+(grit-.67)*mix(.91,1.53,grass)+(patches-.67)*.81);
      diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.29,.215,.126),grass*smoothstep(.78,.97,patches)*.54);
    `);
  };
  mat.addEventListener("dispose",()=>map.dispose());
}

export function materialDetail(mat,rand){
  const map=tile(256,rand,(x,y,a,b,c,d)=>181+a*39+b*66+c*58+d*56+(rand()-.5)*94);
  map.anisotropy=1;
  // Project along the local face using actual instance dimensions. The pattern
  // stays attached to turning vehicles, sleeves and doors as they move.
  mat.onBeforeCompile=shader=>{
    shader.uniforms.grain={value:map};
    shader.vertexShader="varying vec3 surface;\n"+shader.vertexShader.replace("#include <begin_vertex>",`
      #include <begin_vertex>
      vec3 extent=vec3(length(instanceMatrix[0].xyz),length(instanceMatrix[1].xyz),length(instanceMatrix[2].xyz));
      vec3 point=position*extent;
      vec3 face=abs(normal);
      vec2 plane=face.y>max(face.x,face.z)?point.xz:(face.x>face.z?point.zy:point.xy);
      surface=vec3(plane,max(extent.x,max(extent.y,extent.z)));
    `);
    shader.fragmentShader="uniform sampler2D grain; varying vec3 surface;\n"+shader.fragmentShader.replace("#include <color_fragment>",`
      #include <color_fragment>
      bool cloth=surface.z<.69;
      vec2 uv=surface.xy*(cloth?3.5:.44);
      float n=texture2D(grain,uv).r;
      float grainScale=cloth?1.13:1.55;
      float variation=1.+(n-.71)*grainScale;
      if(surface.z>1.3 && surface.z<35.){
        vec2 joint=abs(fract(surface.xy*vec2(.55,1.1))-.5);
        variation*=.84+.16*smoothstep(.0,.017,min(joint.x,joint.y)+.004*(n-.7));
        variation*=.93+.1*sin(uv.y*8.+n*2.);
      }
      diffuseColor.rgb*=clamp(variation,.33,1.35);
    `);
  };
  mat.addEventListener("dispose",()=>map.dispose());
}

export function cloudMap(rand){
  return tile(256,rand,(u,v,a,b,c,d)=>125+a*155+b*95+c*59+d*37);
}

// A continuous alpine skyline. Each angular sample is shared between bands
// so the ridges meet, with snow confined to the high exposed slopes.
export function ridges(scene,br,rand,light){
  const radius=br?1670:236;
  const pts=[],colors=[],n=light?160:384;
  const weather=noise(18,rand),rocks=noise(73,rand),fine=noise(207,rand);
  const rows=[];
  for(let j=0;j<=10;j++){
    const row=[],k=j/10;
    for(let i=0;i<n;i++){
      const u=i/n,a=u*Math.PI*2;
      const spurs=rocks(u,k*.063), base=weather(u,0);
      const h=.29+base*.32+spurs*.12+.066*fine(u,k*.019);
      const r=radius*(.68+.46*k+.12*spurs+.15*base);
      row.push([Math.sin(a)*r,radius*(k*h-.034),Math.cos(a)*r]);
    }
    rows.push(row);
  }
  function triangle(a,b,c,band){
    const high=(a[1]+b[1]+c[1])/3/radius;
    const color=new T.Color(high>.302+rand()*.035?0xf3efe4:band<4?0x38594b:high>.19?0x777e84:0x566868);
    color.multiplyScalar(.81+.24*rand());
    pts.push(...a,...b,...c);
    for(let i=0;i<3;i++)colors.push(color.r,color.g,color.b);
  }
  for(let j=0;j<10;j++)for(let i=0;i<n;i++){
    const l=rows[j],t=rows[j+1],m=(i+1)%n;
    triangle(l[i],t[i],l[m],j);triangle(t[i],t[m],l[m],j);
  }
  const geo=new T.BufferGeometry();
  geo.setAttribute("position",new T.Float32BufferAttribute(pts,3));
  geo.setAttribute("color",new T.Float32BufferAttribute(colors,3));
  geo.computeVertexNormals();
  scene.add(new T.Mesh(geo,new T.MeshLambertMaterial({vertexColors:true,side:T.DoubleSide})));
}
