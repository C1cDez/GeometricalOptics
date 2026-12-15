'use strict';

const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d');
let W = 0, H = 0;

function resize() {
  W = window.innerWidth; H = window.innerHeight;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = W * dpr; canvas.height = H * dpr;
  canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', resize);
resize();

/* ==================== STATE ==================== */

const state = {
  scale: 60, camX: 0, camY: 0,
  objects: [], nextId: 1,
  tool: 'select', selected: new Set(),
  history: [], future: [],
  placing: null, dragging: null, rotating: null, box: null,
  distanceP1: null,
  mouseScreen: { x: 0, y: 0 }, mouseWorld: { x: 0, y: 0 },
  panning: null,
};

const sim = { running: false, dist: 0, speed: 1, paths: null, hits: null };

/* ==================== COORDINATES ==================== */

function w2s(x, y) { return { x: W/2 + (x - state.camX)*state.scale, y: H/2 - (y - state.camY)*state.scale }; }
function s2w(sx, sy) { return { x: (sx - W/2)/state.scale + state.camX, y: -(sy - H/2)/state.scale + state.camY }; }

function dist2(a, b) { const dx = a.x-b.x, dy = a.y-b.y; return dx*dx+dy*dy; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function formatNum(n) {
  if (Math.abs(n - Math.round(n)) < 1e-6) return String(Math.round(n));
  return n.toFixed(1);
}
function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx-ax, dy = by-ay, len2 = dx*dx+dy*dy;
  if (len2 < 1e-12) return Math.hypot(px-ax, py-ay);
  let t = ((px-ax)*dx + (py-ay)*dy) / len2; t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t*dx), py - (ay + t*dy));
}

/* ==================== HISTORY ==================== */

function snapshot() { return JSON.stringify({ objects: state.objects, nextId: state.nextId }); }
function restore(s) {
  const data = JSON.parse(s);
  state.objects = data.objects; state.nextId = data.nextId;
  state.selected = new Set([...state.selected].filter(id => state.objects.some(o => o.id === id)));
  renderParams();
}
function commit(prev) {
  if (prev === snapshot()) return;
  state.history.push(prev);
  if (state.history.length > 100) state.history.shift();
  state.future = [];
}
function undo() {
  if (!state.history.length) return;
  state.future.push(snapshot());
  state.distanceP1 = null;
  restore(state.history.pop());
}
function redo() {
  if (!state.future.length) return;
  state.history.push(snapshot());
  state.distanceP1 = null;
  restore(state.future.pop());
}

/* ==================== THIN LENS GEOMETRY ==================== */

function lensGeom(obj) {
  return {
	cx: obj.cx, cy: obj.cy,
	u: { x: Math.cos(obj.axis), y: Math.sin(obj.axis) },
	v: { x: -Math.sin(obj.axis), y: Math.cos(obj.axis) },
	f: obj.concave ? -obj.focal : obj.focal,
	H: obj.height,
  };
}

/* ==================== THICK LENS GEOMETRY ==================== */

function thickFrame(obj) {
  const dx = obj.cx2 - obj.cx1, dy = obj.cy2 - obj.cy1;
  const d = Math.hypot(dx, dy);
  const u = d > 1e-9 ? { x: dx/d, y: dy/d } : { x: 1, y: 0 };
  const v = { x: -u.y, y: u.x };
  const mid = { x: (obj.cx1 + obj.cx2)/2, y: (obj.cy1 + obj.cy2)/2 };
  return { mid, u, v, d };
}

/* Optical center of a thick lens */
function thickOpticalCenter(obj) {
  const f = thickFrame(obj);
  if (f.d < 1e-6 || obj.r1 + obj.r2 < 1e-9) return { x: f.mid.x, y: f.mid.y };
  const t = obj.r1 * f.d / (obj.r1 + obj.r2);
  return {
	x: obj.cx1 + t * f.u.x,
	y: obj.cy1 + t * f.u.y,
  };
}

function insideThick(P, obj) {
  const in1 = Math.hypot(P.x - obj.cx1, P.y - obj.cy1) <= obj.r1 + 1e-9;
  const in2 = Math.hypot(P.x - obj.cx2, P.y - obj.cy2) <= obj.r2 + 1e-9;
  if (obj.lensType === 'convex') return in1 && in2;
  if (obj.lensType === 'concave') {
	if (in1 || in2) return false;
	const f = thickFrame(obj);
	const rel = { x: P.x - f.mid.x, y: P.y - f.mid.y };
	const lx = rel.x * f.u.x + rel.y * f.u.y;
	const ly = rel.x * f.v.x + rel.y * f.v.y;
	if (Math.abs(ly) > obj.height / 2 + 1e-9) return false;
	if (Math.abs(ly) > obj.r1 || Math.abs(ly) > obj.r2) return false;
	const leftB = -f.d/2 + Math.sqrt(Math.max(0, obj.r1*obj.r1 - ly*ly));
	const rightB = f.d/2 - Math.sqrt(Math.max(0, obj.r2*obj.r2 - ly*ly));
	return lx > leftB && lx < rightB;
  }
  if (obj.sector === 'c1') return in1 && !in2;
  if (obj.sector === 'c2') return in2 && !in1;
  return in1 && in2;
}

function thickArcFilter(P, obj, which) {
  const in1 = Math.hypot(P.x - obj.cx1, P.y - obj.cy1) <= obj.r1 + 1e-6;
  const in2 = Math.hypot(P.x - obj.cx2, P.y - obj.cy2) <= obj.r2 + 1e-6;
  if (obj.lensType === 'convex') return which === 1 ? in2 : in1;
  if (obj.lensType === 'convex-concave') {
	if (obj.sector === 'c1') return which === 1 ? !in2 : in1;
	else return which === 1 ? in2 : !in1;
  }
  if (obj.lensType === 'concave') {
	const f = thickFrame(obj);
	const rel = { x: P.x - f.mid.x, y: P.y - f.mid.y };
	const lx = rel.x * f.u.x + rel.y * f.u.y;
	const ly = rel.x * f.v.x + rel.y * f.v.y;
	if (Math.abs(ly) > obj.height / 2 + 1e-6) return false;
	if (which === 1) return lx > -f.d/2;
	else return lx < f.d/2;
  }
  return false;
}

function thickNormalSign(obj, which) {
  if (obj.lensType === 'convex') return 1;
  if (obj.lensType === 'convex-concave') {
	if (obj.sector === 'c1') return which === 1 ? 1 : -1;
	else return which === 1 ? -1 : 1;
  }
  if (obj.lensType === 'concave') return -1;
  return 1;
}

/* Thickness of the thick lens (along the optical axis) */
function computeThickness(obj) {
  const f = thickFrame(obj);
  const d = f.d;
  if (obj.lensType === 'convex') return obj.r1 + obj.r2 - d;
  if (obj.lensType === 'concave') return d - obj.r1 - obj.r2;
  if (obj.lensType === 'convex-concave') {
	return obj.sector === 'c1' ? (d + obj.r1 - obj.r2) : (d + obj.r2 - obj.r1);
  }
  return 0;
}

/* Set thickness -> recompute circle centers */
function setThickness(obj, t) {
  const f = thickFrame(obj);
  const u = f.u, mid = f.mid;
  let dNew;
  if (obj.lensType === 'convex') {
	const tMax = 2 * Math.min(obj.r1, obj.r2) - 0.01;
	t = clamp(t, 0.01, tMax);
	dNew = obj.r1 + obj.r2 - t;
  } else if (obj.lensType === 'concave') {
	t = Math.max(0.01, t);
	dNew = t + obj.r1 + obj.r2;
  } else {
	const dMin = Math.abs(obj.r1 - obj.r2) + 0.01;
	const dMax = obj.r1 + obj.r2 - 0.01;
	if (obj.sector === 'c1') dNew = t - obj.r1 + obj.r2;
	else dNew = t - obj.r2 + obj.r1;
	dNew = clamp(dNew, dMin, dMax);
  }
  obj.cx1 = mid.x - (dNew / 2) * u.x;
  obj.cy1 = mid.y - (dNew / 2) * u.y;
  obj.cx2 = mid.x + (dNew / 2) * u.x;
  obj.cy2 = mid.y + (dNew / 2) * u.y;
}

/* ==================== RAYS / REFRACTION ==================== */

function generateRays(src) {
  const rays = [];
  if (src.rayCount <= 1) {
	let ang;
	if (src.singleMode === 'angle') ang = src.angle;
	else ang = Math.atan2(src.vy, src.vx);
	rays.push({ x: Math.cos(ang), y: Math.sin(ang) });
	return rays;
  }
  const n = src.rayCount, a1 = src.angle1, a2 = src.angle2;
  let delta = ((a2 - a1) % (2*Math.PI) + 2*Math.PI) % (2*Math.PI);
  if (delta < 1e-9) delta = 2*Math.PI;
  if (src.outside) {
	const span = Math.max(0, 2*Math.PI - delta);
	for (let i = 0; i < n; i++) {
	  const a = a2 + (n === 1 ? 0 : span * i / (n-1));
	  rays.push({ x: Math.cos(a), y: Math.sin(a) });
	}
  } else {
	for (let i = 0; i < n; i++) {
	  const a = a1 + (n === 1 ? 0 : delta * i / (n-1));
	  rays.push({ x: Math.cos(a), y: Math.sin(a) });
	}
  }
  return rays;
}

function raySegment(p, d, a, b) {
  const sx = b.x - a.x, sy = b.y - a.y;
  const rxs = d.x * sy - d.y * sx;
  if (Math.abs(rxs) < 1e-12) return null;
  const qx = a.x - p.x, qy = a.y - p.y;
  const t = (qx * sy - qy * sx) / rxs;
  const u = (qx * d.y - qy * d.x) / rxs;
  if (t > 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) return { t, u };
  return null;
}

function rayLine(p, d, a, dir) {
  const rxs = d.x * dir.y - d.y * dir.x;
  if (Math.abs(rxs) < 1e-12) return null;
  const qx = a.x - p.x, qy = a.y - p.y;
  const t = (qx * dir.y - qy * dir.x) / rxs;
  if (t > 1e-9) return { t };
  return null;
}

function rayCircle(p, d, c, r) {
  const ox = p.x - c.x, oy = p.y - c.y;
  const b = ox * d.x + oy * d.y;
  const cc = ox*ox + oy*oy - r*r;
  const disc = b*b - cc;
  if (disc < 0) return [];
  const sq = Math.sqrt(disc);
  const res = [];
  const t1 = -b - sq, t2 = -b + sq;
  if (t1 > 1e-9) res.push(t1);
  if (t2 > 1e-9) res.push(t2);
  return res;
}

