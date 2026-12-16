// Marker body: original parametric profile. Keep in sync with marker_gen.py.
// Half cross-section in (radius, z), flat face at z = 0 (printed on the bed):
// 2 mm face plate, rim with a printable 45 degree chamfer at the bed, straight
// outer wall, tapered top and a cup inside the rim. Corners are rounded.

export const PLATE = 2.0;

export function discDims(diameter = 100, height = 10) {
  const R = diameter / 2;
  const H = Math.max(height, PLATE + 3);
  const rim = Math.max(4.0, 0.06 * diameter);
  const chamfer = Math.min(3.0, 0.3 * H);
  const taper = Math.min(2.5, rim * 0.45);
  return {
    R, H, rim, chamfer, taper,
    faceRadius: R - chamfer,
    safeRadius: Math.round((R - chamfer - 4.0) * 10) / 10,
  };
}

export function discProfilePoints(d) {
  const { R, H, rim, chamfer: c, taper: t } = d;
  const right = [[R - c, 0], [R, c], [R, H - t], [R - t, H], [R - rim, H], [R - rim, PLATE]];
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
  return t(cs.revolve(segments));
}
