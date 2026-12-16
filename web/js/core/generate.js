// Design -> artwork polygons + 3D parts. Mirrors marker_gen.py.
//
// design = {
//   mode: 'inlay' | 'engrave', depth, diameter, height, font, invert, gap,
//   item: [ {type:'text'|'arc'|'svg'|'qr', on: 'face'|'cup', ...} ]
// Each item goes on the flat face (printed on the bed) or the cup floor (printed
// facing up). QR codes default to the cup, everything else to the face.
// }
// fonts: { name: opentype.Font }, svgPolys(item) -> polygons for svg items.

import { discDims, discManifold, PLATE } from './disc.js';
import * as S from './shapes.js';

export const DEFAULTS = {
  mode: 'inlay', depth: 0.8, diameter: 100, height: 10, edge: 'bevel', font: 'Lato Black',
  invert: false, gap: 3, fit: true, segments: 256,
};

const num = (v, d) => (v === '' || v === null || v === undefined || Number.isNaN(+v) ? d : +v);

function buildItem(spec, cfg, ctx, warn) {
  const font = ctx.fonts[spec.font || cfg.font] || ctx.fonts[cfg.font] || Object.values(ctx.fonts)[0];
  const type = spec.type || 'text';
  if (type === 'text') {
    if (!String(spec.text || '').trim()) return null;
    return S.textShape(font, String(spec.text).replace(/\\n/g, '\n'), num(spec.height, 8), {
      align: spec.align || 'center', lineSpacing: num(spec.line_spacing, 1.5), spacing: num(spec.spacing, 0),
    });
  }
  if (type === 'arc') {
    if (!String(spec.text || '').trim()) return null;
    const h = num(spec.height, 5), side = spec.side || 'top', sp = num(spec.spacing, 0);
    if (spec.radius !== undefined && spec.radius !== '' && spec.radius !== null) {
      return S.arcTextShape(font, spec.text, h, +spec.radius, side, sp);
    }
    let r = cfg.safe_radius - h / 2;
    let g = S.arcTextShape(font, spec.text, h, r, side, sp);
    if (g.length) {
      r -= S.maxRadius(g) - cfg.safe_radius + 0.2;
      g = S.arcTextShape(font, spec.text, h, r, side, sp);
    }
    return g;
  }
  if (type === 'svg') {
    const polys = ctx.svgPolys ? ctx.svgPolys(spec) : null;
    if (!polys || !polys.length) return null;
    return ctx.sizeSvg(polys, num(spec.width, 0), num(spec.height, 0));
  }
  if (type === 'qr') {
    if (!String(spec.content || '').trim()) return null;
    const size = num(spec.size, 30);
    const { polys, modules, moduleSize } = S.qrShape(spec.content, size, { ecl: spec.ecl || 'M', negative: !!spec.negative });
    if (moduleSize < 0.8) warn(`QR code has ${modules}×${modules} modules of ${moduleSize.toFixed(2)} mm - aim for ≥ 0.8 mm: make it larger, shorten the content or lower the error correction`);
    spec._qrInfo = `${modules}×${modules} modules, ${moduleSize.toFixed(2)} mm each`;
    return polys;
  }
  throw new Error(`Unknown item type "${type}"`);
}

class Item {
  constructor(spec, geom) {
    this.spec = spec; this.geom = geom; this.kind = spec.type || 'text';
    this.x = num(spec.x, 0);
    this.y = spec.y === '' || spec.y === undefined || spec.y === null ? null : +spec.y;
    this.scale = 1;
  }
  rotated() { return this.kind !== 'arc' ? S.rotate(this.geom, num(this.spec.rotate, 0)) : this.geom; }
  placed() {
    if (this.kind === 'arc') return this.geom;
    return S.translate(S.scale(this.rotated(), this.scale), this.x, this.y || 0);
  }
  height() { return S.bounds(this.rotated()).h * this.scale; }
  label() { return this.spec.text || this.spec.content || this.spec.file || this.kind; }
}

