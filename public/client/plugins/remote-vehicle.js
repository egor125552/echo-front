export const manifest = {
  id: "remote-vehicle-client",
  requires: ["accessible-menus","spatial-audio-web"],
};

const commands = ["menu","toggle","aim","scan","form","path","bomb","launch","charge","status"];
const sounds = ["drive","deploy","pack","hero","lock","confirm","scan","contact","charge","empty",
  "shot-a","shot-b","lift","slam","ram","launch","jet","blast","chaos","wave"];
const volume = {drive:.19,lock:.53,confirm:.38,scan:.54,contact:.48,jet:.5,blast:.88,
  "shot-a":.54,"shot-b":.54,empty:.6,charge:.57};

export async function setup(ctx) {
  const menus = ctx.services.get("menus");
  const input = ctx.services.get("input");
  const net = ctx.services.get("network");
  const audio = ctx.services.get("audio");
  let remote = null, pending = null, generation = 0;
  const sample = input.sample.bind(input);
  input.sample = () => {
    const base = sample();
    if (!pending) return base;
    const remoteAction = pending;
    pending = null;
    return {...base,remoteAction};
  };
  function send(key) {
    if (menus.open) menus.close({announceClose:false});
    if (!remote || !net.connected) return;
    pending = key;
    ctx.events.emit("input:changed",{reason:"remote:"+key});
  }
  function panel(snapshot) {
    const s = snapshot.remote;
    if (!s) return {id:"remote",title:"Пульт недоступен",items:[{label:"Назад",action:()=>menus.close()}]};
    const off = s.form === "off";
    const labels = [
      off ? "Включить транспорт" : "Сложить транспорт и идти пешком",
      "Сменить режим прицела. Сейчас " + s.aimName,
      s.scan ? "Выключить сканер. Врагов рядом " + s.contacts : "Включить сканер на 90 метров",
      s.form === "hero" ? "Вернуться в транспорт" : "Превратиться в сверхчеловека",
      "Сменить действие на пути. Сейчас " + s.path,
      "Сменить режим бомбы. Сейчас " + s.bombName,
      "Запустить реактивную бомбу. " + s.bombName + (s.readyIn ? ". Через "+s.readyIn+" секунд" : ". Расход 35 процентов"),
      "Использовать подзарядку. В запасе " + s.cells,
      "Озвучить состояние пульта и захват цели",
    ];
    return {id:"remote",title:"Пульт. " + s.formName + ". " + (s.rechargeIn ?
      "Заряд через "+s.rechargeIn+" секунд" : "Заряд "+s.charge+"%"),
      items:[
        ...labels.map((label,i)=>({label,action:()=>send(commands[i+1])})),
        ...(s.scan ? [{label:"Назвать пятерых ближайших врагов и направление",action:()=>send("contacts")}] : []),
      ]};
  }
  const open = menus.registerEquipment("remote",{
    label:"Пульт управления транспортом",visible:snapshot=>Boolean(snapshot?.remote),build:panel,
  });
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Пульт управления транспортом";
  button.hidden = true;
  button.className = "remote-button";
  button.addEventListener("click",open);
  document.querySelector(".touch-menu-actions")?.append(button);
  window.addEventListener("keydown",event => {
    if (!remote || !net.connected || menus.open || event.altKey || event.ctrlKey || event.metaKey ||
        event.shiftKey || !/^Digit[0-9]$/.test(event.code) || event.target?.isContentEditable ||
        event.target?.closest?.("input,textarea,select")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    const command = commands[Number(event.code.at(-1))];
    if (command === "menu") open();
    else send(command);
  },{capture:true});

  const loops = new Map(), buffers = new Map();
  let warming = false;
  function load(cue) {
    if (!sounds.includes(cue)) return Promise.resolve(null);
    if (!buffers.has(cue)) {
      buffers.set(cue,audio.load("/assets/audio/remote/"+cue+".mp3").catch(()=>{
        buffers.delete(cue);
        return null;
      }));
    }
    return buffers.get(cue);
  }
  async function warm() {
    if (warming) return;
    warming = true;
    const epoch = generation;
    for (let i=0;i<sounds.length && epoch===generation;i+=4) await Promise.all(sounds.slice(i,i+4).map(load));
    if (epoch===generation) warming = false;
  }
  async function play(cue,p=null) {
    const epoch = generation;
    const buffer = await load(cue);
    if (!buffer || epoch !== generation || !net.connected) return;
    const gain = volume[cue] ?? .7;
    const centered = !Number.isFinite(p?.x) || (p.entityId === net.playerId &&
      ["deploy","hero","pack","shot-a","shot-b","launch"].includes(cue));
    if (centered) audio.playCenteredBuffer(buffer,{gain,channel:"remote-cue",foreground:true});
    else audio.playSpatialBuffer(buffer,p,{
      radius:p.radius ?? 95, gain, referenceDistance:cue === "blast" ? 29 : cue === "contact" ? 12 : 7,
      rolloffFactor:cue === "blast" ? .19 : .38, occlusion:p.occlusion ?? 0,
      distanceScale:cue === "contact" ? .24 : p.zoom ?? 1,channel:"remote-cue",
    });
  }
  function follow(key,cue,source,rate,gain) {
    const own = cue === "drive" && source.id === net.playerId;
    const current = loops.get(key);
    if (current) {
      current.position = source;
      current.rate = rate;
      current.gain = gain;
      current.handle?.update?.(source);
      if (current.handle && current.lastRate !== rate) {
        current.handle.setPlaybackRate?.(rate,.08);
        current.lastRate = rate;
      }
      current.handle?.setGain?.(gain,.1);
      return;
    }
    const entry = {position:source,rate,gain};
    loops.set(key,entry);
    load(cue).then(buffer=>{
      if (loops.get(key)!==entry) return;
      if (!buffer || !net.connected) { loops.delete(key); return; }
      const opt = {loop:true, gain:entry.gain, playbackRate:entry.rate, channel:"remote-loop",
        radius:cue==="drive" ? 80 : 180, referenceDistance:8, rolloffFactor:.38};
      entry.handle = own ? audio.playCenteredBuffer(buffer,opt) : audio.playSpatialBuffer(buffer,entry.position,opt);
      entry.lastRate = entry.rate;
      if (!entry.handle) loops.delete(key);
    });
  }
  function stop() {
    generation++;
    warming = false;
    remote = pending = null;
    button.hidden = true;
    loops.clear();
    audio.stopChannel("remote-loop");
    audio.stopChannel("remote-cue");
    if (menus.screen === "remote") menus.close({announceClose:false});
  }
  ctx.events.on("network:disconnected",stop);
  ctx.events.on("game:event",packet => {
    const p = packet.payload ?? {};
    if (packet.event === "special:remote-cue" && p.entityId === net.playerId) void play(p.cue,p);
    if (packet.event === "sound:spatial" && p.key?.startsWith("remote.")) void play(p.key.slice(7),p);
    if (packet.event === "battle-royale:ended") stop();
  });
  ctx.events.on("game:snapshot:raw",snap => {
    if (!net.connected) return;
    remote = snap.remote ?? null;
    if (button.hidden !== !remote) button.hidden = !remote;
    if (!remote && menus.screen === "remote") menus.close({announceClose:false});
    if ((snap.shop?.nearbyShop || remote) && buffers.size < sounds.length) void warm();
    const live = new Set();
    for (const drive of snap.drives ?? []) {
      if (drive.form !== "vehicle") continue;
      const key = "motor:"+drive.id;
      const load = Math.min(1,drive.speed/18);
      live.add(key);
      follow(key,"drive",drive,.78+load*.66,.105+load*.12);
    }
    for (const jet of snap.jets ?? []) {
      live.add(jet.id);
      follow(jet.id,"jet",jet,1.08,.56);
    }
    for (const [key,entry] of loops) if (!live.has(key)) {
      if (entry.handle?.fadeOut) entry.handle.fadeOut(.09);
      else entry.handle?.stop();
      loops.delete(key);
    }
  });
}
