// The 3D office on real data (M6). Everything shown comes from the company
// server: /state for what is true now, /stream for what just happened. The
// CEO's buttons call the server's API; this page never changes state itself.
// Agent-written text is untrusted: it is always escaped before it is shown.
import { buildModel, formatCost, toastFor } from './office-state.js';
import { api, AuthError, connect, token } from './api.js';

const $ = (s) => document.querySelector(s);
const THREE = window.THREE;
const webgl = (() => { try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch { return false; } })();
if (!THREE || !THREE.OrbitControls || !webgl) {
  $('#fail').style.display = 'flex';
  $('#login').hidden = true;
  throw new Error(webgl ? 'Three.js did not load' : 'WebGL is not available');
}

/* ---------- helpers ---------- */
const rand = (a,b) => a + Math.random()*(b-a);
const pick = arr => arr[Math.floor(Math.random()*arr.length)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function setHTML(el, html){ if (el._h !== html){ el._h = html; el.innerHTML = html; return true; } return false; }
function lerpAngle(a,b,t){ let d = ((b - a + Math.PI) % (Math.PI*2) + Math.PI*2) % (Math.PI*2) - Math.PI; return a + d*t; }
const initials = n => String(n || '?').slice(0,1).toUpperCase();
const kTok = n => n >= 1e6 ? (n/1e6).toFixed(2) + 'M' : n >= 1000 ? Math.round(n/100)/10 + 'k' : String(n);

/* ---------- data ---------- */
const DEPTS = {
  exec:{name:'Executive',color:'#8B5CF6'}, eng:{name:'Engineering',color:'#4F6BF5'},
  mkt:{name:'Marketing',color:'#E2489A'}, sales:{name:'Sales',color:'#F08A0C'},
  sup:{name:'Support',color:'#10A57A'}, lib:{name:'Knowledge & Review',color:'#0EA5E9'}
};
/** Colours of the status light; labels come from the view model. */
const STATE = {
  working:{c:'#16A34A'}, thinking:{c:'#D97706'}, waiting:{c:'#64748B'}, blocked:{c:'#E11D48'},
  walking:{c:'#2563EB'}, meeting:{c:'#7C3AED'}, idle:{c:'#9CA3AF'}, paused:{c:'#4B5563'}, benched:{c:'#B42318'}
};

const ZONES = {
  eng:  {label:'Engineering', x0:-19,x1:-7, z0:-13,z1:-3, side:'n', tint:'#E5EAFF'},
  mkt:  {label:'Marketing',   x0:-6, x1:5,  z0:-13,z1:-3, side:'n', tint:'#FCE6F2'},
  meet: {label:'Meeting Room',x0:6,  x1:19, z0:-13,z1:-3, side:'n', tint:'#EEE9FC', glass:true},
  sales:{label:'Sales',       x0:-19,x1:-9, z0:3,  z1:13, side:'s', tint:'#FFF0DA'},
  sup:  {label:'Support',     x0:-8, x1:2,  z0:3,  z1:13, side:'s', tint:'#DBF4EA'},
  lib:  {label:'Library',     x0:3,  x1:10, z0:3,  z1:13, side:'s', tint:'#DCF0FA'},
  exec: {label:'CEO Office',  x0:11, x1:19, z0:3,  z1:13, side:'s', tint:'#F0EAFE', glass:true}
};
for (const k in ZONES){ const z = ZONES[k]; z.id = k; z.cx = (z.x0+z.x1)/2; z.cz = (z.z0+z.z1)/2;
  z.doorZ = z.side==='n' ? z.z1 : z.z0; z.inZ = z.side==='n' ? z.z1-1.2 : z.z0+1.2; }
function zoneAt(x,z){ for (const k in ZONES){ const q = ZONES[k]; if (x>q.x0-0.2 && x<q.x1+0.2 && z>q.z0-0.2 && z<q.z1+0.2) return q; } return null; }

/* ---------- three setup ---------- */
const renderer = new THREE.WebGLRenderer({antialias:true});
renderer.setPixelRatio(Math.min(window.devicePixelRatio||1, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
$('#scene').appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color('#E9ECF1');
scene.fog = new THREE.Fog('#E9ECF1', 80, 150);

const camera = new THREE.PerspectiveCamera(30, innerWidth/innerHeight, 0.5, 300);
camera.position.set(23, 40, 46);
const controls = new THREE.OrbitControls(camera, renderer.domElement);
controls.target.set(-3, 0, 1);
controls.enableDamping = true; controls.dampingFactor = 0.08;
controls.maxPolarAngle = 1.22; controls.minPolarAngle = 0.3;
controls.minDistance = 12; controls.maxDistance = 100;
controls.screenSpacePanning = false;

scene.add(new THREE.HemisphereLight(0xffffff, 0xd8d0c2, 0.78));
const sun = new THREE.DirectionalLight(0xffffff, 0.72);
sun.position.set(16, 34, 18); sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, {left:-30,right:30,top:24,bottom:-24,near:1,far:100});
sun.shadow.bias = -0.0006;
scene.add(sun);

const matCache = {};
function mat(color, opts){ const key = color + (opts ? JSON.stringify(opts) : '');
  if (!matCache[key]) matCache[key] = new THREE.MeshStandardMaterial(Object.assign({color, roughness:0.85, metalness:0}, opts||{}));
  return matCache[key]; }
function mesh(geo, material, x, y, z, parent){ const m = new THREE.Mesh(geo, material); m.position.set(x||0, y||0, z||0); m.castShadow = true; m.receiveShadow = true; (parent||scene).add(m); return m; }
function box(w,h,d,color,x,y,z,parent,opts){ return mesh(new THREE.BoxGeometry(w,h,d), mat(color,opts), x,y,z, parent); }

/* ---------- building ---------- */
const ground = new THREE.Mesh(new THREE.PlaneGeometry(400,400), mat('#DCE0E7'));
ground.rotation.x = -Math.PI/2; ground.position.y = -0.41; ground.receiveShadow = true; scene.add(ground);
box(42, 0.4, 30, '#F7F6F3', 0, -0.2, 0);
// corridor
const corr = new THREE.Mesh(new THREE.PlaneGeometry(42, 5.4), mat('#EFECE6'));
corr.rotation.x = -Math.PI/2; corr.position.set(0, 0.005, 0); corr.receiveShadow = true; scene.add(corr);
// zone floors
for (const k in ZONES){ const z = ZONES[k];
  const f = new THREE.Mesh(new THREE.PlaneGeometry(z.x1-z.x0, z.z1-z.z0), mat(z.tint));
  f.rotation.x = -Math.PI/2; f.position.set(z.cx, 0.01, z.cz); f.receiveShadow = true; scene.add(f); }
// outer walls: north + west, with windows
box(42, 3.2, 0.3, '#E2DED6', 0, 1.6, -14.85);
box(0.3, 3.2, 30, '#E2DED6', -20.85, 1.6, 0);
for (let x = -18; x <= 18; x += 4.5){ box(3.4, 1.5, 0.06, '#BFDDF0', x, 1.9, -14.68, null, {roughness:0.15}); }
// lift on west wall
box(0.12, 2.5, 2.4, '#B8BEC8', -20.66, 1.25, 0, null, {metalness:0.5, roughness:0.35});
box(0.13, 2.5, 0.04, '#8C939E', -20.65, 1.25, 0);
box(0.14, 0.2, 2.8, '#6B7280', -20.65, 2.6, 0);
const liftLight = box(0.15, 0.1, 0.4, '#22C55E', -20.64, 2.85, 0, null, {emissive:'#22C55E', emissiveIntensity:0.8});

function buildWalls(z){
  const t = 0.12, h = z.glass ? 2.1 : 0.55;
  const back = z.side==='n' ? z.z0 : z.z1, door = z.doorZ;
  const segs = [[z.x0,back,z.x1,back],[z.x0,z.z0,z.x0,z.z1],[z.x1,z.z0,z.x1,z.z1],[z.x0,door,z.cx-1.4,door],[z.cx+1.4,door,z.x1,door]];
  for (const s of segs){
    const horiz = s[1] === s[3], len = Math.hypot(s[2]-s[0], s[3]-s[1]), cx = (s[0]+s[2])/2, cz = (s[1]+s[3])/2;
    const W = horiz ? len : t, D = horiz ? t : len;
    if (z.glass){
      box(W, 0.12, D, '#CBC6BE', cx, 0.06, cz);
      const g = box(horiz?len:0.05, h, horiz?0.05:len, '#BFE3F5', cx, h/2, cz, null, {transparent:true, opacity:0.2, roughness:0.1, depthWrite:false});
      g.castShadow = false;
      box(W, 0.07, D, '#98A1AD', cx, h, cz);
    } else {
      box(W, h, D, '#FFFFFF', cx, h/2, cz);
    }
  }
}
for (const k in ZONES) buildWalls(ZONES[k]);

function chair(parent, color){
  box(0.62,0.08,0.62,color,0,0.5,0,parent);
  box(0.62,0.62,0.08,color,0,0.84,-0.32,parent);
  box(0.08,0.45,0.08,'#6B7280',0,0.26,0,parent);
  box(0.5,0.05,0.08,'#6B7280',0,0.04,0,parent); box(0.08,0.05,0.5,'#6B7280',0,0.04,0,parent);
}
const slots = [];
// A workstation: chair at (x,z). Agent faces local +z; desk sits in front.
function workstation(zoneId, x, z, rot, opts){
  opts = opts || {};
  const g = new THREE.Group(); g.position.set(x, 0, z); g.rotation.y = rot; scene.add(g);
  const dw = opts.wide ? 2.6 : 1.9;
  box(dw, 0.08, 1.0, opts.wood || '#E6D9C3', 0, 0.78, 1.0, g);
  box(0.07, 0.74, 0.9, '#B7B2AA', -dw/2+0.1, 0.37, 1.0, g); box(0.07, 0.74, 0.9, '#B7B2AA', dw/2-0.1, 0.37, 1.0, g);
  box(0.6, 0.03, 0.2, '#D1D5DB', 0, 0.835, 0.72, g);
  box(0.08, 0.28, 0.08, '#3A3F4A', 0, 0.96, 1.28, g);
  box(1.0, 0.6, 0.05, '#262A33', 0, 1.36, 1.28, g);
  const sm = new THREE.MeshStandardMaterial({color:'#1B2130', emissive:'#1B2130', emissiveIntensity:0.6, roughness:0.4});
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.5), sm);
  screen.position.set(0, 1.36, 1.25); screen.rotation.y = Math.PI; g.add(screen);
  // mug / plant detail
  if (Math.random() < 0.6) box(0.1, 0.12, 0.1, pick(['#F97316','#3B82F6','#FAFAFA','#10B981']), dw/2-0.35, 0.88, 0.75, g);
  const cg = new THREE.Group(); g.add(cg); chair(cg, opts.chair || '#2F333B');
  const zn = ZONES[zoneId];
  const slot = {zone:zoneId, x, z, rot, screen, occupied:null, approach: Math.abs(x - zn.cx) > 0.3 ? [[zn.cx, z]] : []};
  if (!opts.noSlot) slots.push(slot);
  return slot;
}
// Department desks
[['eng',[-15.5,-10.5],[-9.5,-5.5],Math.PI],['mkt',[-3,2],[-9.5,-5.5],Math.PI],
 ['sales',[-16.5,-11.5],[5.5,9.5],0],['sup',[-5.5,-0.5],[5.5,9.5],0]].forEach(([zid,xs,zs,rot]) => {
  for (const z of zs) for (const x of xs) workstation(zid, x, z, rot);
});
workstation('lib', 5, 7.2, 0);
workstation('lib', 8.4, 7.2, 0);
const avaSlot = workstation('exec', 13, 6.2, 0);
// CEO (you) desk
workstation('exec', 16.5, 9, 0, {wide:true, wood:'#C8A67A', chair:'#C08A2D', noSlot:true});
{ const c = document.createElement('canvas'); c.width = 256; c.height = 64; const x = c.getContext('2d');
  x.fillStyle = '#15171C'; x.fillRect(0,0,256,64); x.fillStyle = '#F5C451'; x.font = 'bold 34px sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText('YOU · CEO', 128, 34);
  const p = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.22), new THREE.MeshBasicMaterial({map:new THREE.CanvasTexture(c)}));
  p.position.set(16.5, 0.95, 9.52); p.rotation.x = -0.35; scene.add(p); }