function refract(d, N, n1, n2) {
  const eta = n1 / n2;
  const cosI = d.x * N.x + d.y * N.y;
  const sin2T = eta * eta * (1 - cosI * cosI);
  if (sin2T > 1) {
	return { x: d.x - 2*cosI*N.x, y: d.y - 2*cosI*N.y, tir: true };
  }
  const cosT = Math.sqrt(1 - sin2T);
  return {
	x: eta*d.x + (cosT - eta*cosI)*N.x,
	y: eta*d.y + (cosT - eta*cosI)*N.y,
	tir: false,
  };
}

function thickLensIntersect(p, d, obj) {
  const f = thickFrame(obj);
  let best = null;
  for (const circle of [
	{ c: { x: obj.cx1, y: obj.cy1 }, r: obj.r1, which: 1 },
	{ c: { x: obj.cx2, y: obj.cy2 }, r: obj.r2, which: 2 },
  ]) {
	const ts = rayCircle(p, d, circle.c, circle.r);
	for (const t of ts) {
	  const P = { x: p.x + t*d.x, y: p.y + t*d.y };
	  if (!thickArcFilter(P, obj, circle.which)) continue;
	  const rad = { x: (P.x - circle.c.x)/circle.r, y: (P.y - circle.c.y)/circle.r };
	  const sign = thickNormalSign(obj, circle.which);
	  const N = { x: sign*rad.x, y: sign*rad.y };
	  if (!best || t < best.t) best = { t, point: P, normal: N };
	}
  }
  if (obj.lensType === 'concave') {
	const H = obj.height / 2;
	if (H <= obj.r1 + 1e-9 && H <= obj.r2 + 1e-9) {
	  const leftB = -f.d/2 + Math.sqrt(Math.max(0, obj.r1*obj.r1 - H*H));
	  const rightB = f.d/2 - Math.sqrt(Math.max(0, obj.r2*obj.r2 - H*H));
	  for (const sign of [1, -1]) {
		const pt = { x: f.mid.x + sign*H*f.v.x, y: f.mid.y + sign*H*f.v.y };
		const hl = rayLine(p, d, pt, f.u);
		if (hl && hl.t > 1e-9) {
		  const P = { x: p.x + hl.t*d.x, y: p.y + hl.t*d.y };
		  const rel = { x: P.x - f.mid.x, y: P.y - f.mid.y };
		  const lx = rel.x*f.u.x + rel.y*f.u.y;
		  if (lx > leftB && lx < rightB) {
			if (!best || hl.t < best.t) {
			  best = { t: hl.t, point: P, normal: { x: sign*f.v.x, y: sign*f.v.y } };
			}
		  }
		}
	  }
	}
  }
  if (!best) return null;
  const dotDN = d.x*best.normal.x + d.y*best.normal.y;
  best.entering = dotDN < 0;
  return best;
}

const MAX_BOUNCE = 200;
const MAX_DIST = 5000;

function tracePath(origin, dir, intensity, objects) {
  const segments = [], hits = [];
  let p = { x: origin.x, y: origin.y };
  let d = { x: dir.x, y: dir.y };
  let inten = intensity, cumDist = 0;

  for (let b = 0; b < MAX_BOUNCE; b++) {
	let best = null;

	for (const obj of objects) {
	  if (obj.type === 'wall' || obj.type === 'detector' || obj.type === 'mirror') {
		const hit = raySegment(p, d, { x: obj.x1, y: obj.y1 }, { x: obj.x2, y: obj.y2 });
		if (hit && hit.t > 1e-7 && (!best || hit.t < best.t)) {
		  best = { t: hit.t, obj, point: { x: p.x + hit.t*d.x, y: p.y + hit.t*d.y } };
		}
	  } else if (obj.type === 'lens') {
		const lg = lensGeom(obj);
		const hl = rayLine(p, d, { x: lg.cx, y: lg.cy }, lg.v);
		if (hl && hl.t > 1e-7) {
		  const pt = { x: p.x + hl.t*d.x, y: p.y + hl.t*d.y };
		  const h = (pt.x - lg.cx)*lg.v.x + (pt.y - lg.cy)*lg.v.y;
		  if (Math.abs(h) <= lg.H/2 + 1e-9) {
			if (!best || hl.t < best.t) best = { t: hl.t, obj, point: pt, lens: lg, h };
		  }
		}
	  } else if (obj.type === 'thicklens') {
		const hit = thickLensIntersect(p, d, obj);
		if (hit && hit.t > 1e-7 && (!best || hit.t < best.t)) {
		  best = { t: hit.t, obj, point: hit.point, normal: hit.normal, entering: hit.entering };
		}
	  }
	}

	if (!best) {
	  const end = { x: p.x + d.x*MAX_DIST, y: p.y + d.y*MAX_DIST };
	  segments.push({ x0: p.x, y0: p.y, x1: end.x, y1: end.y, intensity: inten, d0: cumDist, d1: cumDist + MAX_DIST });
	  break;
	}

	segments.push({ x0: p.x, y0: p.y, x1: best.point.x, y1: best.point.y, intensity: inten, d0: cumDist, d1: cumDist + best.t });
	cumDist += best.t;
	p = best.point;

	if (best.obj.type === 'wall') break;
	if (best.obj.type === 'detector') { hits.push({ detId: best.obj.id, dist: cumDist, intensity: inten }); break; }
	if (best.obj.type === 'mirror') {
	  const a = { x: best.obj.x1, y: best.obj.y1 }, b2 = { x: best.obj.x2, y: best.obj.y2 };
	  let sx = b2.x - a.x, sy = b2.y - a.y;
	  const sl = Math.hypot(sx, sy) || 1; sx /= sl; sy /= sl;
	  const nx = -sy, ny = sx;
	  const dot = d.x*nx + d.y*ny;
	  d = { x: d.x - 2*dot*nx, y: d.y - 2*dot*ny };
	  inten *= best.obj.reflectivity;
	  if (inten < 0.004) break;
	  p = { x: p.x + d.x*1e-5, y: p.y + d.y*1e-5 };
	} else if (best.obj.type === 'lens') {
	  const lg = best.lens;
	  const aC = d.x*lg.u.x + d.y*lg.u.y;
	  const bC = d.x*lg.v.x + d.y*lg.v.y;
	  const newB = bC - Math.abs(aC)*best.h/lg.f;
	  const nd = { x: aC*lg.u.x + newB*lg.v.x, y: aC*lg.u.y + newB*lg.v.y };
	  const nl = Math.hypot(nd.x, nd.y) || 1;
	  d = { x: nd.x/nl, y: nd.y/nl };
	  p = { x: p.x + d.x*1e-5, y: p.y + d.y*1e-5 };
	} else if (best.obj.type === 'thicklens') {
	  const N_in = best.entering
		? { x: -best.normal.x, y: -best.normal.y }
		: best.normal;
	  const n1 = best.entering ? 1 : best.obj.n;
	  const n2 = best.entering ? best.obj.n : 1;
	  const ref = refract(d, N_in, n1, n2);
	  d = { x: ref.x, y: ref.y };
	  p = { x: p.x + d.x*1e-5, y: p.y + d.y*1e-5 };
	}
  }

  return { segments, hits };
}

/* ==================== SIMULATION ==================== */

function startSim() {
  const paths = [], hits = [];
  for (const obj of state.objects) {
	if (obj.type !== 'source') continue;
	const rays = generateRays(obj);
	for (const r of rays) {
	  const res = tracePath({ x: obj.x, y: obj.y }, r, 1, state.objects);
	  paths.push(res);
	  for (const h of res.hits) hits.push(h);
	}
  }
  sim.paths = paths; sim.hits = hits; sim.dist = 0; sim.running = true;
}

function clearRays() { sim.running = false; sim.paths = null; sim.hits = null; sim.dist = 0; }

function getDetectorPower(id) {
  if (!sim.hits) return 0;
  let sum = 0;
  for (const h of sim.hits) if (h.detId === id && h.dist <= sim.dist) sum += h.intensity;
  return sum;
}

/* ==================== THICK LENS FOCUS ==================== */

function computeThickFocus(obj) {
  const f = thickFrame(obj);
  if (f.d < 1e-6) return null;
  const h = 0.005;
  let p = { x: f.mid.x - 10*f.u.x + h*f.v.x, y: f.mid.y - 10*f.u.y + h*f.v.y };
  let d = { x: f.u.x, y: f.u.y };
  let lastP = null, lastD = null;
  for (let i = 0; i < 8; i++) {
	const hit = thickLensIntersect(p, d, obj);
	if (!hit) break;
	const N_in = hit.entering ? { x: -hit.normal.x, y: -hit.normal.y } : hit.normal;
	const n1 = hit.entering ? 1 : obj.n;
	const n2 = hit.entering ? obj.n : 1;
	const ref = refract(d, N_in, n1, n2);
	d = { x: ref.x, y: ref.y };
	p = { x: hit.point.x + d.x*1e-5, y: hit.point.y + d.y*1e-5 };
	lastP = hit.point; lastD = { x: d.x, y: d.y };
  }
  if (!lastP) return null;
  const denom = lastD.x * f.u.y - lastD.y * f.u.x;
  if (Math.abs(denom) < 1e-12) return null;
  const t = ((f.mid.x - lastP.x)*f.u.y - (f.mid.y - lastP.y)*f.u.x) / denom;
  if (Math.abs(t) > 1e4) return null;
  return { x: lastP.x + t*lastD.x, y: lastP.y + t*lastD.y };
}

function focalSigned(obj, fp) {
  const f = thickFrame(obj);
  return (fp.x - f.mid.x) * f.u.x + (fp.y - f.mid.y) * f.u.y;
}

/* ==================== ANCHOR POINTS ==================== */

