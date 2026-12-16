"""Minimal SVG -> shapely converter for marker artwork.

Supports: <path> (all commands incl. arcs), <rect> (incl. rx/ry), <circle>,
<ellipse>, <polygon>, <polyline>, <line>, nested <g>/<svg>, transforms,
fill / fill-rule / stroke / stroke-width given as attributes, inline style or
simple CSS class/id/tag rules in <style>, display:none / visibility:hidden.

Painter's model: shapes are processed in document order. A dark fill adds to
the artwork, a light fill (e.g. the white background or white "holes" in a
QR code) erases what was drawn before it. That way a QR code or logo exported
with a white background works without editing it first.
Gradients, images, text elements, masks and clip paths are ignored (convert
text to paths in Inkscape: Path > Object to Path).
"""
from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET

import numpy as np
from shapely import affinity
from shapely.geometry import LineString, MultiPolygon, Polygon, box
from shapely.ops import unary_union
from shapely.validation import make_valid

from manifold3d import CrossSection

CURVE_SEGMENTS = 24

NAMED_COLORS = {
    "black": (0, 0, 0), "white": (255, 255, 255), "red": (255, 0, 0),
    "green": (0, 128, 0), "blue": (0, 0, 255), "yellow": (255, 255, 0),
    "gray": (128, 128, 128), "grey": (128, 128, 128), "silver": (192, 192, 192),
    "orange": (255, 165, 0), "purple": (128, 0, 128), "navy": (0, 0, 128),
    "whitesmoke": (245, 245, 245), "snow": (255, 250, 250), "ivory": (255, 255, 240),
}

SKIP_TAGS = {"defs", "clipPath", "mask", "symbol", "metadata", "title", "desc",
             "style", "linearGradient", "radialGradient", "pattern", "marker",
             "text", "image", "foreignObject", "script"}

INHERITED = ("fill", "fill-rule", "stroke", "stroke-width", "fill-opacity",
             "stroke-opacity", "opacity", "visibility")


# --------------------------------------------------------------------------
# geometry helpers
# --------------------------------------------------------------------------
def _clean(geom):
    """Return a valid (Multi)Polygon, dropping lines/points."""
    if geom is None or geom.is_empty:
        return Polygon()
    if not geom.is_valid:
        geom = make_valid(geom)
    if isinstance(geom, (Polygon, MultiPolygon)):
        return geom
    polys = [g for g in getattr(geom, "geoms", []) if isinstance(g, (Polygon, MultiPolygon))]
    return unary_union(polys) if polys else Polygon()


def rings_to_shape(rings, rule="nonzero"):
    """Resolve a set of closed rings using an SVG fill rule -> shapely geometry."""
    rings = [np.asarray(r, dtype=float) for r in rings if len(r) >= 3]
    if not rings:
        return Polygon()
    allpts = np.vstack(rings)
    lo, hi = allpts.min(axis=0), allpts.max(axis=0)
    span = float(max(hi - lo)) or 1.0
    k = 1000.0 / span                       # normalise for robust clipping
    norm = [(r - lo) * k for r in rings]
    cs = CrossSection.even_odd(norm) if rule == "evenodd" else CrossSection.non_zero(norm)
    polys = cs.to_polygons()
    if not polys:
        return Polygon()
    # Output contours are non-overlapping & oriented: CCW = solid, CW = hole.
    parts = []
    for p in polys:
        p = np.asarray(p) / k + lo
        if len(p) >= 3:
            parts.append(Polygon(p))
    outer = [p for p in parts if p.exterior.is_ccw]
    holes = [p for p in parts if not p.exterior.is_ccw]
    geom = unary_union([_clean(p) for p in outer])
    if holes:
        geom = geom.difference(unary_union([_clean(h) for h in holes]))
    return _clean(geom)