// CEO sofa
box(2.6, 0.45, 0.9, '#A78BFA', 17.3, 0.3, 4.4); box(2.6, 0.5, 0.2, '#8B5CF6', 17.3, 0.7, 4.0);

// Meeting room
box(6, 0.1, 2.2, '#E9E1D4', 12.5, 0.78, -8);
box(0.3, 0.74, 1.2, '#B7B2AA', 10.5, 0.37, -8); box(0.3, 0.74, 1.2, '#B7B2AA', 14.5, 0.37, -8);
const SEATS = [
  {x:10.5,z:-6.35,rot:Math.PI,approach:[[10.5,-4.8]]},{x:12.5,z:-6.35,rot:Math.PI,approach:[[12.5,-4.8]]},{x:14.5,z:-6.35,rot:Math.PI,approach:[[14.5,-4.8]]},
  {x:10.5,z:-9.65,rot:0,approach:[[7.6,-4.8],[7.6,-9.65]]},{x:12.5,z:-9.65,rot:0,approach:[[7.6,-4.8],[7.6,-9.65]]},{x:14.5,z:-9.65,rot:0,approach:[[17.4,-4.8],[17.4,-9.65]]},
  {x:8.6,z:-8,rot:Math.PI/2,approach:[[8.6,-4.8]]},{x:16.4,z:-8,rot:-Math.PI/2,approach:[[16.4,-4.8]]}
].map(s => Object.assign(s, {zone:'meet'}));
SEATS.forEach(s => { const g = new THREE.Group(); g.position.set(s.x, 0, s.z); g.rotation.y = s.rot; scene.add(g); chair(g, '#5B5F6A'); });
// meeting screen (canvas texture)
const scv = document.createElement('canvas'); scv.width = 1024; scv.height = 440;
const sctx = scv.getContext('2d'); const stex = new THREE.CanvasTexture(scv);
box(6.3, 2.9, 0.1, '#1F2229', 12.5, 1.95, -12.8);
const scr = new THREE.Mesh(new THREE.PlaneGeometry(6, 2.6), new THREE.MeshBasicMaterial({map:stex}));
scr.position.set(12.5, 1.95, -12.74); scene.add(scr);
box(0.15, 0.6, 0.15, '#1F2229', 12.5, 0.3, -12.8);
function wrap(ctx, text, maxW){ const words = text.split(' '); const lines = []; let line = '';
  for (const w of words){ const t = line ? line + ' ' + w : w; if (ctx.measureText(t).width > maxW && line){ lines.push(line); line = w; } else line = t; }
  if (line) lines.push(line); return lines; }
