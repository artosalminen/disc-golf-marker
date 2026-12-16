// 2D shapes as plain polygon lists: [[ [x,y], ... ], ...] (non-overlapping,
// outer contours counter-clockwise, holes clockwise - as manifold outputs them).
// Boolean work is done with manifold's CrossSection and converted straight back,
// so no wasm objects outlive a call.

import qrcode from '../../vendor/qrcode/qrcode.mjs';

let M = null;
export function setWasm(wasm) { M = wasm; }
export function wasm() { return M; }

/** Scope for wasm objects: t(obj) registers, t.free() deletes them all. */
export function scope() {
  const objs = [];
  const t = (o) => { objs.push(o); return o; };
  t.free = () => { for (const o of objs) { try { o.delete(); } catch { /* already gone */ } } objs.length = 0; };
  return t;
}

function withScope(fn) {
  const t = scope();
  try { return fn(t); } finally { t.free(); }
}

const clean = (polys) => polys.filter((p) => p.length >= 3);

/** Resolve raw contours with a fill rule: 'nonzero' | 'evenodd' | 'positive'. */
export function resolve(contours, rule = 'nonzero') {
  contours = clean(contours);
  if (!contours.length) return [];
  // normalise scale: clipping works on a fixed precision grid
  const b = bounds(contours);
  const span = Math.max(b.maxX - b.minX, b.maxY - b.minY) || 1;
  const k = 1000 / span;
  const norm = contours.map((c) => c.map(([x, y]) => [(x - b.minX) * k, (y - b.minY) * k]));
  return withScope((t) => {
    const cs = t(rule === 'evenodd' ? M.CrossSection.evenOdd(norm)
      : rule === 'positive' ? new M.CrossSection(norm) : M.CrossSection.nonZero(norm));
    return cs.toPolygons().map((c) => c.map(([x, y]) => [x / k + b.minX, y / k + b.minY]));
  });
}

export function toCS(t, polys) { return t(M.CrossSection.evenOdd(clean(polys))); }

export function union(list) {
  const all = list.filter((p) => p && p.length);
  if (!all.length) return [];
  if (all.length === 1) return all[0];
  return withScope((t) => t(M.CrossSection.union(all.map((p) => toCS(t, p)))).toPolygons());
}
export function difference(a, b) {
  if (!a.length) return [];
  if (!b.length) return a;
  return withScope((t) => t(toCS(t, a).subtract(toCS(t, b))).toPolygons());
}
export function intersection(a, b) {
  if (!a.length || !b.length) return [];
  return withScope((t) => t(toCS(t, a).intersect(toCS(t, b))).toPolygons());
}
/** Morphological opening/closing with round joins (r > 0: opening). */
export function openClose(polys, r, opening = true) {
  if (!polys.length) return [];
  return withScope((t) => {
    const cs = toCS(t, polys);
    const a = t(cs.offset(opening ? -r : r, 'Round', 2, 24));
    return t(a.offset(opening ? r : -r, 'Round', 2, 24)).toPolygons();
  });
}

export function circle(r, n = 192) {
  const p = [];
  for (let i = 0; i < n; i++) { const a = (i / n) * 2 * Math.PI; p.push([r * Math.cos(a), r * Math.sin(a)]); }
  return [p];
}

export function bounds(polys) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const c of polys) for (const [x, y] of c) {
    if (x < minX) minX = x; if (y < minY) minY = y;
    if (x > maxX) maxX = x; if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

export function area(polys) {
  let s = 0;
  for (const c of polys) {
    for (let i = 0, n = c.length; i < n; i++) {
      const [x1, y1] = c[i], [x2, y2] = c[(i + 1) % n];
      s += x1 * y2 - x2 * y1;
    }
  }
  return s / 2;
}

export const mapPts = (polys, f) => polys.map((c) => c.map(f));
export const translate = (polys, dx, dy) => mapPts(polys, ([x, y]) => [x + dx, y + dy]);
export const scale = (polys, s, cx = 0, cy = 0) => mapPts(polys, ([x, y]) => [cx + (x - cx) * s, cy + (y - cy) * s]);
export function rotate(polys, deg) {
  if (!deg) return polys;
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return mapPts(polys, ([x, y]) => [x * c - y * s, x * s + y * c]);
}
/** Mirroring reverses orientation; reverse rings to keep CCW = solid. */
export const mirrorX = (polys) => polys.map((c) => c.map(([x, y]) => [-x, y]).reverse());

export function center(polys) {
  const b = bounds(polys);
  return translate(polys, -(b.minX + b.maxX) / 2, -(b.minY + b.maxY) / 2);
}

export function maxRadius(polys) {
  let m = 0;
  for (const c of polys) for (const [x, y] of c) m = Math.max(m, Math.hypot(x, y));
  return m;
}
export const fitsCircle = (polys, r) => maxRadius(polys) <= r;

export function densify(polys, maxLen) {
  return polys.map((c) => {
    const out = [];
    for (let i = 0, n = c.length; i < n; i++) {
      const [x1, y1] = c[i], [x2, y2] = c[(i + 1) % n];
      const k = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / maxLen));
      for (let j = 0; j < k; j++) out.push([x1 + ((x2 - x1) * j) / k, y1 + ((y2 - y1) * j) / k]);
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// curves
// ---------------------------------------------------------------------------
const TOL = 0.08; // mm, flattening tolerance at final size (text is built at size)

export function segCount(len, tol = TOL) { return Math.min(48, Math.max(4, Math.ceil(Math.sqrt(len / tol)))); }

export function quad(out, p0, p1, p2, n) {
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push([u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1]]);
  }
}
export function cubic(out, p0, p1, p2, p3, n) {
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    out.push([a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]]);
  }
}