# --------------------------------------------------------------------------
# transforms
# --------------------------------------------------------------------------
def _parse_transform(s: str | None) -> np.ndarray:
    m = np.eye(3)
    if not s:
        return m
    for name, args in re.findall(r"(\w+)\s*\(([^)]*)\)", s):
        v = [float(x) for x in re.findall(r"[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?", args)]
        t = np.eye(3)
        if name == "matrix" and len(v) == 6:
            t = np.array([[v[0], v[2], v[4]], [v[1], v[3], v[5]], [0, 0, 1]])
        elif name == "translate":
            t[0, 2] = v[0]
            t[1, 2] = v[1] if len(v) > 1 else 0
        elif name == "scale":
            t[0, 0] = v[0]
            t[1, 1] = v[1] if len(v) > 1 else v[0]
        elif name == "rotate":
            a = math.radians(v[0])
            r = np.array([[math.cos(a), -math.sin(a), 0], [math.sin(a), math.cos(a), 0], [0, 0, 1]])
            if len(v) == 3:
                c1 = np.array([[1, 0, v[1]], [0, 1, v[2]], [0, 0, 1]])
                c2 = np.array([[1, 0, -v[1]], [0, 1, -v[2]], [0, 0, 1]])
                r = c1 @ r @ c2
            t = r
        elif name == "skewX":
            t[0, 1] = math.tan(math.radians(v[0]))
        elif name == "skewY":
            t[1, 0] = math.tan(math.radians(v[0]))
        m = m @ t
    return m


def _apply(m: np.ndarray, pts) -> np.ndarray:
    p = np.asarray(pts, dtype=float)
    return p @ m[:2, :2].T + m[:2, 2]


# --------------------------------------------------------------------------
# path data
# --------------------------------------------------------------------------
_TOKEN = re.compile(r"([MmLlHhVvCcSsQqTtAaZz])|([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?)")


def _tokens(d: str):
    out = []
    for cmd, num in _TOKEN.findall(d):
        out.append(cmd if cmd else float(num))
    return out


def _arc_flags_fix(d: str) -> str:
    """Arc flags may be written without separators ('a1 1 0 01 5 5'): re-emit
    every arc parameter list with explicit spaces."""
    num_re = re.compile(r"[\s,]*([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?)")
    flag_re = re.compile(r"[\s,]*([01])")

    def fix(m):
        txt, pos, out, param = m.group(2), 0, [], 0
        while txt[pos:].strip(" ,\t\r\n"):
            mm = (flag_re if param % 7 in (3, 4) else num_re).match(txt, pos)
            if not mm:
                break
            out.append(mm.group(1))
            pos = mm.end()
            param += 1
        return m.group(1) + " " + " ".join(out) + " "
    return re.sub(r"([Aa])([^MmLlHhVvCcSsQqTtAaZz]*)", fix, d)


def _cubic(p0, p1, p2, p3, n=CURVE_SEGMENTS):
    t = np.linspace(0, 1, n + 1)[1:, None]
    return ((1 - t) ** 3) * p0 + 3 * ((1 - t) ** 2) * t * p1 + 3 * (1 - t) * t ** 2 * p2 + t ** 3 * p3


def _quad(p0, p1, p2, n=CURVE_SEGMENTS):
    t = np.linspace(0, 1, n + 1)[1:, None]
    return ((1 - t) ** 2) * p0 + 2 * (1 - t) * t * p1 + t ** 2 * p2


