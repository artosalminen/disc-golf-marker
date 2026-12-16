// Marker body: original parametric profile. Keep in sync with marker_gen.py.
// Half cross-section in (radius, z), flat face at z = 0 (printed on the bed):
// 2 mm face plate, face edge on the bed (bevel / rounded / sharp), straight
// outer wall, tapered top and a cup inside the rim. Corners are rounded.

export const PLATE = 2.0;

export const EDGES = ['bevel', 'rounded', 'sharp'];

/** edge: shape of the face edge (the edge on the bed): 'bevel' 45 deg (default),
 *  'rounded' (quarter circle) or 'sharp' (square, largest face). */
export function discDims(diameter = 100, height = 10, edge = 'bevel') {
  const R = diameter / 2;
  const H = Math.max(height, PLATE + 3);
  const rim = Math.max(4.0, 0.06 * diameter);
  if (!EDGES.includes(edge)) edge = 'bevel';
  const edgeSize = edge === 'bevel' ? Math.min(3.0, 0.3 * H) : edge === 'rounded' ? Math.min(2.5, 0.25 * H) : 0;
  const taper = Math.min(2.5, rim * 0.45);
  const faceRadius = R - edgeSize;
  return {
    R, H, rim, edge, edgeSize, chamfer: edgeSize, taper,
    faceRadius,
    safeRadius: Math.round((faceRadius - 4.0) * 10) / 10,
    // inside of the cup (floor at z = PLATE, printed facing up)
    cupRadius: R - rim,
    cupClip: R - rim - 1.2,                       // stay clear of the floor fillet
    cupSafe: Math.round((R - rim - 2.5) * 10) / 10,
  };
}

function faceEdgePoints(d) {
  const { R, edge, edgeSize: e } = d;
  if (edge === 'sharp') return [[R, 0]];
  if (edge === 'rounded') {
    const pts = [];
    for (let i = 0; i <= 12; i++) {
      const a = -Math.PI / 2 + (i / 12) * (Math.PI / 2);
      pts.push([R - e + e * Math.cos(a), e + e * Math.sin(a)]);
    }
    return pts;
  }
  return [[R - e, 0], [R, e]];
}

export function discProfilePoints(d) {
  const { R, H, rim, taper: t } = d;
  const right = [...faceEdgePoints(d), [R, H - t], [R - t, H], [R - rim, H], [R - rim, PLATE]];
  const left = right.slice().reverse().map(([x, z]) => [-x, z]);
  return right.concat(left); // counter-clockwise, symmetric about the axis
}

/** Returns a Manifold of the disc. `t` registers wasm objects for freeing. */
export function discManifold(M, d, t, segments = 256) {
  let cs = t(new M.CrossSection([discProfilePoints(d)]));
  cs = t(cs.offset(1.0, 'Round', 2, 64));
  cs = t(cs.offset(-1.0, 'Round', 2, 64)); // inner fillets
  cs = t(cs.offset(-1.2, 'Round', 2, 64));
  cs = t(cs.offset(1.2, 'Round', 2, 64)); // outer rounds
  // rounding erodes the thin face plate away - add it back
  const w = d.R - d.rim - 0.5;
  const plate = t(new M.CrossSection([[[-w, 0], [w, 0], [w, PLATE], [-w, PLATE]]]));
  cs = t(cs.add(plate));
  // ...and it rounded the rim's foot where it meets the plate: fill that notch in the face
  const f = d.faceRadius - 1.5;
  cs = t(cs.add(t(new M.CrossSection([[[-f, 0], [f, 0], [f, 1.5], [-f, 1.5]]]))));
  if (d.edge === 'sharp') { // the outer rounding pass softened the bed corner: square it again
    const R = d.R;
    cs = t(cs.add(t(new M.CrossSection([[[-R, 0], [R, 0], [R, 1.5], [-R, 1.5]]]))));
  }
  return t(cs.revolve(segments));
}
