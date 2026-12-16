// SVG -> polygons in the browser. The SVG is sanitised, rendered off-screen so
// the browser resolves CSS, inheritance and transforms, and then read shape by
// shape in drawing order: dark fills add, light fills erase (like the Python
// version in svg_shapes.py).

import { resolve, union, difference, quad, cubic, segCount, scale as scaleP, center, bounds, mapPts } from './shapes.js';

const GEOM = new Set(['path', 'rect', 'circle', 'ellipse', 'polygon', 'polyline', 'line']);
const SKIP = new Set(['defs', 'clipPath', 'mask', 'symbol', 'marker', 'pattern', 'title', 'desc', 'metadata',
  'style', 'script', 'foreignObject', 'text', 'image', 'linearGradient', 'radialGradient', 'filter', 'use']);

function sanitize(root) {
  for (const el of [...root.querySelectorAll('script, foreignObject, iframe, object, embed')]) el.remove();
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const a of [...el.attributes]) {
      const n = a.name.toLowerCase();
      if (n.startsWith('on')) el.removeAttribute(a.name);
      else if ((n === 'href' || n === 'xlink:href') && !a.value.trim().startsWith('#')) el.removeAttribute(a.name);
    }
  }
}

function parseColor(v) {
  if (!v || v === 'none' || v === 'transparent') return null;
  const m = v.match(/rgba?\(([^)]+)\)/);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    if (p.length >= 4 && p[3] === 0) return null;
    return p.slice(0, 3);
  }
  return [0, 0, 0]; // url(#gradient) etc. -> treat as ink
}
const isLight = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.75;

// ---------------------------------------------------------------------------
// path data
// ---------------------------------------------------------------------------
const NUM = /[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/y;

function tokenize(d) {
  const out = [];
  let i = 0, cmd = null, argIdx = 0;
  while (i < d.length) {
    const ch = d[i];
    if (/[\s,]/.test(ch)) { i++; continue; }
    if (/[MmLlHhVvCcSsQqTtAaZz]/.test(ch)) { out.push(ch); cmd = ch; argIdx = 0; i++; continue; }
    if (cmd && (cmd === 'A' || cmd === 'a') && (argIdx % 7 === 3 || argIdx % 7 === 4) && (ch === '0' || ch === '1')) {
      out.push(+ch); argIdx++; i++; continue; // compact arc flags
    }
    NUM.lastIndex = i;
    const m = NUM.exec(d);
    if (!m) { i++; continue; }
    out.push(parseFloat(m[0])); argIdx++; i = NUM.lastIndex;
  }
  return out;
}

function arcPts(out, p0, rx, ry, phi, large, sweep, p1) {
  rx = Math.abs(rx); ry = Math.abs(ry);
  if (!rx || !ry || (p0[0] === p1[0] && p0[1] === p1[1])) { out.push(p1); return; }
  phi = (phi * Math.PI) / 180;
  const cp = Math.cos(phi), sp = Math.sin(phi);
  const dx = (p0[0] - p1[0]) / 2, dy = (p0[1] - p1[1]) / 2;
  const x1 = cp * dx + sp * dy, y1 = -sp * dx + cp * dy;
  const lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; }
  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  let coef = den ? Math.sqrt(Math.max(0, num / den)) : 0;
  if (large === sweep) coef = -coef;
  const cx1 = (coef * rx * y1) / ry, cy1 = (-coef * ry * x1) / rx;
  const cx = cp * cx1 - sp * cy1 + (p0[0] + p1[0]) / 2, cy = sp * cx1 + cp * cy1 + (p0[1] + p1[1]) / 2;
  const ang = (u, v) => Math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1]);
  const v1 = [(x1 - cx1) / rx, (y1 - cy1) / ry], v2 = [(-x1 - cx1) / rx, (-y1 - cy1) / ry];
  const th1 = ang([1, 0], v1);
  let dth = ang(v1, v2);
  if (!sweep && dth > 0) dth -= 2 * Math.PI; else if (sweep && dth < 0) dth += 2 * Math.PI;
  const n = Math.max(4, Math.ceil((Math.abs(dth) / (2 * Math.PI)) * 64));
  for (let i = 1; i <= n; i++) {
    const t = th1 + (dth * i) / n;
    out.push([cx + rx * Math.cos(t) * cp - ry * Math.sin(t) * sp, cy + rx * Math.cos(t) * sp + ry * Math.sin(t) * cp]);
  }
  out[out.length - 1] = p1;
}