function getAnchorPoints() {
  const pts = [];
  for (const obj of state.objects) {
	if (obj.type === 'source') {
	  pts.push({
		obj, kind: 'source',
		world: { x: obj.x, y: obj.y },
		apply: (nw) => { obj.x = nw.x; obj.y = nw.y; },
	  });
	} else if (obj.type === 'wall' || obj.type === 'detector' || obj.type === 'mirror') {
	  pts.push({
		obj, kind: 'segA',
		world: { x: obj.x1, y: obj.y1 },
		apply: (nw) => { obj.x1 = nw.x; obj.y1 = nw.y; },
	  });
	  pts.push({
		obj, kind: 'segB',
		world: { x: obj.x2, y: obj.y2 },
		apply: (nw) => { obj.x2 = nw.x; obj.y2 = nw.y; },
	  });
	} else if (obj.type === 'lens') {
	  pts.push({
		obj, kind: 'lensCenter',
		world: { x: obj.cx, y: obj.cy },
		apply: (nw) => { obj.cx = nw.x; obj.cy = nw.y; },
	  });
	} else if (obj.type === 'thicklens') {
	  const f = thickFrame(obj);
	  pts.push({
		obj, kind: 'thickMid',
		world: { x: f.mid.x, y: f.mid.y },
		apply: (nw) => {
		  const dx = nw.x - f.mid.x;
		  const dy = nw.y - f.mid.y;
		  obj.cx1 += dx; obj.cy1 += dy;
		  obj.cx2 += dx; obj.cy2 += dy;
		},
	  });
	  const oc = thickOpticalCenter(obj);
	  pts.push({
		obj, kind: 'thickOC',
		world: { x: oc.x, y: oc.y },
		apply: (nw) => {
		  const dx = nw.x - oc.x;
		  const dy = nw.y - oc.y;
		  obj.cx1 += dx; obj.cy1 += dy;
		  obj.cx2 += dx; obj.cy2 += dy;
		},
	  });
	}
  }
  return pts;
}

function findClosestAnchorScreen(sx, sy) {
  let best = null;
  const tol = 18;
  for (const a of getAnchorPoints()) {
	const s = w2s(a.world.x, a.world.y);
	const d = Math.hypot(sx - s.x, sy - s.y);
	if (d < tol && (!best || d < best.d)) best = { anchor: a, d };
  }
  return best ? best.anchor : null;
}

/* ==================== RENDERING ==================== */

function niceStep(minWorld) {
  if (minWorld <= 0) return 1;
  const exp = Math.floor(Math.log10(minWorld));
  const base = Math.pow(10, exp);
  const m = minWorld / base;
  let nice;
  if (m <= 1) nice = 1; else if (m <= 2) nice = 2; else if (m <= 5) nice = 5; else nice = 10;
  return nice * base;
}

function drawGrid() {
  const step = niceStep(35 / state.scale);
  const tl = s2w(0, 0), br = s2w(W, H);
  const xMin = Math.floor(tl.x/step)*step, xMax = Math.ceil(br.x/step)*step;
  const yMin = Math.floor(br.y/step)*step, yMax = Math.ceil(tl.y/step)*step;
  ctx.strokeStyle = '#161616'; ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = xMin; x <= xMax + 1e-9; x += step) { const p = w2s(x, 0); ctx.moveTo(p.x, 0); ctx.lineTo(p.x, H); }
  for (let y = yMin; y <= yMax + 1e-9; y += step) { const p = w2s(0, y); ctx.moveTo(0, p.y); ctx.lineTo(W, p.y); }
  ctx.stroke();
  const origin = w2s(0, 0);
  ctx.strokeStyle = '#3a3a3a'; ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, origin.y); ctx.lineTo(W, origin.y);
  ctx.moveTo(origin.x, 0); ctx.lineTo(origin.x, H);
  ctx.stroke();
  ctx.strokeStyle = '#666'; ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = xMin; x <= xMax + 1e-9; x += step) {
	if (Math.abs(x) < 1e-9) continue;
	const p = w2s(x, 0); ctx.moveTo(p.x, origin.y - 4); ctx.lineTo(p.x, origin.y + 4);
  }
  for (let y = yMin; y <= yMax + 1e-9; y += step) {
	if (Math.abs(y) < 1e-9) continue;
	const p = w2s(0, y); ctx.moveTo(origin.x - 4, p.y); ctx.lineTo(origin.x + 4, p.y);
  }
  ctx.stroke();
  ctx.fillStyle = '#777'; ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let x = xMin; x <= xMax + 1e-9; x += step) {
	if (Math.abs(x) < 1e-9) continue;
	const p = w2s(x, 0); ctx.fillText(formatNum(x), p.x, origin.y + 7);
  }
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let y = yMin; y <= yMax + 1e-9; y += step) {
	if (Math.abs(y) < 1e-9) continue;
	const p = w2s(0, y); ctx.fillText(formatNum(y), origin.x - 7, p.y);
  }
}

function drawRays() {
  if (!sim.paths) return;
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';
  for (const path of sim.paths) {
	for (const seg of path.segments) {
	  if (seg.d0 >= sim.dist) continue;
	  const d1 = Math.min(seg.d1, sim.dist);
	  const total = seg.d1 - seg.d0;
	  const frac = total > 1e-9 ? (d1 - seg.d0)/total : 0;
	  const endX = seg.x0 + (seg.x1 - seg.x0)*frac;
	  const endY = seg.y0 + (seg.y1 - seg.y0)*frac;
	  const p0 = w2s(seg.x0, seg.y0), p1 = w2s(endX, endY);
	  const alpha = clamp(seg.intensity, 0.08, 1);
	  ctx.strokeStyle = `rgba(255, 244, 170, ${alpha})`;
	  ctx.lineWidth = 1.5;
	  ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.stroke();
	}
  }
  ctx.restore();
}

function drawObjects() {
  for (const obj of state.objects) {
	const sel = state.selected.has(obj.id);
	if (obj.type === 'source') drawSource(obj, sel);
	else if (obj.type === 'wall') drawSegmentObj(obj, sel, '#888', 3);
	else if (obj.type === 'mirror') drawSegmentObj(obj, sel, '#4dd', 3);
	else if (obj.type === 'detector') drawDetector(obj, sel);
	else if (obj.type === 'lens') drawLens(obj, sel);
	else if (obj.type === 'thicklens') drawThickLens(obj, sel);
  }
}

function drawSource(obj, selected) {
  const p = w2s(obj.x, obj.y);
  ctx.save();
  ctx.beginPath(); ctx.arc(p.x, p.y, 6, 0, Math.PI*2);
  ctx.fillStyle = '#ffffcc'; ctx.shadowColor = '#ffffaa'; ctx.shadowBlur = 14; ctx.fill();
  ctx.restore();
  if (selected) {
	ctx.strokeStyle = '#4af'; ctx.lineWidth = 2;
	ctx.beginPath(); ctx.arc(p.x, p.y, 10, 0, Math.PI*2); ctx.stroke();
  }
}

function drawSegmentObj(obj, selected, color, width) {
  const a = w2s(obj.x1, obj.y1), b = w2s(obj.x2, obj.y2);
  ctx.save();
  ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.stroke();
  if (selected) {
	ctx.strokeStyle = '#4af'; ctx.lineWidth = 1; ctx.setLineDash([4,4]);
	ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
	ctx.setLineDash([]);
	for (const p of [a, b]) { ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, Math.PI*2); ctx.fillStyle = '#4af'; ctx.fill(); }
  }
  ctx.restore();
}

function drawDetector(obj, selected) {
  const power = getDetectorPower(obj.id);
  const pc = clamp(power, 0, 1);
  const r = Math.round(80 + 175 * pc);
  const color = `rgb(${r},0,0)`;
  const a = w2s(obj.x1, obj.y1), b = w2s(obj.x2, obj.y2);
  ctx.save();
  ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = color; ctx.lineWidth = 4; ctx.lineCap = 'round'; ctx.stroke();
  const mx = (a.x + b.x)/2, my = (a.y + b.y)/2;
  ctx.fillStyle = '#ddd'; ctx.font = '12px system-ui, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
  ctx.fillText(power.toFixed(2), mx, my - 9);
  if (selected) {
	ctx.strokeStyle = '#4af'; ctx.lineWidth = 1; ctx.setLineDash([4,4]);
	ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
	ctx.setLineDash([]);
	for (const p of [a, b]) { ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, Math.PI*2); ctx.fillStyle = '#4af'; ctx.fill(); }
  }
  ctx.restore();
}

function arcThrough(p1, p2, p3, n) {
  n = n || 24;
  const ax = p1.x, ay = p1.y, bx = p2.x, by = p2.y, cx = p3.x, cy = p3.y;
  const d = 2*(ax*(by-cy) + bx*(cy-ay) + cx*(ay-by));
  if (Math.abs(d) < 1e-9) return [p1, p2, p3];
  const ux = ((ax*ax+ay*ay)*(by-cy) + (bx*bx+by*by)*(cy-ay) + (cx*cx+cy*cy)*(ay-by)) / d;
  const uy = ((ax*ax+ay*ay)*(cx-bx) + (bx*bx+by*by)*(ax-cx) + (cx*cx+cy*cy)*(bx-ax)) / d;
  const r = Math.hypot(ax-ux, ay-uy);
  const a1 = Math.atan2(ay-uy, ax-ux);
  const a2 = Math.atan2(by-uy, bx-ux);
  const a3 = Math.atan2(cy-uy, cx-ux);
  const norm = a => { while (a < 0) a += 2*Math.PI; while (a >= 2*Math.PI) a -= 2*Math.PI; return a; };
  const d12 = norm(a2-a1), d13 = norm(a3-a1);
  const sweep = d12 < d13 ? d13 : d13 - 2*Math.PI;
  const pts = [];
  for (let i = 0; i <= n; i++) {
	const a = a1 + sweep * i / n;
	pts.push({ x: ux + r*Math.cos(a), y: uy + r*Math.sin(a) });
  }
  return pts;
}