function layout(items, cfg, warn, info) {
  const safe = cfg.safe_radius;
  const arcs = items.filter((i) => i.kind === 'arc');
  const flow = items.filter((i) => i.kind !== 'arc');
  let inner = safe;
  for (const a of arcs) {
    const h = num(a.spec.height, 5);
    const rIn = Math.min(...a.geom.flat().map(([x, y]) => Math.hypot(x, y)));
    inner = Math.min(inner, rIn - 1.5);
    if (!S.fitsCircle(a.geom, safe + 0.05)) warn(`Curved text "${a.label()}" goes outside the safe area`);
    void h;
  }
  const auto = flow.filter((i) => i.y === null);
  const gap = cfg.gap;
  for (let pass = 0; pass < 8; pass++) {
    if (auto.length) {
      let total = auto.reduce((s, i) => s + i.height(), 0) + gap * (auto.length - 1);
      const avail = 2 * inner * 0.92;
      if (total > avail) {
        const k = (avail - gap * (auto.length - 1)) / auto.reduce((s, i) => s + i.height(), 0);
        for (const i of auto) i.scale *= Math.max(k, 0.05);
        total = auto.reduce((s, i) => s + i.height(), 0) + gap * (auto.length - 1);
      }
      let top = total / 2;
      for (const i of auto) { const h = i.height(); i.y = top - h / 2; top -= h + gap; }
    }
    let changed = false;
    for (const it of flow) {
      const g = it.placed();
      if (S.fitsCircle(g, inner) || !cfg.fit) continue;
      if (Math.hypot(it.x, it.y) >= inner * 0.98) continue; // centre outside: shrinking can't help
      let lo = 0.05, hi = 1;
      for (let k = 0; k < 25; k++) {
        const mid = (lo + hi) / 2;
        if (S.fitsCircle(S.scale(g, mid, it.x, it.y), inner)) lo = mid; else hi = mid;
      }
      it.scale *= lo * 0.995;
      changed = true;
    }
    if (!changed) break;
  }
  for (const it of items) {
    if (it.kind !== 'text' && it.kind !== 'arc') continue;
    const h = num(it.spec.height, it.kind === 'arc' ? 5 : 8) * it.scale;
    if (h < 4) warn(`"${it.label()}" letters are ${h.toFixed(1)} mm tall - 5 mm or more prints and reads much better`);
  }
  for (const it of flow) {
    if (!S.fitsCircle(it.placed(), inner + 0.05)) warn(`"${it.label()}" extends outside the safe area - move it closer to the centre`);
    if (it.scale < 0.999) info(`"${it.label()}" was scaled to ${Math.round(it.scale * 100)}% to fit`);
  }
}

/** Stage 1 (fast): artwork polygons in view coordinates. */
export function buildArt(design, ctx) {
  const cfg = { ...DEFAULTS, ...design };
  cfg.dims = discDims(num(cfg.diameter, 100), num(cfg.height, 10), cfg.edge);
  cfg.safe_radius = num(design.safe_radius, cfg.dims.safeRadius);
  cfg.cup_safe = cfg.dims.cupSafe;
  const warnings = [], notes = [];
  const warn = (m) => warnings.push(m), info = (m) => notes.push(m);
  const out = { cfg, warnings, notes, items: [], art: [], cup: [] };
  for (const side of ['face', 'cup']) {
    const safe = side === 'cup' ? cfg.cup_safe : cfg.safe_radius;
    const sc = { ...cfg, safe_radius: safe };
    const items = [];
    (cfg.item || []).forEach((spec, idx) => {
      if (itemSide(spec, cfg) !== side) return;
      try {
        const g = buildItem(spec, sc, ctx, warn);
        if (g && g.length) { const it = new Item(spec, g); it.index = idx; it.on = side; items.push(it); }
      } catch (e) { warn(`Item ${idx + 1}: ${e.message}`); }
    });
    if (!items.length) continue;
    layout(items, sc, warn, info);
    let art = S.union(items.map((i) => i.placed()));
    if (cfg.invert) art = S.difference(S.circle(safe), art);
    art = S.intersection(art, S.circle(side === 'cup' ? cfg.dims.cupClip : cfg.dims.faceRadius - 0.5));
    checkPrintable(art, cfg, side, warn);
    out[side === 'cup' ? 'cup' : 'art'] = art;
    out.items.push(...items);
  }
  return out;
}