/** -> [{pts, closed}] in the element's own coordinates. */
export function parsePath(d) {
  const tk = tokenize(d || '');
  const subs = [];
  let cur = [0, 0], start = [0, 0], pts = [], closed = false, cmd = null, lastCtrl = null, lastCmd = null, i = 0;
  const flush = () => { if (pts.length >= 2) subs.push({ pts, closed }); pts = []; closed = false; };
  const take = (k) => {
    const v = tk.slice(i, i + k);
    if (v.length < k || v.some((x) => typeof x === 'string')) throw new Error('bad path');
    i += k; return v;
  };
  // curve segment counts are in SVG units; scale-independent enough with a fixed count
  const N = 16;
  try {
    while (i < tk.length) {
      const t = tk[i];
      if (typeof t === 'string') {
        cmd = t; i++;
        if (cmd === 'Z' || cmd === 'z') { closed = true; cur = start.slice(); flush(); lastCmd = 'Z'; continue; }
      } else if (!cmd) { i++; continue; }
      const rel = cmd === cmd.toLowerCase();
      const C = cmd.toUpperCase();
      const bx = rel ? cur[0] : 0, by = rel ? cur[1] : 0;
      if (!pts.length && C !== 'M') pts = [cur.slice()];
      if (C === 'M') {
        const [x, y] = take(2); flush(); cur = [bx + x, by + y]; start = cur.slice(); pts = [cur.slice()];
        cmd = rel ? 'l' : 'L'; lastCtrl = null;
      } else if (C === 'L') { const [x, y] = take(2); cur = [bx + x, by + y]; pts.push(cur.slice()); lastCtrl = null; }
      else if (C === 'H') { const [x] = take(1); cur = [rel ? cur[0] + x : x, cur[1]]; pts.push(cur.slice()); lastCtrl = null; }
      else if (C === 'V') { const [y] = take(1); cur = [cur[0], rel ? cur[1] + y : y]; pts.push(cur.slice()); lastCtrl = null; }
      else if (C === 'C') {
        const [x1, y1, x2, y2, x, y] = take(6);
        const p1 = [bx + x1, by + y1], p2 = [bx + x2, by + y2], p3 = [bx + x, by + y];
        cubic(pts, cur, p1, p2, p3, N); lastCtrl = p2; cur = p3;
      } else if (C === 'S') {
        const [x2, y2, x, y] = take(4);
        const p1 = lastCtrl && (lastCmd === 'C' || lastCmd === 'S') ? [2 * cur[0] - lastCtrl[0], 2 * cur[1] - lastCtrl[1]] : cur;
        const p2 = [bx + x2, by + y2], p3 = [bx + x, by + y];
        cubic(pts, cur, p1, p2, p3, N); lastCtrl = p2; cur = p3;
      } else if (C === 'Q') {
        const [x1, y1, x, y] = take(4);
        const p1 = [bx + x1, by + y1], p2 = [bx + x, by + y];
        quad(pts, cur, p1, p2, N); lastCtrl = p1; cur = p2;
      } else if (C === 'T') {
        const [x, y] = take(2);
        const p1 = lastCtrl && (lastCmd === 'Q' || lastCmd === 'T') ? [2 * cur[0] - lastCtrl[0], 2 * cur[1] - lastCtrl[1]] : cur;
        const p2 = [bx + x, by + y];
        quad(pts, cur, p1, p2, N); lastCtrl = p1; cur = p2;
      } else if (C === 'A') {
        const [rx, ry, phi, large, sweep, x, y] = take(7);
        const p1 = [bx + x, by + y];
        arcPts(pts, cur, rx, ry, phi, large ? 1 : 0, sweep ? 1 : 0, p1); cur = p1; lastCtrl = null;
      } else { i++; }
      lastCmd = C;
    }
  } catch { /* stop at malformed data, like browsers do */ }
  flush();
  return subs;
}

const len = (el, a) => { const v = el.getAttribute(a); return v ? parseFloat(v) || 0 : 0; };

function ellipsePts(cx, cy, rx, ry) {
  const n = 96, p = [];
  for (let i = 0; i < n; i++) { const a = (i / n) * 2 * Math.PI; p.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]); }
  return p;
}