def _arc(p0, rx, ry, phi, large, sweep, p1):
    rx, ry = abs(rx), abs(ry)
    if rx == 0 or ry == 0 or np.allclose(p0, p1):
        return np.array([p1])
    phi = math.radians(phi)
    cp, sp = math.cos(phi), math.sin(phi)
    dx, dy = (p0 - p1) / 2
    x1 = cp * dx + sp * dy
    y1 = -sp * dx + cp * dy
    lam = (x1 ** 2) / rx ** 2 + (y1 ** 2) / ry ** 2
    if lam > 1:
        s = math.sqrt(lam)
        rx, ry = rx * s, ry * s
    num = rx ** 2 * ry ** 2 - rx ** 2 * y1 ** 2 - ry ** 2 * x1 ** 2
    den = rx ** 2 * y1 ** 2 + ry ** 2 * x1 ** 2
    coef = math.sqrt(max(0.0, num / den)) if den else 0.0
    if large == sweep:
        coef = -coef
    cx1 = coef * rx * y1 / ry
    cy1 = -coef * ry * x1 / rx
    cx = cp * cx1 - sp * cy1 + (p0[0] + p1[0]) / 2
    cy = sp * cx1 + cp * cy1 + (p0[1] + p1[1]) / 2

    def ang(u, v):
        a = math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1])
        return a
    v1 = ((x1 - cx1) / rx, (y1 - cy1) / ry)
    v2 = ((-x1 - cx1) / rx, (-y1 - cy1) / ry)
    th1 = ang((1, 0), v1)
    dth = ang(v1, v2)
    if not sweep and dth > 0:
        dth -= 2 * math.pi
    elif sweep and dth < 0:
        dth += 2 * math.pi
    n = max(4, int(abs(dth) / (2 * math.pi) * 64))
    t = th1 + dth * np.linspace(0, 1, n + 1)[1:]
    xs = cx + rx * np.cos(t) * cp - ry * np.sin(t) * sp
    ys = cy + rx * np.cos(t) * sp + ry * np.sin(t) * cp
    out = np.column_stack([xs, ys])
    out[-1] = p1
    return out


def parse_path(d: str):
    """Return list of (points Nx2, closed: bool) subpaths."""
    toks = _tokens(_arc_flags_fix(d))
    subpaths = []
    cur = np.zeros(2)
    start = np.zeros(2)
    pts = []
    closed = False
    cmd = None
    last_ctrl = None
    last_cmd = None
    i = 0

    def flush():
        nonlocal pts, closed
        if len(pts) >= 2:
            subpaths.append((np.array(pts), closed))
        pts, closed = [], False

    def nums(k):
        nonlocal i
        vals = toks[i:i + k]
        if len(vals) < k or any(isinstance(v, str) for v in vals):
            raise ValueError("bad path data")
        i += k
        return vals

    while i < len(toks):
        t = toks[i]
        if isinstance(t, str):
            cmd = t
            i += 1
            if cmd in "Zz":
                closed = True
                cur = start.copy()
                flush()
                pts = []
                last_cmd = "Z"
                continue
        elif cmd is None:
            i += 1
            continue
        rel = cmd.islower()
        c = cmd.upper()
        base = cur if rel else np.zeros(2)
        try:
            if c == "M":
                x, y = nums(2)
                flush()
                cur = base + (x, y)
                start = cur.copy()
                pts = [cur.copy()]
                cmd = "l" if rel else "L"   # subsequent pairs are lineto
                last_ctrl = None
            elif c == "L":
                x, y = nums(2)
                cur = base + (x, y)
                pts.append(cur.copy())
                last_ctrl = None
            elif c == "H":
                (x,) = nums(1)
                cur = np.array([cur[0] + x if rel else x, cur[1]])
                pts.append(cur.copy())
                last_ctrl = None
            elif c == "V":
                (y,) = nums(1)
                cur = np.array([cur[0], cur[1] + y if rel else y])
                pts.append(cur.copy())
                last_ctrl = None
            elif c == "C":
                x1, y1, x2, y2, x, y = nums(6)
                p1, p2, p3 = base + (x1, y1), base + (x2, y2), base + (x, y)
                if not pts:
                    pts = [cur.copy()]
                pts.extend(_cubic(cur, p1, p2, p3))
                last_ctrl, cur = p2, p3
            elif c == "S":
                x2, y2, x, y = nums(4)
                p1 = 2 * cur - last_ctrl if (last_ctrl is not None and last_cmd in "CS") else cur
                p2, p3 = base + (x2, y2), base + (x, y)
                if not pts:
                    pts = [cur.copy()]
                pts.extend(_cubic(cur, p1, p2, p3))
                last_ctrl, cur = p2, p3
            elif c == "Q":
                x1, y1, x, y = nums(4)
                p1, p2 = base + (x1, y1), base + (x, y)
                if not pts:
                    pts = [cur.copy()]
                pts.extend(_quad(cur, p1, p2))
                last_ctrl, cur = p1, p2
            elif c == "T":
                x, y = nums(2)
                p1 = 2 * cur - last_ctrl if (last_ctrl is not None and last_cmd in "QT") else cur
                p2 = base + (x, y)
                if not pts:
                    pts = [cur.copy()]
                pts.extend(_quad(cur, p1, p2))
                last_ctrl, cur = p1, p2
            elif c == "A":
                rx, ry, phi, large, sweep, x, y = nums(7)
                p1 = base + (x, y)
                if not pts:
                    pts = [cur.copy()]
                pts.extend(_arc(cur, rx, ry, phi, int(large), int(sweep), p1))
                cur = p1
                last_ctrl = None
            else:
                i += 1
        except ValueError:
            break
        last_cmd = c
    flush()
    return subpaths