function drawScreen(goal){
  const c = sctx; c.fillStyle = '#12141B'; c.fillRect(0,0,1024,440);
  c.fillStyle = '#7C3AED'; c.fillRect(0,0,1024,8);
  c.textBaseline = 'top';
  if (!goal){ c.fillStyle = '#6B7280'; c.font = '600 30px ui-rounded, -apple-system, system-ui, sans-serif'; c.fillText('MEETING ROOM', 56, 60);
    c.fillStyle = '#E5E7EB'; c.font = '700 54px ui-rounded, -apple-system, system-ui, sans-serif'; c.fillText('Free — no meeting', 56, 110);
    c.fillStyle = '#9CA3AF'; c.font = '28px -apple-system, system-ui, sans-serif'; c.fillText('Give the company a goal: the team gathers here when a plan is accepted.', 56, 200); stex.needsUpdate = true; return; }
  c.fillStyle = '#A78BFA'; c.font = '600 28px ui-rounded, -apple-system, system-ui, sans-serif'; c.fillText('KICKOFF', 56, 44);
  c.fillStyle = '#FFFFFF'; c.font = '700 46px ui-rounded, -apple-system, system-ui, sans-serif';
  wrap(c, goal.text, 900).slice(0,2).forEach((l,i) => c.fillText(l, 56, 84 + i*54));
  c.font = '26px -apple-system, system-ui, sans-serif';
  goal.tasks.slice(0,4).forEach((t,i) => { const y = 214 + i*48;
    c.fillStyle = DEPTS[t.dept] ? DEPTS[t.dept].color : '#9CA3AF'; c.fillRect(56, y+6, 14, 14);
    c.fillStyle = '#E5E7EB'; c.fillText(wrap(c, t.title, 760)[0] || '', 86, y); c.fillStyle = '#9CA3AF'; c.textAlign = 'right'; c.fillText(t.ownerName, 968, y); c.textAlign = 'left'; });
  stex.needsUpdate = true;
}
drawScreen(null);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => drawScreen(meeting ? meeting.goal : null));

// Library shelves
for (let i = 0; i < 5; i++){ const x = 3.9 + i*1.32; box(1.2, 2.3, 0.45, '#C9B596', x, 1.15, 12.5);
  for (let r = 0; r < 4; r++){ let bx = x - 0.5; while (bx < x + 0.48){ const w = rand(0.06, 0.13), hh = rand(0.3, 0.42);
      box(w, hh, 0.32, pick(['#4F6BF5','#E2489A','#F08A0C','#10A57A','#0EA5E9','#374151','#F5F0E6']), bx + w/2, 0.2 + r*0.55 + hh/2, 12.42); bx += w + 0.015; } } }
// plants
function plant(x,z,s){ s = s||1; box(0.5*s,0.5*s,0.5*s,'#E7E2D8',x,0.25*s,z);
  const l = mesh(new THREE.IcosahedronGeometry(0.55*s,0), mat('#4C9A5B',{flatShading:true}), x, 0.95*s, z); l.scale.y = 1.3;
  mesh(new THREE.IcosahedronGeometry(0.38*s,0), mat('#5DB06D',{flatShading:true}), x+0.2*s, 1.45*s, z-0.1*s); }
[[-18.4,-12.4],[-6.6,-12.4],[4.4,-12.4],[-18.4,12.4],[-8.6,12.4],[1.4,12.4],[18.3,12.3],[11.6,12.3],[18.3,-12.3],[-19.6,2.4],[20,-2.4],[20,2.4]].forEach(p => plant(p[0], p[1], 0.9));
// water cooler + coffee bar in corridor
box(0.5,1.1,0.5,'#E5E7EB',19.8,0.55,-0.6); box(0.36,0.45,0.36,'#93C5FD',19.8,1.32,-0.6,null,{transparent:true,opacity:0.7});
box(1.6,0.95,0.6,'#3F3A35',19.7,0.48,1.1); box(0.4,0.4,0.35,'#1F2937',19.6,1.15,1.1);