function elementSubpaths(el, tag) {
  if (tag === 'path') return parsePath(el.getAttribute('d'));
  if (tag === 'rect') {
    const x = len(el, 'x'), y = len(el, 'y'), w = len(el, 'width'), h = len(el, 'height');
    if (w <= 0 || h <= 0) return [];
    let rx = el.hasAttribute('rx') ? len(el, 'rx') : len(el, 'ry');
    let ry = el.hasAttribute('ry') ? len(el, 'ry') : rx;
    rx = Math.min(rx, w / 2); ry = Math.min(ry, h / 2);
    if (rx <= 0 || ry <= 0) return [{ pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], closed: true }];
    const p = [];
    const corner = (cx, cy, a0) => { for (let i = 0; i <= 8; i++) { const a = a0 + (i / 8) * (Math.PI / 2); p.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]); } };
    corner(x + w - rx, y + ry, -Math.PI / 2); corner(x + w - rx, y + h - ry, 0);
    corner(x + rx, y + h - ry, Math.PI / 2); corner(x + rx, y + ry, Math.PI);
    return [{ pts: p, closed: true }];
  }
  if (tag === 'circle') { const r = len(el, 'r'); return r > 0 ? [{ pts: ellipsePts(len(el, 'cx'), len(el, 'cy'), r, r), closed: true }] : []; }
  if (tag === 'ellipse') {
    const rx = len(el, 'rx'), ry = len(el, 'ry');
    return rx > 0 && ry > 0 ? [{ pts: ellipsePts(len(el, 'cx'), len(el, 'cy'), rx, ry), closed: true }] : [];
  }
  if (tag === 'polygon' || tag === 'polyline') {
    const v = (el.getAttribute('points') || '').match(/[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [];
    const pts = [];
    for (let i = 0; i + 1 < v.length; i += 2) pts.push([+v[i], +v[i + 1]]);
    return pts.length >= 2 ? [{ pts, closed: tag === 'polygon' }] : [];
  }
  if (tag === 'line') return [{ pts: [[len(el, 'x1'), len(el, 'y1')], [len(el, 'x2'), len(el, 'y2')]], closed: false }];
  return [];
}

/** Round-joined, round-capped stroke outline of a polyline. */
function strokeContours(pts, closed, w) {
  const r = w / 2, out = [];
  const P = closed ? [...pts, pts[0]] : pts;
  for (let i = 0; i + 1 < P.length; i++) {
    const [x1, y1] = P[i], [x2, y2] = P[i + 1];
    const L = Math.hypot(x2 - x1, y2 - y1);
    if (!L) continue;
    const nx = (-(y2 - y1) / L) * r, ny = ((x2 - x1) / L) * r;
    out.push([[x1 + nx, y1 + ny], [x1 - nx, y1 - ny], [x2 - nx, y2 - ny], [x2 + nx, y2 + ny]]);
  }
  for (const [x, y] of P) out.push(ellipsePts(x, y, r, r).filter((_, k) => k % 6 === 0));
  return out.map((c) => (orient(c) < 0 ? c.reverse() : c));
}
const orient = (c) => { let s = 0; for (let i = 0; i < c.length; i++) { const a = c[i], b = c[(i + 1) % c.length]; s += a[0] * b[1] - b[0] * a[1]; } return s; };

/**
 * Parse SVG text -> centred polygons (y up), in SVG units.
 * lightFill: 'erase' | 'ignore' | 'fill'
 */
export function svgToPolys(svgText, lightFill = 'erase') {
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  if (doc.querySelector('parsererror')) throw new Error('This file is not a valid SVG');
  const src = doc.documentElement;
  if (src.nodeName.toLowerCase() !== 'svg') throw new Error('This file is not an SVG image');
  sanitize(src);
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-20000px;top:0;width:1000px;height:1000px;overflow:hidden;opacity:0;pointer-events:none';
  const svg = document.importNode(src, true);
  if (!svg.getAttribute('width')) svg.setAttribute('width', '1000');
  if (!svg.getAttribute('height')) svg.setAttribute('height', '1000');
  host.appendChild(svg);
  document.body.appendChild(host);
  let acc = [];
  try {
    const walk = (el) => {
      const tag = el.localName;
      if (SKIP.has(tag)) return;
      const cs = getComputedStyle(el);
      if (cs.display === 'none') return;
      if (GEOM.has(tag) && cs.visibility !== 'hidden') {
        const subs = elementSubpaths(el, tag);
        if (subs.length) {
          const m = el.getCTM();
          const T = m ? ([x, y]) => [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f] : (p) => p;
          const op = parseFloat(cs.opacity || '1');
          const fill = parseColor(cs.fill);
          if (fill && tag !== 'line' && op > 0 && parseFloat(cs.fillOpacity || '1') > 0) {
            const rings = subs.filter((s) => s.pts.length >= 3).map((s) => s.pts.map(T));
            acc = paint(acc, resolve(rings, cs.fillRule === 'evenodd' ? 'evenodd' : 'nonzero'), fill, lightFill);
          }
          const stroke = parseColor(cs.stroke);
          const sw = parseFloat(cs.strokeWidth || '0');
          if (stroke && sw > 0 && op > 0 && parseFloat(cs.strokeOpacity || '1') > 0) {
            const k = m ? Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)) : 1;
            const rings = subs.flatMap((s) => strokeContours(s.pts.map(T), s.closed, sw * k));
            acc = paint(acc, resolve(rings, 'positive'), stroke, lightFill);
          }
        }
      }
      for (const ch of el.children) walk(ch);
    };
    walk(svg);
  } finally {
    host.remove();
  }
  if (!acc.length) throw new Error('No filled shapes found in the SVG (convert text to paths first)');
  return center(mapPts(acc, ([x, y]) => [x, -y]).map((c) => c.reverse()));
}

function paint(acc, shape, rgb, lightFill) {
  if (!shape.length) return acc;
  if (isLight(rgb)) {
    if (lightFill === 'erase') return difference(acc, shape);
    if (lightFill === 'ignore') return acc;
  }
  return union([acc, shape]);
}

/** Scale centred SVG polygons to a target width and/or height (mm). */
export function sizeSvg(polys, width, height) {
  const b = bounds(polys);
  let s;
  if (width && height) s = Math.min(width / b.w, height / b.h);
  else if (width) s = width / b.w;
  else if (height) s = height / b.h;
  else s = 30 / b.w;
  return scaleP(polys, s);
}

export { segCount };