# --------------------------------------------------------------------------
# style handling
# --------------------------------------------------------------------------
def _parse_css(text: str):
    rules = []
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    for sel, body in re.findall(r"([^{}]+)\{([^}]*)\}", text):
        decl = _parse_style(body)
        for s in sel.split(","):
            s = s.strip()
            if s:
                rules.append((s, decl))
    return rules


def _parse_style(s: str | None):
    out = {}
    if not s:
        return out
    for part in s.split(";"):
        if ":" in part:
            k, v = part.split(":", 1)
            out[k.strip()] = v.strip()
    return out


def _css_for(el, tag, rules):
    out = {}
    classes = (el.get("class") or "").split()
    eid = el.get("id")
    for sel, decl in rules:
        if (sel.startswith(".") and sel[1:] in classes) or \
           (sel.startswith("#") and sel[1:] == eid) or sel == tag:
            out.update(decl)
    return out


def parse_color(v: str | None):
    """Return (r,g,b) 0-255, None for 'none', or 'unknown' for url()/currentColor."""
    if v is None:
        return (0, 0, 0)
    v = v.strip().lower()
    if v in ("none", "transparent"):
        return None
    if v.startswith("#"):
        h = v[1:]
        if len(h) in (3, 4):
            return tuple(int(c * 2, 16) for c in h[:3])
        if len(h) in (6, 8):
            return tuple(int(h[j:j + 2], 16) for j in (0, 2, 4))
    m = re.match(r"rgba?\(([^)]*)\)", v)
    if m:
        comps = [c.strip() for c in m.group(1).split(",")]
        vals = []
        for c in comps[:3]:
            vals.append(float(c[:-1]) * 2.55 if c.endswith("%") else float(c))
        return tuple(int(x) for x in vals)
    if v in NAMED_COLORS:
        return NAMED_COLORS[v]
    return (0, 0, 0)   # gradients, currentColor, unknown names -> treat as dark


def is_light(rgb) -> bool:
    r, g, b = rgb
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0 > 0.75


def _length(v, default=0.0):
    if v is None:
        return default
    m = re.match(r"\s*([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?)", str(v))
    return float(m.group(1)) if m else default