/* ---------- avatars ---------- */
const avatars = new Map(); const pickables = [];
let avatarCount = 0;
const labelsEl = $('#labels');
function makeAgentMesh(color){
  const g = new THREE.Group();
  const body = mesh(new THREE.CapsuleGeometry(0.3, 0.5, 6, 14), new THREE.MeshStandardMaterial({color, roughness:0.55}), 0, 0.72, 0, g);
  const head = new THREE.Group(); head.position.y = 1.42; g.add(head);
  const skull = mesh(new THREE.SphereGeometry(0.3, 22, 16), mat('#F4EEE6', {roughness:0.45}), 0,0,0, head);
  mesh(new THREE.BoxGeometry(0.42, 0.13, 0.12), mat('#1B1F27', {roughness:0.25}), 0, 0.03, 0.24, head);
  const eyeMat = new THREE.MeshStandardMaterial({color:'#7DD3FC', emissive:'#7DD3FC', emissiveIntensity:0.9});
  mesh(new THREE.SphereGeometry(0.035, 8, 8), eyeMat, -0.09, 0.035, 0.305, head);
  mesh(new THREE.SphereGeometry(0.035, 8, 8), eyeMat, 0.09, 0.035, 0.305, head);
  mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.22, 6), mat('#6B7280'), 0, 0.38, 0, head);
  const tipMat = new THREE.MeshStandardMaterial({color:'#9CA3AF', emissive:'#9CA3AF', emissiveIntensity:0.9});
  const tip = mesh(new THREE.SphereGeometry(0.07, 12, 10), tipMat, 0, 0.52, 0, head);
  return {g, body, head, skull, tip, tipMat, eyeMat};
}
/** A desk in the agent's department, else any free desk, else a spot in the corridor. */
function seatFor(dept){
  const free = s => !s.occupied;
  if (dept === 'exec' && free(avaSlot)) return avaSlot;
  return slots.find(s => s.zone === dept && free(s)) || slots.find(free) || {zone:'lib', x:rand(-6,6), z:rand(-1,1), rot:0, screen:null, approach:[]};
}
function createAvatar(m, spawn){
  const parts = makeAgentMesh(DEPTS[m.dept].color);
  const a = {id:m.id, idx:avatarCount++, m, parts, mesh:parts.g, state:'idle', path:[], seated:false, slot:seatFor(m.dept),
    t:Math.random()*10, loc:null, dest:null, onArrive:null, faceTarget:0, meeting:null, visiting:null};
  a.slot.occupied = a;
  scene.add(a.mesh);
  [parts.body, parts.skull].forEach(x => { x.userData.agent = a; pickables.push(x); });
  a.tagEl = document.createElement('div'); a.tagEl.className = 'tag';
  a.tagEl.innerHTML = `<span class="dot"></span>${esc(m.name)} <span class="rl">${esc(m.roleLabel)}</span>`;
  a.tagEl.addEventListener('click', e => { e.stopPropagation(); select(a); });
  a.bubbleEl = document.createElement('div'); a.bubbleEl.className = 'bubble'; a.bubbleEl.style.display = 'none';
  a.bubbleEl.addEventListener('click', e => { e.stopPropagation(); select(a); });
  labelsEl.appendChild(a.tagEl); labelsEl.appendChild(a.bubbleEl);
  if (spawn){ a.mesh.position.set(-19.6, 0, rand(-0.8, 0.8)); a.mesh.rotation.y = Math.PI/2; goTo(a, a.slot, () => sit(a)); liftFlash = 2.5; }
  else { a.mesh.position.set(a.slot.x, 0, a.slot.z); a.mesh.rotation.y = a.slot.rot; a.loc = a.slot; sit(a); }
  avatars.set(m.id, a);
  return a;
}
function sit(a){ a.seated = a.loc === a.slot; a.faceTarget = a.loc.rot; }
function buildPath(a, to){
  const pts = []; const pos = a.mesh.position;
  const fz = a.loc ? ZONES[a.loc.zone] : zoneAt(pos.x, pos.z), tz = ZONES[to.zone];
  if (a.loc) for (const p of a.loc.approach.slice().reverse()) pts.push(p);
  if (fz !== tz){
    if (fz){ pts.push([fz.cx, fz.inZ]); pts.push([fz.cx, rand(-0.8,0.8)]); }
    pts.push([tz.cx, rand(-0.8,0.8)]); pts.push([tz.cx, tz.inZ]);
  }
  for (const p of to.approach) pts.push(p);
  pts.push([to.x, to.z]);
  return pts.map(p => new THREE.Vector3(p[0], 0, p[1]));
}
function goTo(a, to, cb){ a.path = buildPath(a, to); a.dest = to; a.loc = null; a.seated = false; a.onArrive = cb || null; }
/** Where a reviewer stands to look over someone's work: beside their desk. */
function visitSpot(slot){
  const side = slot.rot === 0 ? 1.05 : -1.05;
  return {zone:slot.zone, x:slot.x + side, z:slot.z + 0.35, rot:slot.rot, approach:slot.approach, visit:true};
}

/** Moves avatars to where their state puts them; meetings (from live events) come first. */
function placeAvatars(){
  for (const a of avatars.values()){
    if (a.meeting) continue;
    let target = a.slot;
    if (a.m.kind === 'reviewer' && a.m.status === 'thinking' && a.m.task){
      const owner = avatars.get(a.m.task.ownerId);
      if (owner && owner.slot.screen) target = owner.visitTarget || (owner.visitTarget = visitSpot(owner.slot));
    }
    const at = a.path.length ? a.dest : a.loc;
    if (at !== target) goTo(a, target, () => sit(a));
  }
}

function computeState(a){
  if (a.path.length) return 'walking';
  if (a.meeting) return 'meeting';
  return a.m.status;
}

/* ---------- live data ---------- */
let state = null, model = null;
const events = [];
const MAX_EVENTS = 3000;
let rebuildQueued = false;
function rebuild(){
  rebuildQueued = false;
  if (!state) return;
  model = buildModel(state, events);
  const firstLoad = avatars.size === 0;
  for (const m of model.agents){
    const a = avatars.get(m.id);
    if (a) a.m = m; else createAvatar(m, !firstLoad);
  }
  placeAvatars();
  renderAll();
}
function queueRebuild(){ if (!rebuildQueued){ rebuildQueued = true; setTimeout(rebuild, 60); } }

function onEvent(e, live){
  events.push(e);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  if (live && model){
    const ctx = {
      agentName: id => (model.agents.find(x => x.id === id) || {}).name || id || 'someone',
      taskTitle: id => (state.tasks.find(t => t.id === id) || {}).title || 'a task',
      goalText: id => (state.goals.find(g => g.id === id) || {}).text || 'a goal',
    };
    const t = toastFor(e, ctx);
    if (t) toast(t.text, t.kind === 'blocked' ? STATE.blocked.c : t.kind === 'goal' ? '#8B5CF6' : STATE.working.c);
    if (e.type === 'plan.accepted') kickoff(e);
  }
  queueRebuild();
}

