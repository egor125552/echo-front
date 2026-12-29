// Adapt pixel work to measured frame time. Never reduce simulation or audio rates.
export function graphicsBudget(mobile,software){
  const scales=software?[.52,.43]:mobile?[1,.84,.69,.56]:[1.26,1,.8,.66,.54];
  let level=0,pressure=0,steady=0,prev=0;
  return {
    get light(){return mobile||software||level>0;},
    get scale(){return scales[level];},
    get pixelLimit(){return software?190000:mobile?860000:1730000;},
    interval(){return mobile||software||level>0?30:14;},
    update(now){
      const elapsed=now-prev;
      prev=now;
      // Do not mistake menu time, focus changes or the initial shader build for slow frames.
      if(elapsed>600||elapsed<=0)return false;
      pressure=elapsed>46?pressure+1:Math.max(0,pressure-1);
      steady=elapsed<37?steady+1:0;
      if(pressure>=7 && level<scales.length-1)level++;
      else if(steady>=180 && level>0)level--;
      else return false;
      pressure=steady=0;
      return true;
    }
  };
}