# --------------------------------------------------------------------------
# main conversion
# --------------------------------------------------------------------------
def svg_to_shape(path: str, light_fill: str = "erase", stroke_min: float = 0.0):
    """Load an SVG file (or SVG markup string) and return a shapely (Multi)Polygon in SVG user units,
    with Y flipped so that +Y is up.

    light_fill: 'erase' (white shapes cut away earlier shapes, default),
                'ignore' (white shapes are skipped) or 'fill' (treated as ink).
    """
    if path.lstrip().startswith("<"):
        root = ET.fromstring(path)          # inline SVG markup
    else:
        root = ET.parse(path).getroot()
    for el in root.iter():           # strip namespaces
        if isinstance(el.tag, str) and "}" in el.tag:
            el.tag = el.tag.split("}", 1)[1]

    rules = []
    for st in root.iter("style"):
        rules += _parse_css(st.text or "")

    result = Polygon()

    def style_of(el, parent_style):
        st = {k: v for k, v in parent_style.items() if k in INHERITED}
        for k in INHERITED + ("display", "transform"):
            if el.get(k) is not None:
                st[k] = el.get(k)
        st.update(_css_for(el, el.tag, rules))
        st.update(_parse_style(el.get("style")))
        return st

    def element_subpaths(el, tag):
        if tag == "path":
            return parse_path(el.get("d", ""))
        if tag == "rect":
            x, y = _length(el.get("x")), _length(el.get("y"))
            w, h = _length(el.get("width")), _length(el.get("height"))
            if w <= 0 or h <= 0:
                return []
            rx, ry = el.get("rx"), el.get("ry")
            r = _length(rx if rx is not None else ry)
            g = box(x, y, x + w, y + h)
            if r > 0:
                r = min(r, w / 2, h / 2)
                g = g.buffer(-r).buffer(r, quad_segs=8)
            return [(np.array(g.exterior.coords), True)]
        if tag in ("circle", "ellipse"):
            cx, cy = _length(el.get("cx")), _length(el.get("cy"))
            if tag == "circle":
                rx = ry = _length(el.get("r"))
            else:
                rx, ry = _length(el.get("rx")), _length(el.get("ry"))
            if rx <= 0 or ry <= 0:
                return []
            t = np.linspace(0, 2 * math.pi, 96, endpoint=False)
            return [(np.column_stack([cx + rx * np.cos(t), cy + ry * np.sin(t)]), True)]
        if tag in ("polygon", "polyline"):
            v = [float(x) for x in re.findall(r"[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?", el.get("points", ""))]
            pts = np.array(v[: len(v) // 2 * 2]).reshape(-1, 2)
            return [(pts, tag == "polygon")] if len(pts) >= 2 else []
        if tag == "line":
            pts = np.array([[_length(el.get("x1")), _length(el.get("y1"))],
                            [_length(el.get("x2")), _length(el.get("y2"))]])
            return [(pts, False)]
        return []

    def walk(el, mat, parent_style):
        nonlocal result
        tag = el.tag if isinstance(el.tag, str) else ""
        if tag in SKIP_TAGS:
            return
        st = style_of(el, parent_style)
        if st.get("display") == "none" or st.get("visibility") == "hidden":
            return
        m = mat @ _parse_transform(st.get("transform") if "transform" in st else el.get("transform"))
        if tag == "svg" and el is not root:
            m = m @ _parse_transform(f"translate({_length(el.get('x'))},{_length(el.get('y'))})")
        subs = element_subpaths(el, tag)
        if subs:
            # --- fill
            fill = parse_color(st.get("fill", "black"))
            if fill is not None and float(st.get("fill-opacity", 1) or 1) > 0 \
                    and float(st.get("opacity", 1) or 1) > 0 and tag != "line":
                rings = [_apply(m, p) for p, _ in subs if len(p) >= 3]
                shp = rings_to_shape(rings, "evenodd" if st.get("fill-rule") == "evenodd" else "nonzero")
                result = _paint(result, shp, fill, light_fill)
            # --- stroke
            stroke = parse_color(st.get("stroke", "none"))
            sw = _length(st.get("stroke-width"), 1.0)
            if stroke is not None and sw > 0 and float(st.get("stroke-opacity", 1) or 1) > 0:
                scale = math.sqrt(abs(np.linalg.det(m[:2, :2]))) or 1.0
                w = max(sw * scale, stroke_min)
                geoms = []
                for p, closed in subs:
                    q = _apply(m, p)
                    if closed:
                        q = np.vstack([q, q[:1]])
                    if len(q) >= 2:
                        geoms.append(LineString(q).buffer(w / 2, quad_segs=6,
                                                          join_style="round", cap_style="round"))
                result = _paint(result, unary_union(geoms), stroke, light_fill)
        for child in list(el):
            walk(child, m, st)

    walk(root, np.eye(3), {})
    result = _clean(result)
    # SVG y points down; flip so +Y is up
    return _clean(affinity.scale(result, 1, -1, origin=(0, 0)))


def _paint(acc, shp, rgb, light_fill):
    shp = _clean(shp)
    if shp.is_empty:
        return acc
    if is_light(rgb):
        if light_fill == "erase":
            return _clean(acc.difference(shp))
        if light_fill == "ignore":
            return acc
    return _clean(acc.union(shp))