/* ---------- kickoff meetings (live plans only) ---------- */
let meeting = null; const meetQueue = [];
function kickoff(e){
  const goal = (state.goals.find(g => g.id === e.goalId) || {text:'New goal'});
  const tasks = (e.data && e.data.tasks || []).map(t => { const a = avatars.get(t.ownerId); return {title:t.title, ownerName:a ? a.m.name : t.ownerId, dept:a ? a.m.dept : 'lib'}; });
  const ids = [e.agentId, ...(e.data && e.data.tasks || []).map(t => t.ownerId)];
  const parts = [...new Set(ids)].map(id => avatars.get(id)).filter(a => a && a.m.status !== 'paused' && a.m.status !== 'benched');
  if (!parts.length) return;
  startMeeting({text:goal.text, tasks}, parts);
}
function startMeeting(goal, parts){
  if (meeting){ meetQueue.push([goal, parts]); return; }
  // Wall-clock times: a background tab runs few frames, and a meeting must still end on time.
  meeting = {goal, parts, arrived:0, phase:'gathering', since:performance.now()};
  drawScreen(goal);
  const seatOrder = [6,0,1,2,3,4,5,7];
  parts.forEach((a,i) => { a.meeting = meeting; const seat = SEATS[seatOrder[i % 8]];
    goTo(a, seat, () => { a.faceTarget = seat.rot; meeting && meeting.arrived++; }); });
}
function meetingTick(){
  if (!meeting) return;
  const secs = (performance.now() - meeting.since) / 1000;
  if (meeting.phase === 'gathering' && (meeting.arrived >= meeting.parts.length || secs > 18)){
    meeting.phase = 'running'; meeting.since = performance.now();
  } else if (meeting.phase === 'running' && secs > 6){
    meeting.parts.forEach(a => { a.meeting = null; });
    meeting = null; drawScreen(null); placeAvatars();
    if (meetQueue.length){ const [g2, p2] = meetQueue.shift(); setTimeout(() => startMeeting(g2, p2), 800); }
  }
}
let liftFlash = 0;

/* ---------- selection, camera ---------- */
let selected = null, follow = null, camTween = null;
const ring = new THREE.Mesh(new THREE.RingGeometry(0.5, 0.64, 40), new THREE.MeshBasicMaterial({color:'#15171C', transparent:true, opacity:0.85}));
ring.rotation.x = -Math.PI/2; ring.position.y = 0.03; ring.visible = false; scene.add(ring);
function focusOn(x, z, dist){
  const off = camera.position.clone().sub(controls.target).normalize().multiplyScalar(dist || 24);
  const to = new THREE.Vector3(x, 0, z);
  camTween = {t:0, fT:controls.target.clone(), tT:to, fP:camera.position.clone(), tP:to.clone().add(off)};
}
function select(a, fly){
  selected = a; follow = null; $('#i-follow').textContent = 'Follow';
  avatars.forEach(x => x.tagEl.classList.toggle('sel', x === a));
  if (!a){ $('#insp').classList.remove('open'); ring.visible = false; return; }
  ring.visible = true; $('#insp').classList.add('open');
  $('#i-log')._h = null;
  renderInspector();
  if (fly) focusOn(a.mesh.position.x, a.mesh.position.z, 20);
}
$('#iclose').onclick = () => select(null);
$('#i-follow').onclick = () => { if (!selected) return; follow = follow ? null : selected; $('#i-follow').textContent = follow ? 'Unfollow' : 'Follow'; if (follow) focusOn(follow.mesh.position.x, follow.mesh.position.z, 18); };
$('#i-pause').onclick = () => {
  const a = selected; if (!a) return;
  const action = a.m.benched ? 'unbench' : a.m.paused ? 'resume' : 'pause';
  act($('#i-pause'), () => api.agent(a.id, action), {
    pause: `${a.m.name} is paused: no new turns until you resume`, resume: `${a.m.name} is back at work`, unbench: `${a.m.name} is unbenched`,
  }[action]);
};

// picking
const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(); let downAt = null;
function hit(e){ const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((e.clientX - r.left)/r.width)*2 - 1, -((e.clientY - r.top)/r.height)*2 + 1);
  ray.setFromCamera(ndc, camera); const h = ray.intersectObjects(pickables, false); return h.length ? h[0].object.userData.agent : null; }
renderer.domElement.addEventListener('pointerdown', e => { downAt = [e.clientX, e.clientY]; hideHint(); });
renderer.domElement.addEventListener('pointerup', e => { if (!downAt) return; const moved = Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]); downAt = null;
  if (moved < 5 && e.button === 0){ const a = hit(e); select(a || null); } });
renderer.domElement.addEventListener('pointermove', e => { if (e.buttons) return; renderer.domElement.style.cursor = hit(e) ? 'pointer' : 'grab'; });
renderer.domElement.addEventListener('wheel', hideHint, {passive:true});
window.addEventListener('keydown', e => { if (e.key === 'Escape') select(null); });
let hintHidden = false; function hideHint(){ if (hintHidden) return; hintHidden = true; setTimeout(() => { $('#hint').style.opacity = '0'; }, 4000); }

// zone labels
const zoneLabels = [];
for (const k in ZONES){ const z = ZONES[k]; const el = document.createElement('div'); el.className = 'zlabel'; el.textContent = z.label;
  el.onclick = () => focusOn(z.cx, z.cz, 22); labelsEl.appendChild(el);
  zoneLabels.push({el, v:new THREE.Vector3(z.cx, z.glass ? 2.7 : 1.5, z.doorZ)}); }