function drawLens(obj, selected) {
  const u = { x: Math.cos(obj.axis), y: Math.sin(obj.axis) };
  const v = { x: -Math.sin(obj.axis), y: Math.cos(obj.axis) };
  const f = obj.focal, halfH = obj.height/2, s = 0.1;
  const P = (a, b) => ({ x: obj.cx + a*u.x + b*v.x, y: obj.cy + a*u.y + b*v.y });
  let leftPts, rightPts;
  if (!obj.concave) {
	const T = P(0, halfH), B = P(0, -halfH);
	leftPts = arcThrough(T, P(-s, 0), B);
	rightPts = arcThrough(T, P(s, 0), B);
  } else {
	const TL = P(-s, halfH), BL = P(-s, -halfH);
	const TR = P(s, halfH), BR = P(s, -halfH);
	leftPts = arcThrough(TL, P(-s/2, 0), BL);
	rightPts = arcThrough(TR, P(s/2, 0), BR);
  }
  const all = [...leftPts, ...rightPts.slice().reverse()];
  ctx.save();
  ctx.beginPath();
  const first = w2s(all[0].x, all[0].y); ctx.moveTo(first.x, first.y);
  for (let i = 1; i < all.length; i++) { const p = w2s(all[i].x, all[i].y); ctx.lineTo(p.x, p.y); }
  ctx.closePath();
  ctx.fillStyle = 'rgba(120, 200, 255, 0.32)'; ctx.fill();
  ctx.strokeStyle = '#7cf'; ctx.lineWidth = 1.5; ctx.stroke();
  const L = Math.max(Math.abs(f)*1.25, obj.height, 1.2);
  const g1 = w2s(P(-L, 0).x, P(-L, 0).y), g2 = w2s(P(L, 0).x, P(L, 0).y);
  ctx.setLineDash([5,5]); ctx.strokeStyle = 'rgba(150, 150, 150, 0.5)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(g1.x, g1.y); ctx.lineTo(g2.x, g2.y); ctx.stroke(); ctx.setLineDash([]);
  const fp = P(f, 0), sfp = w2s(fp.x, fp.y);
  ctx.beginPath(); ctx.arc(sfp.x, sfp.y, 3, 0, Math.PI*2); ctx.fillStyle = '#aaa'; ctx.fill();
  const cp = w2s(obj.cx, obj.cy);
  ctx.beginPath(); ctx.arc(cp.x, cp.y, 2.5, 0, Math.PI*2); ctx.fillStyle = '#7cf'; ctx.fill();
  if (selected) {
	ctx.strokeStyle = '#4af'; ctx.lineWidth = 2; ctx.setLineDash([4,4]);
	ctx.beginPath(); ctx.arc(cp.x, cp.y, 9, 0, Math.PI*2); ctx.stroke(); ctx.setLineDash([]);
  }
  ctx.restore();
}

/* -------- Thick lens -------- */

function circleIntersections(c1, r1, c2, r2) {
  const dx = c2.x - c1.x, dy = c2.y - c1.y;
  const d = Math.hypot(dx, dy);
  if (d > r1 + r2 - 1e-9 || d < Math.abs(r1 - r2) + 1e-9 || d < 1e-9) return [];
  const a = (r1*r1 - r2*r2 + d*d) / (2*d);
  const h = Math.sqrt(Math.max(0, r1*r1 - a*a));
  const mx = c1.x + a*dx/d, my = c1.y + a*dy/d;
  const rx = -dy*h/d, ry = dx*h/d;
  return [{ x: mx + rx, y: my + ry }, { x: mx - rx, y: my - ry }];
}

function arcBetween(center, r, p1, p2, insideTest, n) {
  const a1 = Math.atan2(p1.y - center.y, p1.x - center.x);
  const a2 = Math.atan2(p2.y - center.y, p2.x - center.x);
  let da = a2 - a1;
  while (da < 0) da += 2*Math.PI;
  const midA = a1 + da/2;
  const midP = { x: center.x + r*Math.cos(midA), y: center.y + r*Math.sin(midA) };
  if (!insideTest(midP)) da -= 2*Math.PI;
  const pts = [];
  for (let i = 0; i <= n; i++) {
	const a = a1 + da * i / n;
	pts.push({ x: center.x + r*Math.cos(a), y: center.y + r*Math.sin(a) });
  }
  return pts;
}

function thickLensPolygon(obj) {
  if (obj.lensType === 'concave') {
	const f = thickFrame(obj);
	const H = Math.min(obj.height/2, obj.r1, obj.r2);
	const pts = [];
	const aMax1 = Math.asin(clamp(H / obj.r1, 0, 1));
	for (let i = 0; i <= 20; i++) {
	  const a = -aMax1 + 2*aMax1 * i / 20;
	  const ca = Math.cos(a), sa = Math.sin(a);
	  pts.push({
		x: obj.cx1 + obj.r1*(ca*f.u.x + sa*f.v.x),
		y: obj.cy1 + obj.r1*(ca*f.u.y + sa*f.v.y),
	  });
	}
	const aMax2 = Math.asin(clamp(H / obj.r2, 0, 1));
	for (let i = 0; i <= 20; i++) {
	  const a = Math.PI - aMax2 + 2*aMax2 * i / 20;
	  const ca = Math.cos(a), sa = Math.sin(a);
	  pts.push({
		x: obj.cx2 + obj.r2*(ca*f.u.x + sa*f.v.x),
		y: obj.cy2 + obj.r2*(ca*f.u.y + sa*f.v.y),
	  });
	}
	return pts;
  }

  const inters = circleIntersections(
	{ x: obj.cx1, y: obj.cy1 }, obj.r1,
	{ x: obj.cx2, y: obj.cy2 }, obj.r2
  );
  if (inters.length < 2) return [];

  const I1 = inters[0], I2 = inters[1];
  let testC1, testC2;
  if (obj.lensType === 'convex') {
	testC1 = P => Math.hypot(P.x - obj.cx2, P.y - obj.cy2) <= obj.r2 + 1e-6;
	testC2 = P => Math.hypot(P.x - obj.cx1, P.y - obj.cy1) <= obj.r1 + 1e-6;
  } else if (obj.sector === 'c1') {
	testC1 = P => Math.hypot(P.x - obj.cx2, P.y - obj.cy2) >= obj.r2 - 1e-6;
	testC2 = P => Math.hypot(P.x - obj.cx1, P.y - obj.cy1) <= obj.r1 + 1e-6;
  } else {
	testC1 = P => Math.hypot(P.x - obj.cx2, P.y - obj.cy2) <= obj.r2 + 1e-6;
	testC2 = P => Math.hypot(P.x - obj.cx1, P.y - obj.cy1) >= obj.r1 - 1e-6;
  }

  const arc1 = arcBetween({ x: obj.cx1, y: obj.cy1 }, obj.r1, I1, I2, testC1, 24);
  const arc2 = arcBetween({ x: obj.cx2, y: obj.cy2 }, obj.r2, I2, I1, testC2, 24);
  return [...arc1, ...arc2];
}

function drawThickLens(obj, selected) {
  const f = thickFrame(obj);
  const poly = thickLensPolygon(obj);
  ctx.save();

  if (poly.length > 2) {
	ctx.beginPath();
	const p0 = w2s(poly[0].x, poly[0].y);
	ctx.moveTo(p0.x, p0.y);
	for (let i = 1; i < poly.length; i++) {
	  const p = w2s(poly[i].x, poly[i].y);
	  ctx.lineTo(p.x, p.y);
	}
	ctx.closePath();
	ctx.fillStyle = 'rgba(120, 200, 255, 0.30)';
	ctx.fill();
	ctx.strokeStyle = '#7cf';
	ctx.lineWidth = 1.5;
	ctx.stroke();
  }

  for (const c of [{ cx: obj.cx1, cy: obj.cy1, r: obj.r1 }, { cx: obj.cx2, cy: obj.cy2, r: obj.r2 }]) {
	const cp = w2s(c.cx, c.cy);
	ctx.beginPath();
	ctx.arc(cp.x, cp.y, c.r * state.scale, 0, Math.PI*2);
	ctx.strokeStyle = 'rgba(120, 200, 255, 0.20)';
	ctx.lineWidth = 1;
	ctx.setLineDash([3, 5]);
	ctx.stroke();
	ctx.setLineDash([]);
  }

  const L = Math.max(obj.r1, obj.r2, f.d) * 1.4;
  const g1 = w2s(f.mid.x - L*f.u.x, f.mid.y - L*f.u.y);
  const g2 = w2s(f.mid.x + L*f.u.x, f.mid.y + L*f.u.y);
  ctx.setLineDash([5,5]);
  ctx.strokeStyle = 'rgba(150,150,150,0.5)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(g1.x, g1.y); ctx.lineTo(g2.x, g2.y); ctx.stroke();
  ctx.setLineDash([]);

  const fp = computeThickFocus(obj);
  if (fp) {
	const sgn = focalSigned(obj, fp);
	const sfp = w2s(fp.x, fp.y);
	ctx.beginPath();
	ctx.arc(sfp.x, sfp.y, 3, 0, Math.PI*2);
	if (sgn > 0) { ctx.fillStyle = '#aaa'; ctx.fill(); }
	else { ctx.strokeStyle = '#aaa'; ctx.lineWidth = 1.5; ctx.stroke(); }
  }

  const midS = w2s(f.mid.x, f.mid.y);
  ctx.beginPath();
  ctx.arc(midS.x, midS.y, 2.5, 0, Math.PI*2);
  ctx.fillStyle = '#7cf';
  ctx.fill();

  // Optical center: blue and semi-transparent, matching the lens fill
  const oc = thickOpticalCenter(obj);
  const ocS = w2s(oc.x, oc.y);
  ctx.beginPath();
  ctx.arc(ocS.x, ocS.y, 3.5, 0, Math.PI*2);
  ctx.fillStyle = 'rgba(120, 200, 255, 0.45)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(ocS.x, ocS.y, 5.5, 0, Math.PI*2);
  ctx.strokeStyle = 'rgba(120, 200, 255, 0.75)';
  ctx.lineWidth = 1;
  ctx.stroke();

  if (selected) {
	ctx.strokeStyle = '#4af';
	ctx.lineWidth = 2;
	ctx.setLineDash([4,4]);
	ctx.beginPath();
	ctx.arc(midS.x, midS.y, 10, 0, Math.PI*2);
	ctx.stroke();
	ctx.setLineDash([]);

	const hr = rotationHandlePos(obj);
	const hrS = w2s(hr.x, hr.y);
	ctx.beginPath();
	ctx.arc(hrS.x, hrS.y, 6, 0, Math.PI*2);
	ctx.fillStyle = 'rgba(74, 170, 255, 0.4)';
	ctx.fill();
	ctx.strokeStyle = '#4af';
	ctx.lineWidth = 1.5;
	ctx.stroke();
	ctx.beginPath();
	ctx.moveTo(midS.x, midS.y);
	ctx.lineTo(hrS.x, hrS.y);
	ctx.strokeStyle = 'rgba(74, 170, 255, 0.5)';
	ctx.lineWidth = 1;
	ctx.stroke();
  }

  ctx.restore();
}

function rotationHandlePos(obj) {
  const f = thickFrame(obj);
  const dist = Math.max(obj.r1, obj.r2) * 0.7 + 0.8;
  return { x: f.mid.x + f.v.x * dist, y: f.mid.y + f.v.y * dist };
}

/* -------- Preview -------- */

