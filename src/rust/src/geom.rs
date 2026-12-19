//! The board model shared by the importers, the database and the interface.
//! All coordinates are millimetres, Y pointing up (as in the PCB editor).

use serde::{Deserialize, Serialize};

pub type Pt = [f64; 2];

/// Everything the interface needs to draw a board. Index 0 = top side, 1 = bottom side.
#[derive(Serialize, Deserialize, Default, Clone, Debug)]
pub struct Board {
    pub source: String,
    pub bbox: [f64; 4],
    pub outline: Vec<Vec<Pt>>,
    /// Silkscreen strokes: [x1, y1, x2, y2, width]
    pub silk: [Vec<[f64; 5]>; 2],
    /// Filled silkscreen areas; each entry is a set of rings (outer + holes)
    pub silk_fill: [Vec<Vec<Vec<Pt>>>; 2],
    /// Assembly drawing strokes
    pub fab: [Vec<[f64; 5]>; 2],
    pub pads: Vec<Pad>,
    pub parts: Vec<PartGeom>,
}

/// A copper pad. k: 0 rectangle (rr = corner radius), 1 circle, 2 oval, 3 polygon (pts, relative, unrotated)
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Pad {
    pub r: String,
    pub p: String,
    pub s: u8,
    pub k: u8,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub a: f64,
    #[serde(default)]
    pub rr: f64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pts: Vec<Pt>,
}

/// A placed part: designator, side, centre, rotation and absolute body outline
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PartGeom {
    pub r: String,
    pub s: u8,
    pub x: f64,
    pub y: f64,
    pub a: f64,
    pub o: Vec<Pt>,
}

/// One BOM line: one row of the order BOM (or, without one, all parts that are the same component)
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct BomLine {
    pub key: String,
    pub value: String,
    pub description: String,
    pub part_number: String,
    pub footprint: String,
    pub refs: Vec<String>,
    pub dnp: Vec<String>,
    /// from the order BOM: quantity, layer text, notes, supplier order number
    pub qty: String,
    pub layer: String,
    pub notes: String,
    pub order_pn: String,
    /// every other filled-in column of the row: (header, value)
    pub info: Vec<(String, String)>,
}

pub struct Imported {
    pub board: Board,
    pub bom: Vec<BomLine>,
    pub name: String,
}

pub fn r4(v: f64) -> f64 {
    (v * 10000.0).round() / 10000.0
}

pub fn rnd(p: Vec<Pt>) -> Vec<Pt> {
    p.into_iter().map(|q| [r4(q[0]), r4(q[1])]).collect()
}

/// Points along an arc from start to end around a centre, start and end included.
/// Start == end means a full circle.
pub fn arc_points(sx: f64, sy: f64, ex: f64, ey: f64, cx: f64, cy: f64, cw: bool) -> Vec<Pt> {
    let tau = std::f64::consts::TAU;
    let r = (sx - cx).hypot(sy - cy);
    let a0 = (sy - cy).atan2(sx - cx);
    let a1 = (ey - cy).atan2(ex - cx);
    let full = (sx - ex).abs() < 1e-6 && (sy - ey).abs() < 1e-6;
    let sweep = if full {
        if cw { -tau } else { tau }
    } else {
        let mut d = a1 - a0;
        if cw {
            while d >= 0.0 { d -= tau; }
            while d < -tau { d += tau; }
        } else {
            while d <= 0.0 { d += tau; }
            while d > tau { d -= tau; }
        }
        d
    };
    let n = ((sweep.abs() * r / 0.15).ceil() as usize).clamp(6, 96);
    (0..=n)
        .map(|i| {
            let a = a0 + sweep * i as f64 / n as f64;
            [cx + r * a.cos(), cy + r * a.sin()]
        })
        .collect()
}

/// Mirror (in X), rotate (degrees, counter-clockwise) and move a point.
pub fn xform(p: Pt, mirror: bool, rot_deg: f64, ox: f64, oy: f64) -> Pt {
    let x = if mirror { -p[0] } else { p[0] };
    let (s, c) = rot_deg.to_radians().sin_cos();
    [ox + x * c - p[1] * s, oy + x * s + p[1] * c]
}

/// A rectangle (half sizes w, h) with rounded corners of radius r, as points.
pub fn rrect(w: f64, h: f64, r: f64) -> Vec<Pt> {
    let r = r.min(w).min(h).max(0.0);
    if r <= 1e-6 {
        return vec![[-w, -h], [w, -h], [w, h], [-w, h]];
    }
    let mut pts = vec![];
    for (cx, cy, a0) in [(w - r, h - r, 0.0), (-w + r, h - r, 90.0), (-w + r, -h + r, 180.0), (w - r, -h + r, 270.0)] {
        for i in 0..=6 {
            let a: f64 = (a0 + i as f64 * 15.0_f64).to_radians();
            pts.push([cx + r * a.cos(), cy + r * a.sin()]);
        }
    }
    pts
}

pub fn extent(pts: &[Pt]) -> Option<[f64; 4]> {
    let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    for p in pts {
        b[0] = b[0].min(p[0]);
        b[1] = b[1].min(p[1]);
        b[2] = b[2].max(p[0]);
        b[3] = b[3].max(p[1]);
    }
    if b[0] <= b[2] { Some(b) } else { None }
}

pub fn union(a: Option<[f64; 4]>, b: Option<[f64; 4]>) -> Option<[f64; 4]> {
    match (a, b) {
        (Some(a), Some(b)) => Some([a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])]),
        (a, None) => a,
        (None, b) => b,
    }
}

/// Natural sort key for designators: ("R", 12, "R12")
pub fn ref_key(r: &str) -> (String, u64, String) {
    let pre: String = r.chars().take_while(|c| !c.is_ascii_digit()).collect();
    let num: String = r[pre.len()..].chars().take_while(|c| c.is_ascii_digit()).collect();
    (pre.to_uppercase(), num.parse().unwrap_or(0), r.to_uppercase())
}

/// Fill in the bounding box (and an outline, if the board has none) once the board is complete.
pub fn finish(b: &mut Board) {
    let mut bb = None;
    for ring in &b.outline {
        bb = union(bb, extent(ring));
    }
    if bb.is_none() {
        for p in &b.parts {
            bb = union(bb, extent(&p.o));
        }
        for p in &b.pads {
            bb = union(bb, Some([p.x - p.w / 2.0, p.y - p.h / 2.0, p.x + p.w / 2.0, p.y + p.h / 2.0]));
        }
        let m = 3.0;
        let x = bb.unwrap_or([0.0, 0.0, 10.0, 10.0]);
        let x = [x[0] - m, x[1] - m, x[2] + m, x[3] + m];
        b.outline = vec![vec![[x[0], x[1]], [x[2], x[1]], [x[2], x[3]], [x[0], x[3]], [x[0], x[1]]]];
        bb = Some(x);
    }
    let x = bb.unwrap();
    b.bbox = [r4(x[0]), r4(x[1]), r4(x[2]), r4(x[3])];
}

/// Sort BOM lines (and the designators inside them) the way people read a BOM.
pub fn sort_bom(bom: &mut Vec<BomLine>) {
    for l in bom.iter_mut() {
        l.refs.sort_by_key(|r| ref_key(r));
        l.dnp.sort_by_key(|r| ref_key(r));
    }
    bom.sort_by(|a, b| {
        let ka = a.refs.first().or(a.dnp.first()).map(|r| ref_key(r));
        let kb = b.refs.first().or(b.dnp.first()).map(|r| ref_key(r));
        (a.refs.is_empty(), ka).cmp(&(b.refs.is_empty(), kb))
    });
}