/* ---------- UI ---------- */
function toast(msg, color){ const el = document.createElement('div'); el.className = 'toast'; el.innerHTML = `<i style="background:${esc(color||'#fff')}"></i>${esc(msg)}`;
  const box = $('#toasts'); box.appendChild(el); while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => { el.style.transition = 'opacity .4s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 400); }, 4200); }

/** Runs one CEO command: the button is disabled until the server answers; the result shows up through the stream. */
async function act(button, fn, okText){
  if (button) button.disabled = true;
  try {
    await fn();
    if (okText) toast(okText, STATE.working.c);
    conn.refresh();
  } catch (err){
    if (err instanceof AuthError) signedOut('The server refused the token.');
    else toast(`The server said no: ${err.message}`, STATE.blocked.c);
  } finally {
    if (button) button.disabled = false;
  }
}

document.getElementById('tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; showTab(b.dataset.tab); });
function showTab(name){ document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
  ['work','appr','team'].forEach(n => { $('#tab-' + n).hidden = n !== name; }); }
$('#s-needbox').onclick = () => showTab('appr');

function renderWork(){
  const html = model.goals.length ? model.goals.map(g => `<div class="goal ${esc(g.status)}"><div class="gh"><span class="gt">${esc(g.text)}</span><span class="gs">${esc(g.statusLabel)}</span></div>` +
    `<div class="muted small" style="margin:2px 0 6px">${esc(kTok(g.spentTokens))} of ${esc(kTok(g.budgetTokens))} tokens</div>` +
    (g.tasks.length ? g.tasks.map(t => { const a = avatars.get(t.ownerId); const col = a ? DEPTS[a.m.dept].color : '#9CA3AF';
      return `<div class="task" data-agent="${esc(t.ownerId)}"><span class="dd" style="background:${col}"></span><div class="tm"><div class="tt">${esc(t.title)}</div><div class="to">${esc(t.ownerName)} · <span class="ts ${esc(t.state)}">${esc(t.stateLabel)}</span></div><div class="bar"><i style="width:${Math.round(Number(t.progress)*100) || 0}%"></i></div></div></div>`; }).join('')
      : `<div class="muted small" style="padding:4px 2px">Planning the tasks…</div>`) + `</div>`).join('')
    : `<div class="empty">No goals yet.<br>Give the company a goal below; the plan, the work and the reviews show up here as they happen.</div>`;
  setHTML($('#tab-work'), html);
}

function actionHTML(action){
  if (!action) return '';
  const input = action.input || {};
  if (action.tool === 'email.send' && typeof input.body === 'string'){
    // Every other field is shown too: the CEO approves exactly what will run.
    const { to, subject, body, ...rest } = input;
    const more = Object.keys(rest).length ? `<pre class="json">${esc(JSON.stringify(rest, null, 2))}</pre>` : '';
    return `<div class="email"><div class="hdr">To <b>${esc(to)}</b></div><div class="hdr">Subject <b>${esc(subject)}</b></div><pre>${esc(body)}</pre></div>${more}`;
  }
  return `<pre class="json">${esc(JSON.stringify(input, null, 2))}</pre>`;
}
function inboxHTML(item, inline){
  const a = avatars.get(item.agentId); const col = a ? DEPTS[a.m.dept].color : '#9CA3AF';
  const who = item.agentName ? `<div class="who"><span class="av" style="width:18px;height:18px;font-size:9px;background:${col}">${esc(initials(item.agentName))}</span>${esc(item.agentName)}</div>` : '';
  if (item.kind === 'approval'){
    return `<div class="appr ${inline?'inline':''}" data-task="${esc(item.id)}">${who}<div class="what">Wants to run ${esc(item.action ? item.action.tool : 'an action')}</div><div class="ctx">Task: ${esc(item.title)} · Goal: ${esc(item.goalText)}</div>${actionHTML(item.action)}` +
      `<input class="note" placeholder="Note for ${esc(item.agentName)} (optional, sent with a rejection)" maxlength="500"><div class="acts"><button class="btn-ok" data-approve="${esc(item.id)}">Approve and run</button><button class="btn-no" data-reject="${esc(item.id)}">Reject</button></div></div>`;
  }
  if (item.kind === 'escalation'){
    const opts = item.reassignTo.map(x => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('');
    return `<div class="appr esc ${inline?'inline':''}" data-task="${esc(item.id)}">${who}<div class="what">Stuck: ${esc(item.title)}</div><div class="ctx">${esc(item.reason)}</div>` +
      `<div class="acts"><button class="btn-ok" data-retry="${esc(item.id)}">Retry</button><button class="btn-no" data-cancel="${esc(item.id)}">Cancel task</button>${opts ? `<select>${opts}</select><button class="btn-no" data-reassign="${esc(item.id)}">Reassign</button>` : ''}</div></div>`;
  }
  return `<div class="appr esc" data-goal="${esc(item.id)}"><div class="what">Goal stopped: ${esc(item.title)}</div><div class="ctx">${esc(item.reason)}. Give the company a new goal (with a bigger budget if it ran out), then close this one.</div>` +
    `<div class="acts"><button class="btn-no" data-close="${esc(item.id)}">Close goal</button></div></div>`;
}
/** Notes typed into inbox cards, kept across re-renders. */
const notes = new Map();
/** After the inbox changes, its buttons wait a moment, so a click meant for the old layout does nothing. */
function armButtons(root){
  const buttons = root.querySelectorAll('.acts button');
  buttons.forEach(b => { b.disabled = true; });
  setTimeout(() => buttons.forEach(b => { b.disabled = false; }), 700);
}
function renderInbox(){
  const tab = $('#tab-appr');
  const changed = setHTML(tab, model.inbox.length ? model.inbox.map(i => inboxHTML(i)).join('') : `<div class="empty">Nothing needs you right now.<br>Emails, deploys and other risky actions land here for your sign-off, with exactly what will run.</div>`);
  if (changed){
    tab.querySelectorAll('[data-task] .note').forEach(n => { n.value = notes.get(n.closest('[data-task]').dataset.task) || ''; });
    armButtons(tab);
  }
  const c = $('#apprCount'); c.textContent = model.inbox.length; c.classList.toggle('hot', model.inbox.length > 0);
}
function onInboxClick(e){
  const b = e.target.closest('button'); if (!b) return;
  // No toast here: the goal.closed event brings one.
  if (b.dataset.close){ act(b, () => api.closeGoal(b.dataset.close)); return; }
  const card = b.closest('[data-task]'); if (!card) return;
  const id = card.dataset.task;
  if (b.dataset.approve) act(b, () => api.decide(id, true), 'Approved: the action runs now');
  else if (b.dataset.reject){ const note = (card.querySelector('.note') || {}).value || ''; act(b, () => api.decide(id, false, note.trim()), 'Rejected: the work goes back'); }
  else if (b.dataset.retry) act(b, () => api.resolve(id, {kind:'retry'}), 'Retrying the task');
  else if (b.dataset.cancel) act(b, () => api.resolve(id, {kind:'cancel'}), 'Task cancelled');
  else if (b.dataset.reassign){ const to = card.querySelector('select').value; act(b, () => api.resolve(id, {kind:'reassign', ownerId:to}), 'Task reassigned'); }
}
$('#tab-appr').addEventListener('click', onInboxClick);
['#tab-appr', '#i-task'].forEach(s => $(s).addEventListener('input', e => { const card = e.target.closest('[data-task]'); if (card && e.target.classList.contains('note')) notes.set(card.dataset.task, e.target.value); }));
$('#i-task').addEventListener('click', onInboxClick);

function renderTeam(){
  let html = '';
  for (const d in DEPTS){ const list = model.agents.filter(m => m.dept === d); if (!list.length) continue;
    html += `<div class="dept-h">${esc(DEPTS[d].name)}</div>` + list.map(m => { const a = avatars.get(m.id); const st = a ? a.state : m.status;
      return `<div class="mem" data-agent="${esc(m.id)}"><div class="av" style="background:${DEPTS[m.dept].color}">${esc(initials(m.name))}<span class="sd" style="background:${STATE[st].c}"></span></div><div style="min-width:0"><div class="n">${esc(m.name)} <span class="muted" style="font-weight:500">· ${esc(m.statusLabel)}</span></div><div class="r">${esc(m.doing || m.roleLabel)}</div></div></div>`; }).join(''); }
  setHTML($('#tab-team'), html);
}
['#tab-work','#tab-team'].forEach(s => $(s).addEventListener('pointerdown', e => { const el = e.target.closest('[data-agent]'); if (!el) return;
  const a = avatars.get(el.dataset.agent); if (a) select(a, true); }));

function renderStats(){
  $('#s-agents').textContent = model.stats.employees;
  $('#s-working').textContent = model.stats.working;
  $('#s-need').textContent = model.stats.needYou;
  $('#s-needbox').style.opacity = model.stats.needYou ? 1 : 0.55;
  $('#s-spend').textContent = model.stats.cost;
  $('#s-spendbox').title = `${model.stats.tokens.toLocaleString()} tokens in total`;
  const kill = $('#killBtn');
  kill.textContent = model.companyPaused ? 'Resume work' : 'Stop all work';
  kill.classList.toggle('paused', model.companyPaused);
  $('#banner').hidden = !model.companyPaused;
  const orch = model.agents.find(m => m.kind === 'orchestrator');
  if (orch){ $('#orchName').textContent = `${orch.name} · ${orch.roleLabel}`; $('#orchInitial').textContent = initials(orch.name); }
}
function renderInspector(){
  const a = selected; if (!a) return;
  const m = a.m;
  setHTML($('#i-head'), `<div class="ihead"><div class="av" style="background:${DEPTS[m.dept].color}">${esc(initials(m.name))}</div><div><div class="n">${esc(m.name)}</div><div class="r">${esc(m.roleLabel)} · ${esc(DEPTS[m.dept].name)}</div></div></div>`);
  setHTML($('#i-status'), `<span class="pill" style="--c:${STATE[a.state].c}">${esc(m.statusLabel + (a.state === 'walking' ? ' · walking' : a.state === 'meeting' ? ' · in a kickoff' : ''))}</span><div class="kv"><span class="muted">Model</span><b>${esc(m.model)}</b></div><div class="kv"><span class="muted">Kind</span><b>${esc(m.kind)}</b></div>`);
  const item = m.task && model.inbox.find(i => i.id === m.task.id);
  if (m.task){
    const changed = setHTML($('#i-task'), `<div class="tt" style="font-size:13px">${esc(m.task.title)}</div><div class="muted small">${esc((model.goals.find(g => g.id === m.task.goalId) || {}).text || '')}</div>` +
      (m.task.acceptanceCriteria && m.task.acceptanceCriteria.length ? `<div class="muted small" style="margin-top:6px">${m.task.acceptanceCriteria.map(c => '· ' + esc(c)).join('<br>')}</div>` : '') + (item ? inboxHTML(item, true) : ''));
    if (changed && item){ const n = $('#i-task .note'); if (n) n.value = notes.get(item.id) || ''; armButtons($('#i-task')); }
  } else setHTML($('#i-task'), `<div class="muted small">${esc(m.doing ? m.doing : m.paused ? 'Paused: press Resume to continue.' : 'No active task.')}</div>`);
  setHTML($('#i-queue'), m.queue.length ? m.queue.map(t => `<div class="qi">${esc(t.title)}</div>`).join('') : '<div class="muted small">Nothing queued.</div>');
  const u = m.usage;
  setHTML($('#i-budget'), u ? `<div class="kv" style="margin-top:0"><span>${esc(kTok(u.tokens))} tokens</span><b class="cost">${esc(formatCost(u))}</b></div><div class="muted small">${esc(kTok(u.input))} prompt · ${esc(kTok(u.output))} output</div>` : '<div class="muted small">No model turns yet.</div>');
  setHTML($('#i-tools'), m.tools.length ? m.tools.map(t => `<span>${esc(t)}</span>`).join('') : '<span>No tools (plans or reviews only)</span>');
  $('#i-pause').textContent = m.benched ? 'Unbench' : m.paused ? 'Resume' : 'Pause';
  const L = $('#i-log');
  if (setHTML(L, m.log.length ? m.log.map(l => `<div class="${esc(l.cls)}"><span class="lt">${esc(l.time)}</span>${esc(l.text)}</div>`).join('') : '<div>Nothing yet in the recent log.</div>')) L.scrollTop = L.scrollHeight;
}
function renderAll(){ if (!model) return; renderWork(); renderInbox(); renderTeam(); renderStats(); renderInspector(); }

$('#cmdform').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('#cmdin').value.trim(); if (!text) return;
  const budget = Number($('#cmdbudget').value);
  act(e.submitter || null, async () => { await api.createGoal(text, budget); $('#cmdin').value = ''; }, 'Goal sent: the plan shows up in Work');
});
$('#chips').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; $('#cmdin').value = b.textContent; $('#cmdin').focus(); });
$('#killBtn').onclick = () => {
  const paused = model && model.companyPaused;
  act($('#killBtn'), () => api.company(paused ? 'resume' : 'pause', paused ? undefined : 'Stopped from the office'), paused ? 'Work resumed' : 'All work stopped');
};