// ---------------------------------------------------------------------------
// text (opentype.js fonts)
// ---------------------------------------------------------------------------
function pathToContours(path) {
  const contours = [];
  let cur = null, last = [0, 0];
  for (const c of path.commands) {
    if (c.type === 'M') { if (cur && cur.length > 2) contours.push(cur); cur = [[c.x, -c.y]]; last = [c.x, -c.y]; }
    else if (c.type === 'L') { cur.push([c.x, -c.y]); last = [c.x, -c.y]; }
    else if (c.type === 'Q') {
      const p1 = [c.x1, -c.y1], p2 = [c.x, -c.y];
      quad(cur, last, p1, p2, segCount(Math.hypot(p2[0] - last[0], p2[1] - last[1]) * 1.3));
      last = p2;
    } else if (c.type === 'C') {
      const p1 = [c.x1, -c.y1], p2 = [c.x2, -c.y2], p3 = [c.x, -c.y];
      cubic(cur, last, p1, p2, p3, segCount(Math.hypot(p3[0] - last[0], p3[1] - last[1]) * 1.5));
      last = p3;
    } else if (c.type === 'Z') { if (cur && cur.length > 2) contours.push(cur); cur = null; }
  }
  if (cur && cur.length > 2) contours.push(cur);
  return contours;
}

const capCache = new WeakMap();
export function capRatio(font) {
  if (!capCache.has(font)) {
    const bb = font.getPath('H', 0, 0, 1).getBoundingBox();
    capCache.set(font, (bb.y2 - bb.y1) || 0.7);
  }
  return capCache.get(font);
}

/** Raw contours of one line, baseline at y = 0, starting at x = 0. */
function lineContours(font, text, size, spacing = 0) {
  if (!spacing) return pathToContours(font.getPath(text, 0, 0, size, { kerning: true }));
  const out = [];
  let x = 0;
  for (const ch of Array.from(text)) {
    out.push(...pathToContours(font.getPath(ch, x, 0, size)));
    x += font.getAdvanceWidth(ch, size) + spacing;
  }
  return out;
}

/** Text whose capital letters are `height` mm tall, centred on the origin. */
export function textShape(font, text, height, { align = 'center', lineSpacing = 1.5, spacing = 0 } = {}) {
  const size = height / capRatio(font);
  const lines = String(text).split('\n');
  const parts = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let polys = resolve(lineContours(font, line, size, spacing), 'nonzero');
    if (!polys.length) return;
    const b = bounds(polys);
    const dx = align === 'left' ? -b.minX : align === 'right' ? -b.maxX : -(b.minX + b.maxX) / 2;
    parts.push(translate(polys, dx, -i * height * lineSpacing));
  });
  const all = parts.flat();
  return all.length ? center(all) : [];
}

/** Text bent along a circle; `radius` is the centre line of the letters. */
export function arcTextShape(font, text, height, radius, side = 'top', spacing = 0) {
  const size = height / capRatio(font);
  let polys = resolve(lineContours(font, text, size, spacing), 'nonzero');
  if (!polys.length) return [];
  const b = bounds(polys);
  polys = translate(polys, -(b.minX + b.maxX) / 2, 0);
  const R = side === 'top' ? radius - height / 2 : radius + height / 2; // baseline
  if (b.w / R > (340 * Math.PI) / 180) throw new Error(`Curved text "${text}" is too long for this size`);
  polys = densify(polys, Math.max(height / 40, 0.05));
  const warped = mapPts(polys, ([x, y]) => {
    const th = side === 'top' ? Math.PI / 2 - x / R : -Math.PI / 2 + x / R;
    const r = side === 'top' ? R + y : R - y;
    return [r * Math.cos(th), r * Math.sin(th)];
  });
  return resolve(warped, 'nonzero');
}

// ---------------------------------------------------------------------------
// QR code
// ---------------------------------------------------------------------------
qrcode.stringToBytes = (s) => Array.from(new TextEncoder().encode(s)); // UTF-8 (ä, ö, ...)

/**
 * QR code `size` mm wide. negative: modules are left open in a filled square
 * (use when the art colour is lighter than the body colour).
 */
export function qrShape(content, size, { ecl = 'M', negative = false } = {}) {
  const qr = qrcode(0, ecl);
  qr.addData(String(content), 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const quiet = negative ? 2 : 0;   // light margin around a negative code (the body around a positive one is the margin)
  const m = size / (n + 2 * quiet);
  const half = size / 2;
  const rects = [];
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (!qr.isDark(r, c)) { c++; continue; }
      const c0 = c;
      while (c < n && qr.isDark(r, c)) c++;
      const x0 = -half + (c0 + quiet) * m, x1 = -half + (c + quiet) * m;
      const y1 = half - (r + quiet) * m, y0 = y1 - m;
      rects.push([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]);
    }
  }
  // grow by a hair so touching modules fuse into one region
  const e = m * 0.002;
  const grown = rects.map(([[x0, y0], , [x1, y1]]) => [[x0 - e, y0 - e], [x1 + e, y0 - e], [x1 + e, y1 + e], [x0 - e, y1 + e]]);
  let polys = resolve(grown, 'positive');
  if (negative) polys = difference([[[-half, -half], [half, -half], [half, half], [-half, half]]], polys);
  return { polys, modules: n, moduleSize: m };
}
