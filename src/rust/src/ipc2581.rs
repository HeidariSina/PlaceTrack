//! Reads an IPC-2581 file (Altium: File > Fabrication Outputs > IPC-2581) into a Board + BOM.

use crate::geom::*;
use roxmltree::{Document, Node};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug)]
enum Prim {
    Rect { w: f64, h: f64, r: f64 },
    Circle { d: f64 },
    Oval { w: f64, h: f64 },
    Poly(Vec<Pt>),
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Copper(u8),
    Silk(u8),
    Fab(u8),
    Other,
}

struct Ctx {
    sc: f64,
    prims: HashMap<String, Prim>,
    lw: HashMap<String, f64>,
    layers: HashMap<String, Kind>,
    layer_side: HashMap<String, u8>,
}

struct Pkg {
    outline: Vec<Pt>,
    pins: Vec<(String, Pt, f64, Option<Prim>)>,
}

struct Comp {
    r: String,
    pkg: String,
    part: String,
    side: u8,
    x: f64,
    y: f64,
    rot: f64,
    mirror: bool,
}

fn is(n: &Node, name: &str) -> bool {
    n.is_element() && n.tag_name().name() == name
}
fn el<'a, 'i>(n: Node<'a, 'i>, name: &str) -> Option<Node<'a, 'i>> {
    n.children().find(|c| is(c, name))
}
fn f(n: &Node, k: &str) -> f64 {
    n.attribute(k).and_then(|v| v.trim().parse::<f64>().ok()).filter(|v| v.is_finite()).unwrap_or(0.0)
}
fn tf(n: &Node, k: &str) -> bool {
    n.attribute(k).map(|v| v.eq_ignore_ascii_case("true")).unwrap_or(false)
}
fn units(u: Option<&str>, default: f64) -> f64 {
    match u.unwrap_or("").to_ascii_uppercase().as_str() {
        "MILLIMETER" | "MM" => 1.0,
        "INCH" => 25.4,
        "MICRON" => 0.001,
        "MILS" | "MIL" => 0.0254,
        _ => default,
    }
}

fn poly_pts(n: Node, sc: f64) -> Vec<Pt> {
    let mut pts: Vec<Pt> = vec![];
    for c in n.children().filter(|c| c.is_element()) {
        match c.tag_name().name() {
            "PolyBegin" | "PolyStepSegment" => pts.push([f(&c, "x") * sc, f(&c, "y") * sc]),
            "PolyStepCurve" => {
                let last = pts.last().copied().unwrap_or([0.0, 0.0]);
                let arc = arc_points(
                    last[0], last[1],
                    f(&c, "x") * sc, f(&c, "y") * sc,
                    f(&c, "centerX") * sc, f(&c, "centerY") * sc,
                    tf(&c, "clockwise"),
                );
                pts.extend(arc.into_iter().skip(1));
            }
            _ => {}
        }
    }
    pts
}

fn prim_of(entry: Node, sc: f64) -> Option<Prim> {
    for c in entry.descendants().skip(1).filter(|c| c.is_element()) {
        let w = f(&c, "width") * sc;
        let h = f(&c, "height") * sc;
        let p = match c.tag_name().name() {
            "RectCenter" | "RectCham" => Prim::Rect { w, h, r: 0.0 },
            "RectRound" => Prim::Rect { w, h, r: f(&c, "radius") * sc },
            "RectCorner" => {
                let (x0, y0) = (f(&c, "lowerLeftX") * sc, f(&c, "lowerLeftY") * sc);
                let (x1, y1) = (f(&c, "upperRightX") * sc, f(&c, "upperRightY") * sc);
                Prim::Poly(vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]])
            }
            "Circle" => Prim::Circle { d: f(&c, "diameter") * sc },
            "Oval" | "Ellipse" => Prim::Oval { w, h },
            "Donut" | "Thermal" | "Moire" => Prim::Circle { d: f(&c, "outerDiameter") * sc },
            "Octagon" | "Hexagon" | "Butterfly" | "Triangle" => {
                let d = (f(&c, "length").max(f(&c, "diameter")).max(f(&c, "size")) * sc).max(w);
                Prim::Circle { d }
            }
            "Diamond" => Prim::Poly(vec![[0.0, -h / 2.0], [w / 2.0, 0.0], [0.0, h / 2.0], [-w / 2.0, 0.0]]),
            "Polygon" => {
                let p = poly_pts(c, sc);
                if p.len() < 3 {
                    continue;
                }
                Prim::Poly(p)
            }
            _ => continue,
        };
        return Some(p);
    }
    None
}