function clockTick(){ const d = new Date(); $('#clock').textContent = d.toLocaleDateString(undefined, {weekday:'short'}) + ' ' + d.toTimeString().slice(0,5); }
setInterval(clockTick, 10_000); clockTick();
setInterval(() => { if (model){ renderTeam(); renderInspector(); } }, 500);

/* ---------- sign in and connect ---------- */
let conn = {refresh(){}, stop(){}};
function setConn(s){ const el = $('#conn'); el.textContent = s === 'live' ? 'Live' : s === 'reconnecting' ? 'Reconnecting…' : 'Server offline'; el.className = 'chip ' + (s === 'live' ? 'live' : 'down'); }
function startLive(){
  conn = connect({
    onState: s => { state = s; queueRebuild(); },
    onEvent,
    onStatus: setConn,
    onAuthFailed: () => signedOut('The server refused the token.'),
    onReset: () => { events.length = 0; },
  });
}
function signedOut(why){
  conn.stop(); token.clear();
  $('#loginerr').textContent = why || '';
  $('#login').hidden = false; $('#logintoken').focus();
}
$('#loginform').addEventListener('submit', async e => {
  e.preventDefault();
  const value = $('#logintoken').value.trim(); if (!value) return;
  token.set(value);
  try { await api.state(); }
  catch (err){ token.clear(); $('#loginerr').textContent = err instanceof AuthError ? 'That is not the CEO token this server was started with.' : `Cannot reach the server: ${err.message}`; return; }
  $('#logintoken').value = ''; $('#login').hidden = true; startLive();
});
if (token.get()) startLive(); else signedOut('');