/** Which side an item goes on: its own "on", else QR codes in the cup, else the face
 *  (or the cup for designs saved with the older design-wide side = 'cup'). */
export function itemSide(spec, cfg = {}) {
  if (spec.on === 'cup' || spec.on === 'face') return spec.on;
  if ((spec.type || 'text') === 'qr') return 'cup';
  return cfg.side === 'cup' ? 'cup' : 'face';
}

function checkPrintable(art, cfg, side, warn) {
  // 0.4 mm nozzle
  const A = S.area(art);
  if (!(A > 0)) return;
  const where = side === 'cup' ? 'cup' : 'face';
  const lost = (A - S.area(S.openClose(art, 0.2, true))) / A;
  if (lost > 0.03) warn(`${Math.round(lost * 100)}% of the ${where} art is thinner than 0.4 mm and may not print - make it larger or use a bolder font`);
  if (cfg.mode === 'engrave') {
    const filled = (S.area(S.openClose(art, 0.2, false)) - A) / A;
    if (filled > 0.05) warn(`Some gaps between engraved strokes on the ${where} are narrower than 0.4 mm`);
  }
}

/** Per-object Bambu Studio settings for the 3MF: Arachne walls keep thin strokes and
 *  small QR modules; ironing smooths the art when it is printed facing up. */
export function printSettings(cfg, cup = []) {
  return cup.length ? { wall_generator: 'arachne', ironing_type: 'top' } : { wall_generator: 'arachne' };
}

/** Stage 2: 3D parts as plain mesh data {verts: Float32Array, tris: Uint32Array}. */
export function buildParts(art, cfg, cup = []) {
  const M = S.wasm();
  const t = S.scope();
  try {
    const depth = num(cfg.depth, 0.8);
    if (!(depth >= 0.1 && depth <= PLATE - 0.6)) throw new Error(`Depth must be between 0.1 and ${PLATE - 0.6} mm`);
    const body = discManifold(M, cfg.dims, t, cfg.segments);
    const parts = {};
    // face: printed on the bed, so mirror X to read correctly when flipped.
    // cup floor (z = PLATE) faces up while printing: no mirroring.
    const cutters = [];
    if (art.length) cutters.push(t(t(S.toCS(t, S.mirrorX(art)).extrude(depth + 1)).translate([0, 0, -1])));
    if (cup.length) cutters.push(t(t(S.toCS(t, cup).extrude(depth + 1)).translate([0, 0, PLATE - depth])));
    if (!cutters.length) {
      parts.body = body;
    } else {
      const cutter = cutters.length > 1 ? t(cutters[0].add(cutters[1])) : cutters[0];
      parts.body = t(body.subtract(cutter));
      if (cfg.mode === 'inlay') parts.art = t(body.intersect(cutter));
    }
    const out = {};
    for (const [k, m] of Object.entries(parts)) {
      const mesh = m.getMesh();
      const np = mesh.numProp;
      const vp = mesh.vertProperties;
      const nv = vp.length / np;
      const verts = new Float32Array(nv * 3);
      for (let i = 0; i < nv; i++) { verts[i * 3] = vp[i * np]; verts[i * 3 + 1] = vp[i * np + 1]; verts[i * 3 + 2] = vp[i * np + 2]; }
      out[k] = { verts, tris: new Uint32Array(mesh.triVerts), volume: m.volume() };
    }
    return out;
  } finally {
    t.free();
  }
}