fn prim_ref(n: Node, ctx: &Ctx) -> Option<Prim> {
    let r = el(n, "StandardPrimitiveRef").or_else(|| el(n, "UserPrimitiveRef"))?;
    ctx.prims.get(r.attribute("id")?).cloned()
}

fn prim_points(p: &Prim) -> Vec<Pt> {
    match p {
        Prim::Rect { w, h, r } => rrect(w / 2.0, h / 2.0, *r),
        Prim::Circle { d } => (0..24)
            .map(|i| {
                let a = i as f64 * std::f64::consts::TAU / 24.0;
                [d / 2.0 * a.cos(), d / 2.0 * a.sin()]
            })
            .collect(),
        Prim::Oval { w, h } => rrect(w / 2.0, h / 2.0, w.min(*h) / 2.0),
        Prim::Poly(v) => v.clone(),
    }
}

fn line_w(n: Node, ctx: &Ctx) -> f64 {
    if let Some(ld) = el(n, "LineDesc") {
        return f(&ld, "lineWidth") * ctx.sc;
    }
    if let Some(r) = el(n, "LineDescRef") {
        if let Some(w) = r.attribute("id").and_then(|id| ctx.lw.get(id)) {
            return *w;
        }
    }
    0.0
}

fn push_polyline(segs: &mut Vec<[f64; 5]>, pts: &[Pt], w: f64) {
    for s in pts.windows(2) {
        segs.push([r4(s[0][0]), r4(s[0][1]), r4(s[1][0]), r4(s[1][1]), r4(w)]);
    }
}

fn walk(n: Node, ctx: &Ctx, segs: &mut Vec<[f64; 5]>, fills: &mut Vec<Vec<Vec<Pt>>>) {
    let sc = ctx.sc;
    for c in n.children().filter(|c| c.is_element()) {
        match c.tag_name().name() {
            "Line" => {
                let w = line_w(c, ctx);
                segs.push([
                    r4(f(&c, "startX") * sc), r4(f(&c, "startY") * sc),
                    r4(f(&c, "endX") * sc), r4(f(&c, "endY") * sc), r4(w),
                ]);
            }
            "Arc" => {
                let w = line_w(c, ctx);
                let pts = arc_points(
                    f(&c, "startX") * sc, f(&c, "startY") * sc,
                    f(&c, "endX") * sc, f(&c, "endY") * sc,
                    f(&c, "centerX") * sc, f(&c, "centerY") * sc,
                    tf(&c, "clockwise"),
                );
                push_polyline(segs, &pts, w);
            }
            "Polyline" => {
                let w = line_w(c, ctx);
                push_polyline(segs, &poly_pts(c, sc), w);
            }
            "Polygon" => {
                let p = poly_pts(c, sc);
                if p.len() >= 3 {
                    let filled = el(c, "FillDesc").map(|fd| fd.attribute("fillProperty") != Some("HOLLOW")).unwrap_or(el(c, "LineDesc").is_none());
                    if filled {
                        fills.push(vec![rnd(p)]);
                    } else {
                        let w = line_w(c, ctx);
                        push_polyline(segs, &p, w);
                    }
                }
            }
            "Contour" => {
                let mut rings = vec![];
                for cc in c.children().filter(|x| is(x, "Polygon") || is(x, "Cutout")) {
                    let p = poly_pts(cc, sc);
                    if p.len() >= 3 {
                        rings.push(rnd(p));
                    }
                }
                if !rings.is_empty() {
                    fills.push(rings);
                }
            }
            "Features" => match (el(c, "Location"), prim_ref(c, ctx)) {
                (Some(loc), Some(prim)) => {
                    let rot = el(c, "Xform").map(|x| f(&x, "rotation")).unwrap_or(0.0);
                    let (x, y) = (f(&loc, "x") * sc, f(&loc, "y") * sc);
                    let pts = prim_points(&prim).into_iter().map(|q| xform(q, false, rot, x, y)).collect();
                    fills.push(vec![rnd(pts)]);
                }
                _ => walk(c, ctx, segs, fills),
            },
            "Pad" | "LayerPad" | "Hole" | "SlotCavity" | "LineDesc" | "FillDesc" => {}
            _ => walk(c, ctx, segs, fills),
        }
    }
}