function drawPreview() {
  if (!state.placing) return;
  const pl = state.placing;
  ctx.save();
  ctx.globalAlpha = 0.5;

  if (pl.type === 'wall' || pl.type === 'detector' || pl.type === 'mirror') {
	if (!pl.p1) { ctx.restore(); return; }
	const end = pl.p2 || state.mouseWorld;
	const a = w2s(pl.p1.x, pl.p1.y), b = w2s(end.x, end.y);
	ctx.strokeStyle = pl.type === 'wall' ? '#888' : pl.type === 'mirror' ? '#4dd' : '#a00';
	ctx.lineWidth = 3;
	ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  } else if (pl.type === 'lens') {
	if (!pl.p1) { ctx.restore(); return; }
	const focus = pl.p2 || state.mouseWorld;
	const dx = focus.x - pl.p1.x, dy = focus.y - pl.p1.y;
	const focal = Math.hypot(dx, dy);
	if (focal > 0.01) drawLens({ cx: pl.p1.x, cy: pl.p1.y, axis: Math.atan2(dy, dx), focal, concave: false, height: 2 }, false);
  } else if (pl.type === 'thicklens') {
	drawThickPreview(pl);
  }
  ctx.restore();
}

function drawThickPreview(pl) {
  const m = state.mouseWorld;
  ctx.save();
  ctx.globalAlpha = 0.5;
  ctx.setLineDash([4, 4]);

  if (pl.step === 2 && pl.p1) {
	const r = Math.hypot(m.x - pl.p1.x, m.y - pl.p1.y);
	const cp = w2s(pl.p1.x, pl.p1.y);
	ctx.strokeStyle = '#7cf'; ctx.lineWidth = 1.5;
	ctx.beginPath(); ctx.arc(cp.x, cp.y, r * state.scale, 0, Math.PI*2); ctx.stroke();
  } else if (pl.step === 3 && pl.p1 && pl.p2) {
	const r1 = Math.hypot(pl.p2.x - pl.p1.x, pl.p2.y - pl.p1.y);
	const cp = w2s(pl.p1.x, pl.p1.y);
	ctx.strokeStyle = '#7cf'; ctx.lineWidth = 1.5;
	ctx.beginPath(); ctx.arc(cp.x, cp.y, r1 * state.scale, 0, Math.PI*2); ctx.stroke();
	const cp2 = w2s(m.x, m.y);
	ctx.beginPath(); ctx.arc(cp2.x, cp2.y, 3, 0, Math.PI*2); ctx.fillStyle = '#7cf'; ctx.fill();
  } else if (pl.step === 4 && pl.p1 && pl.p2 && pl.p3) {
	const r1 = Math.hypot(pl.p2.x - pl.p1.x, pl.p2.y - pl.p1.y);
	const cp = w2s(pl.p1.x, pl.p1.y);
	ctx.strokeStyle = '#7cf'; ctx.lineWidth = 1.5;
	ctx.beginPath(); ctx.arc(cp.x, cp.y, r1 * state.scale, 0, Math.PI*2); ctx.stroke();
	const r2 = Math.hypot(m.x - pl.p3.x, m.y - pl.p3.y);
	const cp2 = w2s(pl.p3.x, pl.p3.y);
	ctx.beginPath(); ctx.arc(cp2.x, cp2.y, r2 * state.scale, 0, Math.PI*2); ctx.stroke();
  } else if (pl.step === 5 && pl.circles) {
	const { c1, r1, c2, r2 } = pl.circles;
	drawSectorHighlight(c1, r1, c2, r2, 'both', 'rgba(100, 200, 100, 0.35)');
	drawSectorHighlight(c1, r1, c2, r2, 'c1', 'rgba(200, 180, 100, 0.35)');
	drawSectorHighlight(c1, r1, c2, r2, 'c2', 'rgba(100, 150, 220, 0.35)');
	for (const c of [{ c: c1, r: r1 }, { c: c2, r: r2 }]) {
	  const cp = w2s(c.c.x, c.c.y);
	  ctx.strokeStyle = '#7cf'; ctx.lineWidth = 1.5;
	  ctx.beginPath(); ctx.arc(cp.x, cp.y, c.r * state.scale, 0, Math.PI*2); ctx.stroke();
	}
  } else if (pl.step === 6 && pl.circles) {
	const { c1, r1, c2, r2 } = pl.circles;
	const f = thickFrame({ cx1: c1.x, cy1: c1.y, cx2: c2.x, cy2: c2.y });
	const rel = { x: m.x - f.mid.x, y: m.y - f.mid.y };
	const ly = Math.abs(rel.x * f.v.x + rel.y * f.v.y);
	const H = clamp(2 * ly, 0.2, 2 * Math.min(r1, r2));
	const preview = {
	  type: 'thicklens', lensType: 'concave',
	  cx1: c1.x, cy1: c1.y, r1, cx2: c2.x, cy2: c2.y, r2,
	  n: 1.5, height: H, sector: 'both',
	};
	const poly = thickLensPolygon(preview);
	if (poly.length > 2) {
	  ctx.beginPath();
	  const p0 = w2s(poly[0].x, poly[0].y); ctx.moveTo(p0.x, p0.y);
	  for (let i = 1; i < poly.length; i++) { const p = w2s(poly[i].x, poly[i].y); ctx.lineTo(p.x, p.y); }
	  ctx.closePath();
	  ctx.fillStyle = 'rgba(120, 200, 255, 0.30)'; ctx.fill();
	  ctx.strokeStyle = '#7cf'; ctx.lineWidth = 1.5; ctx.stroke();
	}
	for (const c of [{ c: c1, r: r1 }, { c: c2, r: r2 }]) {
	  const cp = w2s(c.c.x, c.c.y);
	  ctx.strokeStyle = 'rgba(120, 200, 255, 0.4)'; ctx.lineWidth = 1;
	  ctx.beginPath(); ctx.arc(cp.x, cp.y, c.r * state.scale, 0, Math.PI*2); ctx.stroke();
	}
  }
  ctx.restore();
}

function drawSectorHighlight(c1, r1, c2, r2, sector, fillStyle) {
  ctx.save();
  ctx.fillStyle = fillStyle;
  const inters = circleIntersections(c1, r1, c2, r2);
  if (inters.length < 2) { ctx.restore(); return; }
  const I1 = inters[0], I2 = inters[1];
  let arc1, arc2;
  if (sector === 'both') {
	arc1 = arcBetween(c1, r1, I1, I2, P => Math.hypot(P.x - c2.x, P.y - c2.y) <= r2 + 1e-6, 20);
	arc2 = arcBetween(c2, r2, I2, I1, P => Math.hypot(P.x - c1.x, P.y - c1.y) <= r1 + 1e-6, 20);
  } else if (sector === 'c1') {
	arc1 = arcBetween(c1, r1, I1, I2, P => Math.hypot(P.x - c2.x, P.y - c2.y) >= r2 - 1e-6, 20);
	arc2 = arcBetween(c2, r2, I2, I1, P => Math.hypot(P.x - c1.x, P.y - c1.y) <= r1 + 1e-6, 20);
  } else {
	arc1 = arcBetween(c1, r1, I1, I2, P => Math.hypot(P.x - c2.x, P.y - c2.y) <= r2 + 1e-6, 20);
	arc2 = arcBetween(c2, r2, I2, I1, P => Math.hypot(P.x - c1.x, P.y - c1.y) >= r1 - 1e-6, 20);
  }
  const all = [...arc1, ...arc2];
  ctx.beginPath();
  const p0 = w2s(all[0].x, all[0].y); ctx.moveTo(p0.x, p0.y);
  for (let i = 1; i < all.length; i++) { const p = w2s(all[i].x, all[i].y); ctx.lineTo(p.x, p.y); }
  ctx.closePath(); ctx.fill();
  ctx.restore();
}

function drawBoxSelect() {
  if (!state.box) return;
  const b = state.box;
  const x1 = Math.min(b.startX, b.endX), y1 = Math.min(b.startY, b.endY);
  const w = Math.abs(b.endX - b.startX), h = Math.abs(b.endY - b.startY);
  ctx.save();
  ctx.strokeStyle = '#4af'; ctx.lineWidth = 1; ctx.setLineDash([4,4]);
  ctx.strokeRect(x1, y1, w, h);
  ctx.fillStyle = 'rgba(74, 170, 255, 0.08)'; ctx.fillRect(x1, y1, w, h);
  ctx.restore();
}

/* -------- Distance tool overlay -------- */

function drawDistanceOverlay() {
  if (state.tool !== 'distance') return;
  const anchors = getAnchorPoints();
  for (const a of anchors) {
	const s = w2s(a.world.x, a.world.y);
	ctx.beginPath();
	ctx.arc(s.x, s.y, 4, 0, Math.PI*2);
	ctx.fillStyle = 'rgba(255, 220, 80, 0.5)';
	ctx.fill();
	ctx.strokeStyle = 'rgba(255, 220, 80, 0.9)';
	ctx.lineWidth = 1;
	ctx.stroke();
  }
  if (state.distanceP1) {
	const p1 = state.distanceP1;
	const sp1 = w2s(p1.world.x, p1.world.y);
	ctx.beginPath();
	ctx.arc(sp1.x, sp1.y, 7, 0, Math.PI*2);
	ctx.strokeStyle = '#4af';
	ctx.lineWidth = 2;
	ctx.stroke();

	const mx = state.mouseScreen.x, my = state.mouseScreen.y;
	ctx.save();
	ctx.strokeStyle = 'rgba(74, 170, 255, 0.5)';
	ctx.lineWidth = 1;
	ctx.setLineDash([4, 4]);
	ctx.beginPath();
	ctx.moveTo(sp1.x, sp1.y);
	ctx.lineTo(mx, my);
	ctx.stroke();
	ctx.setLineDash([]);
	const d = Math.hypot(state.mouseWorld.x - p1.world.x, state.mouseWorld.y - p1.world.y);
	const midX = (sp1.x + mx) / 2;
	const midY = (sp1.y + my) / 2;
	ctx.fillStyle = '#ddd';
	ctx.font = '12px system-ui, sans-serif';
	ctx.textAlign = 'center';
	ctx.textBaseline = 'bottom';
	ctx.fillText(d.toFixed(2), midX, midY - 6);
	ctx.restore();
  }
  const hov = findClosestAnchorScreen(state.mouseScreen.x, state.mouseScreen.y);
  if (hov) {
	const s = w2s(hov.world.x, hov.world.y);
	ctx.beginPath();
	ctx.arc(s.x, s.y, 8, 0, Math.PI*2);
	ctx.strokeStyle = '#fff';
	ctx.lineWidth = 2;
	ctx.stroke();
  }
}