/* ---------- loop ---------- */
const clock3 = new THREE.Clock(); const v3 = new THREE.Vector3();
const SCREEN = {working:'#3B82F6', thinking:'#F59E0B', waiting:'#334155', blocked:'#E11D48', walking:'#1B2130', meeting:'#1B2130', idle:'#1B2130', paused:'#0E1016', benched:'#0E1016'};
function frame(){
  requestAnimationFrame(frame);
  const dt = Math.min(clock3.getDelta(), 0.1);
  meetingTick();
  for (const a of avatars.values()){
    if (a.path.length){
      const p = a.path[0], pos = a.mesh.position, dx = p.x - pos.x, dz = p.z - pos.z, d = Math.hypot(dx, dz), step = 3.1 * dt;
      if (d <= step){ pos.x = p.x; pos.z = p.z; a.path.shift();
        if (!a.path.length){ a.loc = a.dest; const cb = a.onArrive; a.onArrive = null; if (cb) cb(); } }
      else { pos.x += dx/d*step; pos.z += dz/d*step; a.mesh.rotation.y = lerpAngle(a.mesh.rotation.y, Math.atan2(dx, dz), Math.min(1, dt*12)); }
    } else a.mesh.rotation.y = lerpAngle(a.mesh.rotation.y, a.faceTarget, Math.min(1, dt*8));
    a.state = computeState(a);
    const P = a.parts, st = a.state; a.t += dt;
    const bob = st === 'walking' ? Math.abs(Math.sin(a.t*11))*0.07 : 0;
    a.mesh.position.y = a.seated ? -0.12 : 0;
    P.body.position.y = 0.72 + bob;
    P.head.position.y = 1.42 + bob + (st === 'working' ? Math.sin(a.t*7)*0.02 : 0);
    P.head.rotation.x = st === 'working' ? 0.14 : 0;
    P.head.rotation.z = st === 'thinking' ? Math.sin(a.t*1.6)*0.2 : (st === 'meeting' && meeting && meeting.phase === 'running' ? Math.sin(a.t*2.2 + a.idx)*0.1 : 0);
    const c = STATE[st].c; P.tipMat.color.set(c); P.tipMat.emissive.set(c);
    P.tipMat.emissiveIntensity = st === 'blocked' ? 0.5 + Math.abs(Math.sin(a.t*5))*1.2 : 0.8;
    P.eyeMat.emissiveIntensity = st === 'paused' || st === 'benched' ? 0.05 : 0.9;
    if (a.slot.screen){
      const sm = a.slot.screen.material, here = a.seated && a.loc === a.slot;
      const sc = here ? SCREEN[st] : '#1B2130';
      sm.emissive.set(sc); sm.color.set(sc);
      sm.emissiveIntensity = here && st === 'working' ? 0.55 + Math.random()*0.12 : here && st === 'blocked' ? 0.4 + Math.abs(Math.sin(a.t*4))*0.5 : 0.5;
    }
  }
  if (liftFlash > 0){ liftFlash -= dt; liftLight.material.emissive.set(liftFlash > 0 && Math.sin(liftFlash*12) > 0 ? '#F59E0B' : '#22C55E'); }
  if (camTween){ camTween.t = Math.min(1, camTween.t + dt/0.9); const k = 1 - Math.pow(1 - camTween.t, 3);
    controls.target.lerpVectors(camTween.fT, camTween.tT, k); camera.position.lerpVectors(camTween.fP, camTween.tP, k);
    if (camTween.t >= 1) camTween = null; }
  else if (follow){ const p = follow.mesh.position; v3.set(p.x - controls.target.x, 0, p.z - controls.target.z).multiplyScalar(Math.min(1, dt*4));
    controls.target.add(v3); camera.position.add(v3); }
  controls.update();
  if (selected){ ring.position.x = selected.mesh.position.x; ring.position.z = selected.mesh.position.z; }
  renderer.render(scene, camera);
  const W = innerWidth, H = innerHeight;
  for (const a of avatars.values()){
    const p = a.mesh.position; v3.set(p.x, p.y + 2.2, p.z).project(camera);
    const vis = v3.z < 1 && v3.x > -1.2 && v3.x < 1.2 && v3.y > -1.2 && v3.y < 1.2;
    const x = (v3.x + 1)/2*W, y = (1 - v3.y)/2*H;
    if (!vis){ a.tagEl.style.display = 'none'; a.bubbleEl.style.display = 'none'; continue; }
    a.tagEl.style.display = ''; a.tagEl.style.transform = `translate(${x}px,${y}px) translate(-50%,-100%)`;
    const dot = a.tagEl.firstChild; const col = STATE[a.state].c; if (dot._c !== col){ dot._c = col; dot.style.background = col; }
    let bt = '', bc = '';
    if (a.state === 'blocked'){ bt = a.m.statusLabel === 'Needs your approval' ? '! Needs approval' : '! Needs you'; bc = 'blocked'; }
    else if (a.state === 'thinking'){ bt = a.m.statusLabel === 'Reviewing' ? 'Reviewing…' : 'Planning…'; bc = 'thinking'; }
    else if (a.state === 'meeting' && meeting && meeting.phase === 'running'){ bt = 'Kickoff'; bc = 'meeting'; }
    else if (a.state === 'paused'){ bt = 'Paused'; }
    else if (a.state === 'benched'){ bt = 'Benched'; bc = 'blocked'; }
    if (bt){ if (a.bubbleEl._t !== bt){ a.bubbleEl._t = bt; a.bubbleEl.textContent = bt; a.bubbleEl.className = 'bubble ' + bc; }
      a.bubbleEl.style.display = ''; a.bubbleEl.style.left = x + 'px'; a.bubbleEl.style.top = (y - 26) + 'px'; a.bubbleEl.style.transform = 'translate(-50%,-100%)'; }
    else a.bubbleEl.style.display = 'none';
  }
  for (const z of zoneLabels){ v3.copy(z.v).project(camera);
    if (v3.z >= 1){ z.el.style.display = 'none'; continue; }
    z.el.style.display = ''; z.el.style.transform = `translate(${(v3.x+1)/2*W}px,${(1-v3.y)/2*H}px) translate(-50%,-50%)`; }
}
addEventListener('resize', () => { camera.aspect = innerWidth/innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); });
frame();