fn mk_pad(r: &str, p: &str, s: u8, x: f64, y: f64, a: f64, mirror: bool, prim: &Prim) -> Pad {
    let (k, w, h, rr, pts) = match prim {
        Prim::Rect { w, h, r } => (0, *w, *h, *r, vec![]),
        Prim::Circle { d } => (1, *d, *d, 0.0, vec![]),
        Prim::Oval { w, h } => (2, *w, *h, 0.0, vec![]),
        Prim::Poly(v) => {
            let pts: Vec<Pt> = v.iter().map(|q| [r4(if mirror { -q[0] } else { q[0] }), r4(q[1])]).collect();
            let e = extent(&pts).unwrap_or([0.0; 4]);
            (3, e[2] - e[0], e[3] - e[1], 0.0, pts)
        }
    };
    Pad { r: r.into(), p: p.into(), s, k, x: r4(x), y: r4(y), w: r4(w), h: r4(h), a: r4(a), rr: r4(rr), pts }
}

fn add_footprint(line: &mut BomLine, pkg: &str) {
    // "Distinguish different footprints with the same name" adds _1, _2 ... : hide that again
    let base = match pkg.rsplit_once('_') {
        Some((b, n)) if !b.is_empty() && !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()) => b,
        _ => pkg,
    };
    if base.is_empty() || line.footprint.split(", ").any(|x| x == base) {
        return;
    }
    if !line.footprint.is_empty() {
        line.footprint.push_str(", ");
    }
    line.footprint.push_str(base);
}

fn inside(b: Option<[f64; 4]>, p: Pt, m: f64) -> bool {
    b.map(|b| p[0] >= b[0] - m && p[0] <= b[2] + m && p[1] >= b[1] - m && p[1] <= b[3] + m).unwrap_or(false)
}