/* -------- Thick lens focal length tooltip -------- */

function drawThickTooltip() {
  if (state.tool !== 'select' || state.dragging || state.rotating || state.box || state.placing || state.panning) return;
  const mx = state.mouseScreen.x, my = state.mouseScreen.y;
  const world = s2w(mx, my);
  let hovered = null;
  for (let i = state.objects.length - 1; i >= 0; i--) {
	const obj = state.objects[i];
	if (obj.type === 'thicklens' && insideThick(world, obj)) { hovered = obj; break; }
  }
  if (!hovered) return;

  const fp = computeThickFocus(hovered);
  let text;
  if (fp) {
	const focal = focalSigned(hovered, fp);
	text = `f = ${focal.toFixed(2)}`;
  } else {
	text = 'f = —';
  }
  drawTooltipBox(mx + 15, my + 15, text);
}

function drawTooltipBox(x, y, text) {
  ctx.save();
  ctx.font = '13px system-ui, sans-serif';
  const metrics = ctx.measureText(text);
  const tw = metrics.width + 16;
  const th = 26;
  ctx.fillStyle = 'rgba(20, 20, 20, 0.92)';
  ctx.beginPath();
  ctx.rect(x, y, tw, th);
  ctx.fill();
  ctx.strokeStyle = '#4af';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = '#ddd';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + 8, y + th / 2);
  ctx.restore();
}

function render() {
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  drawGrid(); drawRays(); drawObjects(); drawPreview(); drawBoxSelect();
  drawDistanceOverlay();
  drawThickTooltip();
}

/* ==================== SNAPPING ==================== */

function snapToOpticalAxis(world, excludeId) {
  let best = null;
  for (const obj of state.objects) {
	if (obj.id === excludeId) continue;
	let line = null;
	if (obj.type === 'lens') {
	  line = { p: { x: obj.cx, y: obj.cy }, dir: { x: Math.cos(obj.axis), y: Math.sin(obj.axis) } };
	} else if (obj.type === 'thicklens') {
	  const f = thickFrame(obj);
	  if (f.d > 1e-6) line = { p: f.mid, dir: f.u };
	}
	if (!line) continue;
	const dx = world.x - line.p.x, dy = world.y - line.p.y;
	const t = dx * line.dir.x + dy * line.dir.y;
	const proj = { x: line.p.x + t * line.dir.x, y: line.p.y + t * line.dir.y };
	const d = Math.hypot(world.x - proj.x, world.y - proj.y);
	if (d < 0.3 && (!best || d < best.dist)) best = { x: proj.x, y: proj.y, dist: d };
  }
  return best;
}

function snapPoint(world, excludeId, useOpticalAxis) {
  let best = null;
  const ix = Math.round(world.x), iy = Math.round(world.y);
  const di = Math.hypot(world.x - ix, world.y - iy);
  if (di < 0.3) best = { x: ix, y: iy, dist: di };
  if (useOpticalAxis) {
	const g = snapToOpticalAxis(world, excludeId);
	if (g && (!best || g.dist < best.dist)) best = g;
  }
  return best ? { x: best.x, y: best.y } : { x: world.x, y: world.y };
}

/* ==================== INTERACTION ==================== */

function hitTest(sx, sy) {
  for (let i = state.objects.length - 1; i >= 0; i--) {
	if (hitObject(state.objects[i], sx, sy)) return state.objects[i];
  }
  return null;
}

function hitObject(obj, sx, sy) {
  const world = s2w(sx, sy);
  if (obj.type === 'source') {
	const p = w2s(obj.x, obj.y);
	return Math.hypot(p.x - sx, p.y - sy) < 12;
  }
  if (obj.type === 'wall' || obj.type === 'detector' || obj.type === 'mirror') {
	const a = w2s(obj.x1, obj.y1), b = w2s(obj.x2, obj.y2);
	return distToSegment(sx, sy, a.x, a.y, b.x, b.y) < 8;
  }
  if (obj.type === 'lens') {
	const c = w2s(obj.cx, obj.cy);
	if (Math.hypot(c.x - sx, c.y - sy) < 10) return true;
	const fx = obj.cx + Math.cos(obj.axis) * obj.focal;
	const fy = obj.cy + Math.sin(obj.axis) * obj.focal;
	const f = w2s(fx, fy);
	if (Math.hypot(f.x - sx, f.y - sy) < 10) return true;
	const v = { x: -Math.sin(obj.axis), y: Math.cos(obj.axis) };
	const halfH = obj.height / 2;
	const a = w2s(obj.cx - v.x * halfH, obj.cy - v.y * halfH);
	const b = w2s(obj.cx + v.x * halfH, obj.cy + v.y * halfH);
	return distToSegment(sx, sy, a.x, a.y, b.x, b.y) < 8;
  }
  if (obj.type === 'thicklens') {
	if (insideThick(world, obj)) return true;
	for (const c of [{ cx: obj.cx1, cy: obj.cy1, r: obj.r1 }, { cx: obj.cx2, cy: obj.cy2, r: obj.r2 }]) {
	  const dist = Math.abs(Math.hypot(world.x - c.cx, world.y - c.cy) - c.r);
	  if (dist < 0.15) return true;
	}
	const f = thickFrame(obj);
	if (Math.hypot(world.x - f.mid.x, world.y - f.mid.y) < 0.3) return true;
  }
  return false;
}

function getSnapPoint(obj, mouse) {
  if (obj.type === 'source') return { x: obj.x, y: obj.y };
  if (obj.type === 'lens') {
	const c = { x: obj.cx, y: obj.cy };
	const fx = obj.cx + Math.cos(obj.axis) * obj.focal;
	const fy = obj.cy + Math.sin(obj.axis) * obj.focal;
	return dist2(mouse, c) < dist2(mouse, { x: fx, y: fy }) ? c : { x: fx, y: fy };
  }
  if (obj.type === 'thicklens') {
	const f = thickFrame(obj);
	return { x: f.mid.x, y: f.mid.y };
  }
  const a = { x: obj.x1, y: obj.y1 };
  const b = { x: obj.x2, y: obj.y2 };
  return dist2(mouse, a) < dist2(mouse, b) ? a : b;
}

function moveObject(obj, dx, dy) {
  if (obj.type === 'source') { obj.x += dx; obj.y += dy; }
  else if (obj.type === 'lens') { obj.cx += dx; obj.cy += dy; }
  else if (obj.type === 'thicklens') {
	obj.cx1 += dx; obj.cy1 += dy;
	obj.cx2 += dx; obj.cy2 += dy;
  }
  else { obj.x1 += dx; obj.y1 += dy; obj.x2 += dx; obj.y2 += dy; }
}

function objectCenterScreen(obj) {
  if (obj.type === 'source') return w2s(obj.x, obj.y);
  if (obj.type === 'lens') return w2s(obj.cx, obj.cy);
  if (obj.type === 'thicklens') { const f = thickFrame(obj); return w2s(f.mid.x, f.mid.y); }
  return w2s((obj.x1 + obj.x2) / 2, (obj.y1 + obj.y2) / 2);
}

function pushObj(obj) {
  const prev = snapshot();
  obj.id = state.nextId++;
  state.objects.push(obj);
  state.selected = new Set([obj.id]);
  commit(prev);
  renderParams();
}

canvas.addEventListener('contextmenu', e => e.preventDefault());

canvas.addEventListener('mousedown', (e) => {
  if (e.button === 2) {
	state.panning = { x: e.clientX, y: e.clientY, camX: state.camX, camY: state.camY };
	return;
  }
  if (e.button !== 0) return;
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  const world = s2w(sx, sy);
  state.mouseWorld = world;

  if (state.tool === 'select') {
	for (const id of state.selected) {
	  const obj = state.objects.find(o => o.id === id);
	  if (obj && obj.type === 'thicklens') {
		const hr = rotationHandlePos(obj);
		const hrS = w2s(hr.x, hr.y);
		if (Math.hypot(hrS.x - sx, hrS.y - sy) < 10) {
		  const f = thickFrame(obj);
		  state.rotating = {
			obj, mid: f.mid,
			startAngle: Math.atan2(world.y - f.mid.y, world.x - f.mid.x),
			startObjs: JSON.parse(JSON.stringify(state.objects)),
			snap: snapshot(),
		  };
		  return;
		}
	  }
	}

	const hit = hitTest(sx, sy);
	if (hit) {
	  if (e.ctrlKey) {
		if (state.selected.has(hit.id)) state.selected.delete(hit.id);
		else state.selected.add(hit.id);
	  } else if (!state.selected.has(hit.id)) {
		state.selected = new Set([hit.id]);
	  }
	  if (state.selected.has(hit.id)) {
		state.dragging = {
		  startWorld: { x: world.x, y: world.y },
		  primaryId: hit.id,
		  snap: snapshot(),
		  startObjects: JSON.parse(JSON.stringify(state.objects)),
		};
	  }
	  renderParams();
	} else {
	  if (!e.ctrlKey) state.selected.clear();
	  state.box = { startX: sx, startY: sy, endX: sx, endY: sy, ctrl: e.ctrlKey };
	  renderParams();
	}
  } else if (state.tool === 'distance') {
	handleDistanceClick(sx, sy);
  } else {
	handlePlacement(world);
  }
});

window.addEventListener('mousemove', (e) => {
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  state.mouseScreen = { x: sx, y: sy };
  state.mouseWorld = s2w(sx, sy);

  if (state.panning) {
	const dx = e.clientX - state.panning.x, dy = e.clientY - state.panning.y;
	state.camX = state.panning.camX - dx / state.scale;
	state.camY = state.panning.camY + dy / state.scale;
	return;
  }

  if (state.rotating) {
	const r = state.rotating;
	const curAngle = Math.atan2(state.mouseWorld.y - r.mid.y, state.mouseWorld.x - r.mid.x);
	const dAngle = curAngle - r.startAngle;
	const objs = JSON.parse(JSON.stringify(r.startObjs));
	const obj = objs.find(o => o.id === r.obj.id);
	if (obj) {
	  const rot = (px, py) => {
		const dx = px - r.mid.x, dy = py - r.mid.y;
		const c = Math.cos(dAngle), s = Math.sin(dAngle);
		return { x: r.mid.x + dx*c - dy*s, y: r.mid.y + dx*s + dy*c };
	  };
	  const c1 = rot(obj.cx1, obj.cy1), c2 = rot(obj.cx2, obj.cy2);
	  obj.cx1 = c1.x; obj.cy1 = c1.y;
	  obj.cx2 = c2.x; obj.cy2 = c2.y;
	}
	state.objects = objs;
	return;
  }

  if (state.dragging) { handleDrag(); return; }
  if (state.box) { state.box.endX = sx; state.box.endY = sy; return; }

  if (state.placing && state.placing.type === 'thicklens') {
	const pl = state.placing;
	if (pl.step === 2) {
	  pl.p2 = snapPoint(state.mouseWorld, null, false);
	} else if (pl.step === 4) {
	  pl.p4 = snapPoint(state.mouseWorld, null, false);
	}
	return;
  }

  if (state.placing) {
	const useOpticalAxis = state.placing.type === 'lens';
	state.placing.p2 = snapPoint(state.mouseWorld, null, useOpticalAxis);
  }
});

window.addEventListener('mouseup', (e) => {
  if (e.button === 2) { state.panning = null; return; }
  if (state.rotating) { commit(state.rotating.snap); state.rotating = null; renderParams(); return; }
  if (state.dragging) { commit(state.dragging.snap); state.dragging = null; renderParams(); }
  if (state.box) finalizeBox();
});

function handleDrag() {
  const d = state.dragging;
  const world = state.mouseWorld;
  let dx = world.x - d.startWorld.x, dy = world.y - d.startWorld.y;
  const primary = d.startObjects.find(o => o.id === d.primaryId);
  if (primary) {
	const sp = getSnapPoint(primary, d.startWorld);
	const raw = { x: sp.x + dx, y: sp.y + dy };
	const useOpticalAxis = primary.type === 'lens' || primary.type === 'thicklens';
	const snapped = snapPoint(raw, primary.id, useOpticalAxis);
	dx = snapped.x - sp.x; dy = snapped.y - sp.y;
  }
  const objs = JSON.parse(JSON.stringify(d.startObjects));
  for (const obj of objs) if (state.selected.has(obj.id)) moveObject(obj, dx, dy);
  state.objects = objs;
}

function finalizeBox() {
  const b = state.box; state.box = null;
  const x1 = Math.min(b.startX, b.endX), x2 = Math.max(b.startX, b.endX);
  const y1 = Math.min(b.startY, b.endY), y2 = Math.max(b.startY, b.endY);
  if (x2 - x1 < 5 && y2 - y1 < 5) return;
  if (!b.ctrl) state.selected.clear();
  for (const obj of state.objects) {
	const pt = objectCenterScreen(obj);
	if (pt.x >= x1 && pt.x <= x2 && pt.y >= y1 && pt.y <= y2) state.selected.add(obj.id);
  }
  renderParams();
}

function handlePlacement(world) {
  if (state.tool === 'source') {
	const p = snapPoint(world, null, false);
	pushObj({
	  type: 'source', x: p.x, y: p.y, rayCount: 1, singleMode: 'angle',
	  angle: 0, vx: 1, vy: 0, angle1: 0, angle2: Math.PI/2, outside: false,
	});
	setTool('select');
	return;
  }

  if (state.tool === 'thicklens') {
	handleThickPlacement(world);
	return;
  }

  const useOpticalAxis = state.tool === 'lens';
  const p = snapPoint(world, null, useOpticalAxis);
  if (!state.placing) { state.placing = { type: state.tool, p1: p, p2: p }; return; }
  const p1 = state.placing.p1;
  let obj = null;
  if (state.tool === 'wall' || state.tool === 'detector' || state.tool === 'mirror') {
	if (Math.hypot(p.x - p1.x, p.y - p1.y) < 0.01) return;
	obj = { type: state.tool, x1: p1.x, y1: p1.y, x2: p.x, y2: p.y };
	if (state.tool === 'mirror') obj.reflectivity = 1;
	if (state.tool === 'detector') obj.power = 0;
  } else if (state.tool === 'lens') {
	const dx = p.x - p1.x, dy = p.y - p1.y;
	const focal = Math.hypot(dx, dy);
	if (focal < 0.01) return;
	obj = { type: 'lens', cx: p1.x, cy: p1.y, axis: Math.atan2(dy, dx), focal, concave: false, height: 2, paramMode: 'coord' };
  }
  state.placing = null;
  pushObj(obj);
  setTool('select');
}

function handleThickPlacement(world) {
  let pl = state.placing;
  if (!pl || pl.type !== 'thicklens') {
	const p = snapPoint(world, null, true);
	state.placing = { type: 'thicklens', step: 1, p1: p };
	return;
  }

  if (pl.step === 1) {
	pl.p1 = snapPoint(world, null, true);
	pl.step = 2;
	return;
  }
  if (pl.step === 2) {
	const p2 = snapPoint(world, null, false);
	const r1 = Math.hypot(p2.x - pl.p1.x, p2.y - pl.p1.y);
	if (r1 < 0.1) return;
	pl.p2 = p2; pl.r1 = r1;
	pl.step = 3;
	return;
  }
  if (pl.step === 3) {
	pl.p3 = snapPoint(world, null, true);
	pl.step = 4;
	return;
  }
  if (pl.step === 4) {
	const p4 = snapPoint(world, null, false);
	const r2 = Math.hypot(p4.x - pl.p3.x, p4.y - pl.p3.y);
	if (r2 < 0.1) return;
	pl.p4 = p4; pl.r2 = r2;
	const dx = pl.p3.x - pl.p1.x, dy = pl.p3.y - pl.p1.y;
	const d = Math.hypot(dx, dy);
	const intersect = d < pl.r1 + pl.r2 && d > Math.abs(pl.r1 - pl.r2);
	pl.circles = {
	  c1: { x: pl.p1.x, y: pl.p1.y }, r1: pl.r1,
	  c2: { x: pl.p3.x, y: pl.p3.y }, r2: pl.r2,
	};
	pl.step = intersect ? 5 : 6;
	return;
  }
  if (pl.step === 5) {
	const { c1, r1, c2, r2 } = pl.circles;
	const in1 = Math.hypot(world.x - c1.x, world.y - c1.y) <= r1;
	const in2 = Math.hypot(world.x - c2.x, world.y - c2.y) <= r2;
	let sector, lensType;
	if (in1 && in2) { sector = 'both'; lensType = 'convex'; }
	else if (in1) { sector = 'c1'; lensType = 'convex-concave'; }
	else if (in2) { sector = 'c2'; lensType = 'convex-concave'; }
	else return;
	const obj = {
	  type: 'thicklens',
	  cx1: c1.x, cy1: c1.y, r1,
	  cx2: c2.x, cy2: c2.y, r2,
	  n: 1.5, lensType, sector, height: 2,
	};
	state.placing = null;
	pushObj(obj);
	setTool('select');
	return;
  }
  if (pl.step === 6) {
	const { c1, r1, c2, r2 } = pl.circles;
	const f = thickFrame({ cx1: c1.x, cy1: c1.y, cx2: c2.x, cy2: c2.y });
	const rel = { x: world.x - f.mid.x, y: world.y - f.mid.y };
	const ly = Math.abs(rel.x * f.v.x + rel.y * f.v.y);
	const H = clamp(2 * ly, 0.2, 2 * Math.min(r1, r2));
	const obj = {
	  type: 'thicklens',
	  cx1: c1.x, cy1: c1.y, r1,
	  cx2: c2.x, cy2: c2.y, r2,
	  n: 1.5, lensType: 'concave', sector: 'both', height: H,
	};
	state.placing = null;
	pushObj(obj);
	setTool('select');
	return;
  }
}

/* ==================== DISTANCE TOOL ==================== */

function handleDistanceClick(sx, sy) {
  const anchor = findClosestAnchorScreen(sx, sy);
  if (!anchor) {
	state.distanceP1 = null;
	return;
  }
  if (!state.distanceP1) {
	state.distanceP1 = anchor;
	return;
  }
  const p1 = state.distanceP1;
  if (p1.obj === anchor.obj && p1.kind === anchor.kind) {
	state.distanceP1 = null;
	return;
  }
  const curDist = Math.hypot(anchor.world.x - p1.world.x, anchor.world.y - p1.world.y);
  if (curDist < 1e-6) return;

  const dirX = (anchor.world.x - p1.world.x) / curDist;
  const dirY = (anchor.world.y - p1.world.y) / curDist;

  const input = prompt('New distance (current ' + curDist.toFixed(2) + '):', curDist.toFixed(2));
  if (input === null) { state.distanceP1 = null; return; }
  const value = parseFloat(input);
  if (!Number.isFinite(value) || value <= 0) { state.distanceP1 = null; return; }

  const prev = snapshot();
  const newP2 = { x: p1.world.x + value * dirX, y: p1.world.y + value * dirY };
  anchor.apply(newP2);
  commit(prev);

  state.distanceP1 = null;
  setTool('select');
  renderParams();
}

/* ==================== KEYBOARD ==================== */

window.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (e.ctrlKey && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); undo(); }
  else if (e.ctrlKey && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); redo(); }
  else if (e.key === 'Delete') deleteSelected();
  else if (e.key === 'Escape') { state.placing = null; state.distanceP1 = null; setTool('select'); }
});

function deleteSelected() {
  if (state.selected.size === 0) return;
  const prev = snapshot();
  state.objects = state.objects.filter(o => !state.selected.has(o.id));
  state.selected.clear();
  commit(prev);
  renderParams();
}

/* ==================== UI ==================== */

const toolbarButtons = document.querySelectorAll('#toolbar button');
toolbarButtons.forEach(btn => btn.addEventListener('click', () => setTool(btn.dataset.tool)));

function setTool(tool) {
  state.tool = tool;
  state.placing = null;
  state.distanceP1 = null;
  toolbarButtons.forEach(b => b.classList.toggle('active', b.dataset.tool === tool));
  canvas.style.cursor = tool === 'select' ? 'default' : 'crosshair';
  updateParamsVisibility();
}

function updateParamsVisibility() {
  const panel = document.getElementById('params');
  if (state.selected.size === 0) panel.style.display = 'none';
}

function bindNum(panel, label, value, onChange, step) {
  step = step || 0.1;
  const row = document.createElement('div'); row.className = 'param-row';
  const lbl = document.createElement('label'); lbl.textContent = label;
  const inp = document.createElement('input');
  inp.type = 'number'; inp.step = step;
  inp.value = Number.isFinite(value) ? (Math.round(value * 1e6) / 1e6) : 0;
  inp.addEventListener('change', () => {
	const v = parseFloat(inp.value);
	if (!Number.isFinite(v)) return;
	const prev = snapshot();
	onChange(v);
	commit(prev);
  });
  row.appendChild(lbl); row.appendChild(inp); panel.appendChild(row);
  return inp;
}