pub fn parse(text: &str, fallback_name: &str) -> Result<Imported, String> {
    let opts = roxmltree::ParsingOptions { allow_dtd: true, ..Default::default() };
    let doc = Document::parse_with_options(text, opts).map_err(|e| format!("This is not a valid XML file: {e}"))?;
    if doc.root_element().tag_name().name() != "IPC-2581" {
        return Err("This file is not an IPC-2581 export".into());
    }

    let cad_sc = doc.descendants().find(|n| is(n, "CadHeader")).map(|n| units(n.attribute("units"), 1.0)).unwrap_or(1.0);
    let mut ctx = Ctx { sc: cad_sc, prims: HashMap::new(), lw: HashMap::new(), layers: HashMap::new(), layer_side: HashMap::new() };

    for d in doc.descendants().filter(|n| n.is_element()) {
        match d.tag_name().name() {
            "DictionaryStandard" | "DictionaryUser" => {
                let sc = units(d.attribute("units"), cad_sc);
                for en in d.children().filter(|c| c.is_element()) {
                    if let (Some(id), Some(p)) = (en.attribute("id"), prim_of(en, sc)) {
                        ctx.prims.insert(id.to_string(), p);
                    }
                }
            }
            "DictionaryLineDesc" => {
                let sc = units(d.attribute("units"), cad_sc);
                for en in d.children().filter(|c| c.is_element()) {
                    if let (Some(id), Some(ld)) = (en.attribute("id"), el(en, "LineDesc")) {
                        ctx.lw.insert(id.to_string(), f(&ld, "lineWidth") * sc);
                    }
                }
            }
            "Layer" => {
                let (Some(name), Some(func)) = (d.attribute("name"), d.attribute("layerFunction")) else { continue };
                let lname = name.to_lowercase();
                let side_attr = d.attribute("side").unwrap_or("").to_ascii_uppercase();
                let explicit = match side_attr.as_str() {
                    "TOP" => Some(0u8),
                    "BOTTOM" => Some(1u8),
                    _ => None,
                };
                let side = explicit.unwrap_or(if lname.starts_with("top") || lname.contains(" top") {
                    0
                } else if lname.starts_with("bot") || lname.contains("bottom") {
                    1
                } else {
                    2
                });
                let func = func.to_ascii_uppercase();
                let kind = if matches!(func.as_str(), "SIGNAL" | "CONDUCTOR" | "PLANE" | "MIXED" | "CONDFILM" | "CONDFOIL") {
                    match explicit {
                        Some(s) => Kind::Copper(s),
                        None => Kind::Other,
                    }
                } else if matches!(func.as_str(), "LEGEND" | "SILKSCREEN") && side < 2 {
                    Kind::Silk(side)
                } else if func == "DOCUMENT" && side < 2 && (lname.contains("assembly") || lname.contains("fab")) {
                    Kind::Fab(side)
                } else {
                    Kind::Other
                };
                ctx.layers.insert(name.to_string(), kind);
                ctx.layer_side.insert(name.to_string(), side);
            }
            _ => {}
        }
    }

    let step = doc.descendants().find(|n| is(n, "Step")).ok_or("The file has no board data (no <Step>)")?;
    let sc = ctx.sc;
    let mut board = Board { source: "ipc2581".into(), ..Default::default() };

    // board outline (and cut-outs)
    if let Some(pr) = el(step, "Profile") {
        for c in pr.descendants().filter(|c| is(c, "Polygon") || is(c, "Cutout")) {
            let p = poly_pts(c, sc);
            if p.len() >= 3 {
                board.outline.push(rnd(p));
            }
        }
    }

    // footprints
    let mut pkgs: HashMap<String, Pkg> = HashMap::new();
    for pk in step.children().filter(|c| is(c, "Package")) {
        let Some(name) = pk.attribute("name") else { continue };
        let outline = el(pk, "Outline").and_then(|o| el(o, "Polygon")).map(|p| poly_pts(p, sc)).unwrap_or_default();
        let pins = pk
            .children()
            .filter(|c| is(c, "Pin"))
            .filter_map(|pin| {
                let loc = el(pin, "Location")?;
                let rot = el(pin, "Xform").map(|x| f(&x, "rotation")).unwrap_or(0.0);
                Some((pin.attribute("number").unwrap_or("").to_string(), [f(&loc, "x") * sc, f(&loc, "y") * sc], rot, prim_ref(pin, &ctx)))
            })
            .collect();
        pkgs.insert(name.to_string(), Pkg { outline, pins });
    }

    // placed parts
    let mut comps: Vec<Comp> = vec![];
    for c in step.children().filter(|c| is(c, "Component")) {
        let Some(r) = c.attribute("refDes").filter(|r| !r.is_empty()) else { continue };
        let side = c.attribute("layerRef").and_then(|l| ctx.layer_side.get(l)).copied().unwrap_or(0);
        let xf = el(c, "Xform");
        let loc = el(c, "Location");
        comps.push(Comp {
            r: r.to_string(),
            pkg: c.attribute("packageRef").unwrap_or("").to_string(),
            part: c.attribute("part").unwrap_or("").to_string(),
            side: if side == 1 { 1 } else { 0 },
            x: loc.map(|l| f(&l, "x")).unwrap_or(0.0) * sc,
            y: loc.map(|l| f(&l, "y")).unwrap_or(0.0) * sc,
            rot: xf.map(|x| f(&x, "rotation")).unwrap_or(0.0),
            mirror: xf.map(|x| tf(&x, "mirror")).unwrap_or(false),
        });
    }

    // copper pads that belong to a part
    let mut seen = HashSet::new();
    for n in step.descendants().filter(|n| is(n, "LayerPad") || is(n, "Pad")) {
        let layer = n
            .attribute("layerRef")
            .or_else(|| n.ancestors().find(|a| is(a, "LayerFeature")).and_then(|a| a.attribute("layerRef")));
        let Some(Kind::Copper(s)) = layer.and_then(|l| ctx.layers.get(l)).copied() else { continue };
        let Some(pr) = el(n, "PinRef") else { continue };
        let r = pr.attribute("componentRef").unwrap_or("");
        if r.is_empty() {
            continue;
        }
        let pin = pr.attribute("pin").unwrap_or("");
        let Some(prim) = prim_ref(n, &ctx) else { continue };
        let loc = el(n, "Location");
        let (x, y) = (loc.map(|l| f(&l, "x")).unwrap_or(0.0) * sc, loc.map(|l| f(&l, "y")).unwrap_or(0.0) * sc);
        let xf = el(n, "Xform");
        let rot = xf.map(|x| f(&x, "rotation")).unwrap_or(0.0);
        let mirror = xf.map(|x| tf(&x, "mirror")).unwrap_or(false);
        let key = (r.to_string(), pin.to_string(), s, (x * 1000.0).round() as i64, (y * 1000.0).round() as i64);
        if seen.insert(key) {
            board.pads.push(mk_pad(r, pin, s, x, y, rot, mirror, &prim));
        }
    }

    // parts with no pads in the copper data: build them from the footprint's pins
    let with_pads: HashSet<String> = board.pads.iter().map(|p| p.r.clone()).collect();
    for c in &comps {
        if with_pads.contains(&c.r) {
            continue;
        }
        if let Some(pk) = pkgs.get(&c.pkg) {
            for (num, loc, prot, prim) in &pk.pins {
                if let Some(prim) = prim {
                    let p = xform(*loc, c.mirror, c.rot, c.x, c.y);
                    board.pads.push(mk_pad(&c.r, num, c.side, p[0], p[1], c.rot + prot, c.mirror, prim));
                }
            }
        }
    }

    // silkscreen and assembly drawing
    for lf in step.children().filter(|c| is(c, "LayerFeature")) {
        let Some(kind) = lf.attribute("layerRef").and_then(|l| ctx.layers.get(l)).copied() else { continue };
        match kind {
            Kind::Silk(s) => walk(lf, &ctx, &mut board.silk[s as usize], &mut board.silk_fill[s as usize]),
            Kind::Fab(s) => {
                let mut ignore = vec![];
                walk(lf, &ctx, &mut board.fab[s as usize], &mut ignore);
            }
            _ => {}
        }
    }

    // part outlines
    let mut pad_box: HashMap<&str, [f64; 4]> = HashMap::new();
    for p in &board.pads {
        let r = (p.w.max(p.h)) / 2.0;
        let b = Some([p.x - r, p.y - r, p.x + r, p.y + r]);
        let e = union(pad_box.get(p.r.as_str()).copied(), b).unwrap();
        pad_box.insert(p.r.as_str(), e);
    }
    let mut parts = vec![];
    for c in &comps {
        let pb = pad_box.get(c.r.as_str()).copied();
        let mut o: Vec<Pt> = vec![];
        if let Some(pk) = pkgs.get(&c.pkg) {
            if pk.outline.len() >= 3 {
                let t = |m: bool| -> Vec<Pt> { pk.outline.iter().map(|q| xform(*q, m, c.rot, c.x, c.y)).collect() };
                o = t(c.mirror);
                if let Some(pb) = pb {
                    let centre = [(pb[0] + pb[2]) / 2.0, (pb[1] + pb[3]) / 2.0];
                    if !inside(extent(&o), centre, 0.3) {
                        let alt = t(!c.mirror);
                        if inside(extent(&alt), centre, 0.3) {
                            o = alt;
                        }
                    }
                }
            }
        }
        // an outline that covers less than half of the pads is a placeholder (some Altium footprints have a 1 mm
        // square at pin 1): draw the area of the pads instead
        if o.len() >= 3 {
            if let Some(ext) = extent(&o) {
                let pads: Vec<&Pad> = board.pads.iter().filter(|q| q.r == c.r).collect();
                let covered = pads.iter().filter(|q| inside(Some(ext), [q.x, q.y], 0.3)).count();
                if !pads.is_empty() && covered * 2 < pads.len() {
                    o.clear();
                }
            }
        }
        if o.len() < 3 {
            let b = pb.map(|b| [b[0] - 0.25, b[1] - 0.25, b[2] + 0.25, b[3] + 0.25]).unwrap_or([c.x - 0.5, c.y - 0.5, c.x + 0.5, c.y + 0.5]);
            o = vec![[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
        }
        parts.push(PartGeom { r: c.r.clone(), s: c.side, x: r4(c.x), y: r4(c.y), a: r4(c.rot), o: rnd(o) });
    }
    board.parts = parts;

    // BOM: one line per real component (same Vault / part number = same line)
    let mut bom: Vec<BomLine> = vec![];
    let mut idx: HashMap<String, usize> = HashMap::new();
    for b in doc.descendants().filter(|n| is(n, "Bom")) {
        for it in b.children().filter(|n| is(n, "BomItem")) {
            let pn = it.attribute("OEMDesignNumberRef").unwrap_or("").trim();
            let ipn = it.attribute("internalPartNumber").unwrap_or("").trim();
            let desc = it.attribute("description").unwrap_or("").trim();
            let mut value = String::new();
            for t in it.descendants().filter(|n| is(n, "Textual")) {
                let name = t.attribute("textualCharacteristicName").or(t.attribute("definitionName")).unwrap_or("").to_lowercase();
                let v = t.attribute("textualCharacteristicValue").unwrap_or("").trim();
                if !v.is_empty() && (name == "value" || name == "comment") {
                    value = v.to_string();
                }
            }
            let key = if !pn.is_empty() {
                pn.to_string()
            } else if !ipn.is_empty() {
                format!("ipn:{ipn}")
            } else {
                format!("desc:{desc}|{value}")
            };
            let i = match idx.get(&key) {
                Some(i) => *i,
                None => {
                    bom.push(BomLine {
                        key: key.clone(),
                        value,
                        description: desc.to_string(),
                        part_number: pn.strip_prefix("Vault:").unwrap_or(pn).to_string(),
                        ..Default::default()
                    });
                    idx.insert(key, bom.len() - 1);
                    bom.len() - 1
                }
            };
            let line = &mut bom[i];
            for rd in it.children().filter(|n| is(n, "RefDes")) {
                let Some(name) = rd.attribute("name").filter(|n| !n.is_empty()) else { continue };
                add_footprint(line, rd.attribute("packageRef").unwrap_or(""));
                if rd.attribute("populate").map(|v| v.eq_ignore_ascii_case("false")).unwrap_or(false) {
                    line.dnp.push(name.to_string());
                } else {
                    line.refs.push(name.to_string());
                }
            }
        }
    }
    if bom.is_empty() {
        // no BOM in the file: group by part name
        for c in &comps {
            let key = if c.part.is_empty() { c.pkg.clone() } else { c.part.clone() };
            let i = match idx.get(&key) {
                Some(i) => *i,
                None => {
                    bom.push(BomLine { key: key.clone(), description: key.clone(), ..Default::default() });
                    idx.insert(key, bom.len() - 1);
                    bom.len() - 1
                }
            };
            add_footprint(&mut bom[i], &c.pkg);
            bom[i].refs.push(c.r.clone());
        }
    }
    sort_bom(&mut bom);
    finish(&mut board);

    let name = step.attribute("name").filter(|n| !n.is_empty()).unwrap_or(fallback_name).to_string();
    Ok(Imported { board, bom, name })
}

#[cfg(test)]
mod tests {
    #[test]
    fn sample_file() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../samples/Adaptor.cvg");
        let Ok(text) = std::fs::read_to_string(path) else { return };
        let im = super::parse(&text, "x").unwrap();
        let b = &im.board;
        println!("name {} bbox {:?} outline rings {}", im.name, b.bbox, b.outline.len());
        println!("parts {} pads {} silk {}/{} fills {}/{} fab {}/{}", b.parts.len(), b.pads.len(), b.silk[0].len(), b.silk[1].len(), b.silk_fill[0].len(), b.silk_fill[1].len(), b.fab[0].len(), b.fab[1].len());
        for p in &b.parts {
            println!("  {} side {} at ({}, {}) rot {} outline {:?}", p.r, p.s, p.x, p.y, p.a, crate::geom::extent(&p.o));
        }
        for l in &im.bom {
            println!("  line {} | {} | {} | {:?} dnp {:?}", l.part_number, l.description, l.footprint, l.refs, l.dnp);
        }
        assert_eq!(b.parts.len(), 5);
        assert_eq!(im.bom.len(), 4);
    }
}

#[cfg(test)]
mod real_board {
    /// The ADA AT-C-S LV board with its order BOM: every BOM designator must have a position, on the side the BOM says.
    #[test]
    fn ada_with_order_bom() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../samples/");
        let Ok(text) = std::fs::read_to_string(format!("{root}ADA AT-C-S LV_PCB.cvg")) else { return };
        let t = std::time::Instant::now();
        let im = super::parse(&text, "x").unwrap();
        let b = &im.board;
        println!("parse {:?}; name {} bbox {:?}", t.elapsed(), im.name, b.bbox);
        println!("parts {} (top {}, bottom {}), pads {}, silk {}/{}, fab {}/{}", b.parts.len(),
            b.parts.iter().filter(|p| p.s == 0).count(), b.parts.iter().filter(|p| p.s == 1).count(),
            b.pads.len(), b.silk[0].len(), b.silk[1].len(), b.fab[0].len(), b.fab[1].len());
        let bom = crate::pnp::parse_order_bom(&format!("{root}BOM_ADA_AT-C-S_LV_full.xlsx")).unwrap();
        let pos: std::collections::HashMap<_, _> = b.parts.iter().map(|p| (p.r.to_uppercase(), p)).collect();
        let mut missing = vec![];
        let mut wrong_side = vec![];
        for l in &bom {
            let lay = l.layer.to_lowercase();
            for r in &l.refs {
                match pos.get(&r.to_uppercase()) {
                    None => missing.push(r.clone()),
                    Some(p) => {
                        let ok = (p.s == 0 && lay.contains("top")) || (p.s == 1 && lay.contains("bot"));
                        if !ok { wrong_side.push(format!("{r} ({}, BOM says {})", p.s, l.layer)); }
                    }
                }
            }
        }
        let in_bom: std::collections::HashSet<String> = bom.iter().flat_map(|l| l.refs.iter().map(|r| r.to_uppercase())).collect();
        let extra: Vec<_> = b.parts.iter().filter(|p| !in_bom.contains(&p.r.to_uppercase())).map(|p| p.r.clone()).collect();
        println!("missing {missing:?}\nwrong side {wrong_side:?}\nextra {extra:?}");
        // pads of every part must sit inside (or touch) its outline: catches wrong mirroring on the bottom
        let mut off = vec![];
        for p in &b.parts {
            let Some(e) = crate::geom::extent(&p.o) else { continue };
            let pads: Vec<_> = b.pads.iter().filter(|q| q.r == p.r).collect();
            if pads.is_empty() { continue; }
            let inside = pads.iter().filter(|q| q.x >= e[0] - 0.6 && q.x <= e[2] + 0.6 && q.y >= e[1] - 0.6 && q.y <= e[3] + 0.6).count();
            if inside * 2 < pads.len() { off.push(format!("{} s{} {}/{}", p.r, p.s, inside, pads.len())); }
        }
        println!("pads outside their part outline: {off:?}");
        assert!(missing.is_empty(), "every BOM designator has a position");
        assert!(off.is_empty(), "pads lie on their part");
        // the BOM's Layer column says Top for C5001, the board has it on the bottom (a real difference in the files)
        assert_eq!(wrong_side, vec!["C5001 (1, BOM says Top)".to_string()]);
    }
}