function bindSelect(panel, label, options, value, onChange) {
  const row = document.createElement('div'); row.className = 'param-row';
  const lbl = document.createElement('label'); lbl.textContent = label;
  const sel = document.createElement('select');
  for (const opt of options) {
	const o = document.createElement('option');
	o.value = opt.value; o.textContent = opt.label;
	sel.appendChild(o);
  }
  sel.value = value;
  sel.addEventListener('change', () => {
	const prev = snapshot();
	onChange(sel.value);
	commit(prev);
  });
  row.appendChild(lbl); row.appendChild(sel); panel.appendChild(row);
  return sel;
}

function bindNumDerived(panel, label, getter, onChange, step) {
  step = step || 0.1;
  const row = document.createElement('div'); row.className = 'param-row';
  const lbl = document.createElement('label'); lbl.textContent = label;
  const inp = document.createElement('input');
  inp.type = 'number'; inp.step = step;
  inp.value = Math.round(getter() * 1e6) / 1e6;
  inp.addEventListener('change', () => {
	const v = parseFloat(inp.value);
	if (!Number.isFinite(v)) return;
	const prev = snapshot();
	onChange(v);
	commit(prev);
	inp.value = Math.round(getter() * 1e6) / 1e6;
  });
  row.appendChild(lbl); row.appendChild(inp); panel.appendChild(row);
  return inp;
}

function renderParams() {
  const panel = document.getElementById('params');
  if (state.selected.size === 0) { panel.style.display = 'none'; return; }
  panel.style.display = 'block';
  panel.innerHTML = '';

  if (state.selected.size > 1) {
	const title = document.createElement('div');
	title.className = 'param-title';
	title.textContent = `Selected objects: ${state.selected.size}`;
	panel.appendChild(title);
	return;
  }

  const id = [...state.selected][0];
  const obj = state.objects.find(o => o.id === id);
  if (!obj) { panel.style.display = 'none'; return; }

  const names = {
	source: 'Point Source', wall: 'Wall', detector: 'Detector',
	mirror: 'Mirror', lens: 'Thin Lens', thicklens: 'Thick Lens',
  };
  const title = document.createElement('div');
  title.className = 'param-title';
  title.textContent = names[obj.type] || obj.type;
  panel.appendChild(title);

  if (obj.type === 'source') {
	bindNum(panel, 'X', obj.x, v => { obj.x = v; });
	bindNum(panel, 'Y', obj.y, v => { obj.y = v; });
	bindNum(panel, 'Ray Count', obj.rayCount, v => { obj.rayCount = Math.max(1, Math.round(v)); renderParams(); }, 1);
	const sec = document.createElement('div'); sec.className = 'param-section'; panel.appendChild(sec);
	if (obj.rayCount <= 1) {
	  bindSelect(panel, 'Mode', [
		{ value: 'angle', label: 'Angle' }, { value: 'vector', label: 'Vector' },
	  ], obj.singleMode, v => { obj.singleMode = v; renderParams(); });
	  if (obj.singleMode === 'angle') {
		bindNum(panel, 'Angle (°)', obj.angle * 180 / Math.PI, v => { obj.angle = v * Math.PI / 180; }, 1);
	  } else {
		bindNum(panel, 'Vx', obj.vx, v => { obj.vx = v; });
		bindNum(panel, 'Vy', obj.vy, v => { obj.vy = v; });
	  }
	} else {
	  bindNum(panel, 'Angle 1 (°)', obj.angle1 * 180 / Math.PI, v => { obj.angle1 = v * Math.PI / 180; }, 1);
	  bindNum(panel, 'Angle 2 (°)', obj.angle2 * 180 / Math.PI, v => { obj.angle2 = v * Math.PI / 180; }, 1);
	  bindSelect(panel, 'Side', [
		{ value: 'inside', label: 'Inside angle' }, { value: 'outside', label: 'Outside angle' },
	  ], obj.outside ? 'outside' : 'inside', v => { obj.outside = v === 'outside'; });
	}
  }

  else if (obj.type === 'wall' || obj.type === 'detector' || obj.type === 'mirror') {
	bindNum(panel, 'X1', obj.x1, v => { obj.x1 = v; });
	bindNum(panel, 'Y1', obj.y1, v => { obj.y1 = v; });
	bindNum(panel, 'X2', obj.x2, v => { obj.x2 = v; });
	bindNum(panel, 'Y2', obj.y2, v => { obj.y2 = v; });
	if (obj.type === 'mirror') {
	  bindNum(panel, 'Reflectivity (%)', obj.reflectivity * 100, v => {
		obj.reflectivity = clamp(v, 0, 100) / 100;
	  }, 1);
	}
  }

  else if (obj.type === 'lens') {
	bindNum(panel, 'Center X', obj.cx, v => { obj.cx = v; });
	bindNum(panel, 'Center Y', obj.cy, v => { obj.cy = v; });
	bindNum(panel, 'Height', obj.height, v => { obj.height = Math.max(0.1, v); }, 0.1);
	bindSelect(panel, 'Type', [
	  { value: 'convex', label: 'Convex' }, { value: 'concave', label: 'Concave' },
	], obj.concave ? 'concave' : 'convex', v => { obj.concave = v === 'concave'; });
	const sec = document.createElement('div'); sec.className = 'param-section'; panel.appendChild(sec);
	bindSelect(panel, 'Mode', [
	  { value: 'coord', label: 'Cartesian' }, { value: 'polar', label: 'Polar' },
	], obj.paramMode, v => { obj.paramMode = v; renderParams(); });
	if (obj.paramMode === 'coord') {
	  const fx = obj.cx + Math.cos(obj.axis) * obj.focal;
	  const fy = obj.cy + Math.sin(obj.axis) * obj.focal;
	  bindNum(panel, 'Focus X', fx, v => {
		const dy = fy - obj.cy, dx = v - obj.cx;
		const dist = Math.hypot(dx, dy);
		if (dist < 1e-6) return;
		obj.axis = Math.atan2(dy, dx); obj.focal = dist;
	  });
	  bindNum(panel, 'Focus Y', fy, v => {
		const dx = fx - obj.cx, dy = v - obj.cy;
		const dist = Math.hypot(dx, dy);
		if (dist < 1e-6) return;
		obj.axis = Math.atan2(dy, dx); obj.focal = dist;
	  });
	} else {
	  bindNum(panel, 'Optical Axis Angle (°)', obj.axis * 180 / Math.PI, v => { obj.axis = v * Math.PI / 180; }, 1);
	  bindNum(panel, 'Focal Length', obj.focal, v => { obj.focal = Math.max(0.01, Math.abs(v)); }, 0.1);
	}
  }

  else if (obj.type === 'thicklens') {
	bindNum(panel, 'n (Refractive Index)', obj.n, v => { obj.n = Math.max(1.001, v); }, 0.01);
	const sec1 = document.createElement('div'); sec1.className = 'param-section'; panel.appendChild(sec1);
	bindNum(panel, 'C1.x', obj.cx1, v => { obj.cx1 = v; renderParams(); });
	bindNum(panel, 'C1.y', obj.cy1, v => { obj.cy1 = v; renderParams(); });
	bindNum(panel, 'R1', obj.r1, v => { obj.r1 = Math.max(0.1, v); renderParams(); }, 0.1);
	const sec2 = document.createElement('div'); sec2.className = 'param-section'; panel.appendChild(sec2);
	bindNum(panel, 'C2.x', obj.cx2, v => { obj.cx2 = v; renderParams(); });
	bindNum(panel, 'C2.y', obj.cy2, v => { obj.cy2 = v; renderParams(); });
	bindNum(panel, 'R2', obj.r2, v => { obj.r2 = Math.max(0.1, v); renderParams(); }, 0.1);

	const secT = document.createElement('div'); secT.className = 'param-section'; panel.appendChild(secT);
	bindNumDerived(panel, 'Thickness',
	  () => computeThickness(obj),
	  v => { setThickness(obj, v); renderParams(); },
	  0.1
	);

	const sec3 = document.createElement('div'); sec3.className = 'param-section'; panel.appendChild(sec3);
	bindSelect(panel, 'Type', [
	  { value: 'convex', label: 'Convex' },
	  { value: 'concave', label: 'Concave' },
	  { value: 'convex-concave', label: 'Convex-Concave' },
	], obj.lensType, v => {
	  obj.lensType = v;
	  if (v === 'convex') obj.sector = 'both';
	  else if (v === 'convex-concave' && obj.sector === 'both') obj.sector = 'c1';
	  renderParams();
	});

	if (obj.lensType === 'concave') {
	  bindNum(panel, 'Hourglass Height', obj.height, v => {
		const maxH = 2 * Math.min(obj.r1, obj.r2);
		obj.height = clamp(v, 0.1, maxH);
	  }, 0.1);
	} else {
	  bindSelect(panel, 'Sector', [
		{ value: 'both', label: 'Intersection' },
		{ value: 'c1', label: 'Only C1' },
		{ value: 'c2', label: 'Only C2' },
	  ], obj.sector, v => { obj.sector = v; renderParams(); });
	}
  }
}

/* ---------- Simulation buttons ---------- */

document.getElementById('startBtn').addEventListener('click', startSim);
document.getElementById('stopBtn').addEventListener('click', () => { sim.running = false; });
document.getElementById('clearBtn').addEventListener('click', clearRays);

const speedSlider = document.getElementById('speed');
const speedLabel = document.getElementById('speedLabel');
speedSlider.addEventListener('input', () => {
  sim.speed = parseFloat(speedSlider.value);
  speedLabel.textContent = sim.speed.toFixed(1) + 'x';
});

/* ---------- Mouse wheel ---------- */

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  const before = s2w(mx, my);
  const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
  state.scale = clamp(state.scale * factor, 5, 500);
  const after = s2w(mx, my);
  state.camX += before.x - after.x;
  state.camY += before.y - after.y;
}, { passive: false });

/* ==================== LOOP ==================== */

let lastT = performance.now();
function loop(now) {
  const dt = Math.min(0.05, (now - lastT) / 1000);
  lastT = now;
  if (sim.running) sim.dist += dt * sim.speed;
  render();
  requestAnimationFrame(loop);
}

setTool('select');
requestAnimationFrame(loop);
