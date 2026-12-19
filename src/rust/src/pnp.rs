//! The order BOM (Excel/CSV), and the fallback import: Altium Pick and Place file (CSV or text) + optional BOM.
//! Parts are drawn as boxes because these files have no pad shapes.

use crate::geom::*;
use std::collections::HashMap;

pub fn decode(b: &[u8]) -> String {
    if b.starts_with(&[0xFF, 0xFE]) {
        let u: Vec<u16> = b[2..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        return String::from_utf16_lossy(&u);
    }
    if b.starts_with(&[0xFE, 0xFF]) {
        let u: Vec<u16> = b[2..].chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        return String::from_utf16_lossy(&u);
    }
    let b = b.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(b);
    match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) => b.iter().map(|&c| c as char).collect(), // Windows-1252 / Latin-1
    }
}

pub fn read_text(path: &str) -> Result<String, String> {
    let b = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    Ok(decode(&b))
}

fn norm(s: &str) -> String {
    let s = s.to_lowercase().replace("(mm)", "").replace("(mils)", "").replace("(mil)", "");
    s.chars().filter(|c| c.is_alphanumeric()).collect()
}

fn find(h: &[String], cands: &[&str]) -> Option<usize> {
    cands.iter().find_map(|c| h.iter().position(|x| x == c))
}

fn csv_line(line: &str, d: u8) -> Vec<String> {
    let mut r = csv::ReaderBuilder::new().has_headers(false).delimiter(d).flexible(true).from_reader(line.as_bytes());
    r.records().next().and_then(|x| x.ok()).map(|x| x.iter().map(|s| s.to_string()).collect()).unwrap_or_default()
}

fn ws_split(line: &str) -> Vec<String> {
    let mut out = vec![];
    let mut cur = String::new();
    let (mut inq, mut has) = (false, false);
    for ch in line.chars() {
        match ch {
            '"' => {
                inq = !inq;
                has = true;
            }
            c if c.is_whitespace() && !inq => {
                if has || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                    has = false;
                }
            }
            c => cur.push(c),
        }
    }
    if has || !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// "12.5mm" -> (12.5, Some(1.0)), "500mil" -> (500, Some(0.0254)), "3" -> (3, None)
fn num(s: &str) -> (f64, Option<f64>) {
    let t = s.trim().to_lowercase();
    let n: String = t.chars().take_while(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+')).collect();
    let unit = if t.ends_with("mil") || t.ends_with("mils") {
        Some(0.0254)
    } else if t.ends_with("mm") {
        Some(1.0)
    } else {
        None
    };
    (n.parse().unwrap_or(0.0), unit)
}

/// Rough body size (mm) from a footprint name, for drawing.
fn body_size(fp: &str) -> (f64, f64) {
    let f = fp.to_uppercase();
    for (code, w, h) in [
        ("01005", 0.4, 0.2), ("0201", 0.6, 0.3), ("0402", 1.0, 0.5), ("0603", 1.6, 0.8), ("0805", 2.0, 1.25),
        ("1206", 3.2, 1.6), ("1210", 3.2, 2.5), ("1812", 4.5, 3.2), ("2010", 5.0, 2.5), ("2512", 6.3, 3.2),
    ] {
        if f.contains(code) {
            return (w, h);
        }
    }
    if f.contains("SOT") {
        return (2.9, 2.4);
    }
    if f.contains("SOIC") || f.contains("SO8") || f.contains("SO-8") {
        return (5.0, 6.0);
    }
    (2.0, 2.0)
}

pub fn split_refs(s: &str) -> Vec<String> {
    let mut out = vec![];
    for tok in s.split(|c: char| c == ',' || c == ';' || c.is_whitespace()).map(str::trim).filter(|t| !t.is_empty()) {
        if let Some((a, b)) = tok.split_once('-') {
            let (pa, na, _) = ref_key(a);
            let (pb, nb, _) = ref_key(b);
            if !pa.is_empty() && pa == pb && na > 0 && nb >= na && nb - na < 1000 && a.len() > pa.len() && b.len() > pb.len() {
                for n in na..=nb {
                    out.push(format!("{}{}", &a[..pa.len()], n));
                }
                continue;
            }
        }
        out.push(tok.to_string());
    }
    out
}

/// Excel Online / SharePoint sometimes saves a file whose local zip headers carry a different time than the
/// central directory. Excel doesn't care, the zip reader refuses it: copy the central directory's time into
/// the local headers (in memory only; the file on disk is not touched).
fn fix_zip_times(b: &mut [u8]) {
    let u16_at = |b: &[u8], i: usize| u16::from_le_bytes([b[i], b[i + 1]]) as usize;
    let u32_at = |b: &[u8], i: usize| u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) as usize;
    // end of central directory record: signature PK\5\6, within the last 64 KiB + 22 bytes
    let lo = b.len().saturating_sub(65_557);
    let Some(eocd) = (lo..b.len().saturating_sub(21)).rev().find(|&i| b[i..i + 4] == [0x50, 0x4b, 0x05, 0x06]) else { return };
    let (count, mut at) = (u16_at(b, eocd + 10), u32_at(b, eocd + 16));
    for _ in 0..count {
        if at + 46 > b.len() || b[at..at + 4] != [0x50, 0x4b, 0x01, 0x02] {
            return;
        }
        let (time, date) = ([b[at + 12], b[at + 13]], [b[at + 14], b[at + 15]]);
        let local = u32_at(b, at + 42);
        if local + 30 <= b.len() && b[local..local + 4] == [0x50, 0x4b, 0x03, 0x04] {
            b[local + 10..local + 12].copy_from_slice(&time);
            b[local + 12..local + 14].copy_from_slice(&date);
        }
        at += 46 + u16_at(b, at + 28) + u16_at(b, at + 30) + u16_at(b, at + 32);
    }
}

fn table_rows(path: &str) -> Result<Vec<Vec<String>>, String> {
    let ext = std::path::Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    if matches!(ext.as_str(), "xlsx" | "xls" | "xlsm" | "xlsb" | "ods") {
        use calamine::{open_workbook_auto_from_rs, Reader};
        let mut bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
        if ext != "xls" {
            fix_zip_times(&mut bytes);
        }
        let mut wb = open_workbook_auto_from_rs(std::io::Cursor::new(bytes)).map_err(|e| format!("Could not open the BOM: {e}"))?;
        let first = wb.sheet_names().first().cloned().ok_or("The BOM workbook is empty")?;
        let range = wb.worksheet_range(&first).map_err(|e| format!("Could not read the BOM: {e}"))?;
        return Ok(range.rows().map(|r| r.iter().map(|c| c.to_string()).collect()).collect());
    }
    let text = read_text(path)?;
    let head: String = text.lines().take(40).collect::<Vec<_>>().join("\n");
    let d = [b',', b';', b'\t'].into_iter().max_by_key(|d| head.bytes().filter(|b| b == d).count()).unwrap();
    let mut r = csv::ReaderBuilder::new().has_headers(false).delimiter(d).flexible(true).from_reader(text.as_bytes());
    Ok(r.records().filter_map(|x| x.ok()).map(|x| x.iter().map(|s| s.to_string()).collect()).collect())
}

/// The order BOM (Excel or CSV) exactly as it is: every row with designators becomes one assembly step, in file order.
/// Nothing is merged or re-sorted, so rows you merged by hand (e.g. 49.9R and 50R) stay one step.
pub fn parse_order_bom(path: &str) -> Result<Vec<BomLine>, String> {
    let rows = table_rows(path)?;
    let des = ["designator", "designators", "refdes", "reference", "references", "refdesignator", "partreference"];
    let hi = rows
        .iter()
        .take(60)
        .position(|r| r.iter().any(|c| des.contains(&norm(c).as_str())))
        .ok_or("No 'Designator' column found in the BOM. The first row of the table needs a header like 'Designator'.")?;
    let headers: Vec<String> = rows[hi].iter().map(|c| c.trim().to_string()).collect();
    let hn: Vec<String> = headers.iter().map(|c| norm(c)).collect();
    let c_des = find(&hn, &des).unwrap();
    let c_val = find(&hn, &["value", "comment", "val"]);
    let c_desc = find(&hn, &["description", "desc"]);
    let c_fp = find(&hn, &["footprint", "package", "pattern", "case", "casepackage"]);
    let c_pn = find(&hn, &["manufacturerpartnumber1", "manufacturerpartnumber", "mfrpartnumber", "mfrpn", "mpn", "partnumber", "designitemid", "itemid", "libref"]);
    let c_qty = find(&hn, &["quantity", "qty", "count"]);
    let c_layer = find(&hn, &["layer", "side", "mountside"]);
    let c_notes = find(&hn, &["bomnotes", "notes", "note", "remarks", "remark", "assemblynotes"]);
    let supplier = ["mouser", "digikey", "farnell", "lcsc", "arrow", "supplier", "distributor", "vendor", "order"];
    let c_order = hn.iter().position(|h| {
        !h.contains("qty") && !h.contains("quantity") && supplier.iter().any(|s| h.contains(s)) && (h.ends_with("pn") || h.contains("partnumber") || h.ends_with("no") || h.ends_with("number") || h.ends_with("sku") || h.ends_with("code"))
    });
    let used: Vec<usize> = [Some(c_des), c_val, c_desc, c_fp, c_pn, c_qty, c_layer, c_notes, c_order].into_iter().flatten().collect();

    let mut out: Vec<BomLine> = vec![];
    for (n, r) in rows[hi + 1..].iter().enumerate() {
        let g = |c: Option<usize>| c.and_then(|i| r.get(i)).map(|s| s.trim().to_string()).unwrap_or_default();
        let refs = split_refs(&g(Some(c_des)));
        if refs.is_empty() {
            continue;
        }
        let info = headers
            .iter()
            .enumerate()
            .filter(|(i, h)| !used.contains(i) && !h.is_empty())
            .filter_map(|(i, h)| r.get(i).map(|v| v.trim()).filter(|v| !v.is_empty()).map(|v| (h.clone(), v.to_string())))
            .collect();
        out.push(BomLine {
            key: format!("row{}", n + 1),
            value: g(c_val),
            description: g(c_desc),
            part_number: g(c_pn),
            footprint: g(c_fp),
            refs,
            qty: g(c_qty),
            layer: g(c_layer),
            notes: g(c_notes),
            order_pn: g(c_order),
            info,
            ..Default::default()
        });
    }
    if out.is_empty() {
        return Err("The BOM has a header row but no rows with designators".into());
    }
    // a designator in two rows would be placed twice: keep it only in the first row
    let mut seen = std::collections::HashSet::new();
    for l in out.iter_mut() {
        l.refs.retain(|r| seen.insert(r.to_uppercase()));
    }
    Ok(out)
}

pub fn import(pnp_path: &str, bom_path: Option<&str>) -> Result<Imported, String> {
    let text = read_text(pnp_path)?;
    let lines: Vec<&str> = text.lines().collect();
    let hi = lines
        .iter()
        .position(|l| l.to_lowercase().contains("designator"))
        .ok_or("Could not find the header line (the one with 'Designator') in the Pick and Place file")?;
    let pre_mil = lines[..hi].iter().any(|l| {
        let l = l.to_lowercase();
        l.contains("units") && l.contains("mil")
    });
    let header = lines[hi];
    let delim = if header.contains(',') {
        Some(b',')
    } else if header.contains('\t') {
        Some(b'\t')
    } else if header.contains(';') {
        Some(b';')
    } else {
        None
    };
    let split = |l: &str| -> Vec<String> {
        match delim {
            Some(d) => csv_line(l, d),
            None => ws_split(l),
        }
    };
    let hraw = split(header);
    let hn: Vec<String> = hraw.iter().map(|h| norm(h)).collect();
    let c_des = find(&hn, &["designator", "refdes", "reference"]).ok_or("No Designator column")?;
    let c_x = find(&hn, &["centerx", "midx", "x", "refx", "padx", "posx", "locationx"]).ok_or("No X column in the Pick and Place file")?;
    let c_y = find(&hn, &["centery", "midy", "y", "refy", "pady", "posy", "locationy"]).ok_or("No Y column in the Pick and Place file")?;
    let c_rot = find(&hn, &["rotation", "rot", "angle"]);
    let c_layer = find(&hn, &["layer", "side", "tb", "mountside"]);
    let c_fp = find(&hn, &["footprint", "package", "pattern"]);
    let c_cmt = find(&hn, &["comment", "value", "val"]);
    let col_mil = hraw[c_x].to_lowercase().contains("mil");
    let base = if col_mil || pre_mil { 0.0254 } else { 1.0 };

    let mut board = Board { source: "pnp".into(), ..Default::default() };
    let mut groups: Vec<BomLine> = vec![];
    let mut gidx: HashMap<String, usize> = HashMap::new();
    for l in &lines[hi + 1..] {
        if l.trim().is_empty() {
            continue;
        }
        let fields = split(l);
        let get = |i: Option<usize>| i.and_then(|i| fields.get(i)).map(|s| s.trim().to_string()).unwrap_or_default();
        let r = get(Some(c_des));
        if r.is_empty() {
            continue;
        }
        let (x, ux) = num(&get(Some(c_x)));
        let (y, uy) = num(&get(Some(c_y)));
        let (x, y) = (x * ux.unwrap_or(base), y * uy.unwrap_or(base));
        let rot = num(&get(c_rot)).0;
        let layer = get(c_layer).to_lowercase();
        let side = if layer.contains("bottom") || layer == "b" || layer == "bot" { 1 } else { 0 };
        let fp = get(c_fp);
        let cmt = get(c_cmt);
        let (w, h) = body_size(&fp);
        let o: Vec<Pt> = rrect(w / 2.0, h / 2.0, 0.0).into_iter().map(|q| xform(q, false, rot, x, y)).collect();
        board.parts.push(PartGeom { r: r.clone(), s: side, x: r4(x), y: r4(y), a: r4(rot), o: rnd(o) });

        let key = format!("{cmt}|{fp}");
        let i = match gidx.get(&key) {
            Some(i) => *i,
            None => {
                groups.push(BomLine { key: key.clone(), value: cmt.clone(), footprint: fp.clone(), ..Default::default() });
                gidx.insert(key, groups.len() - 1);
                groups.len() - 1
            }
        };
        groups[i].refs.push(r);
    }
    if board.parts.is_empty() {
        return Err("No parts found in the Pick and Place file".into());
    }
    let bom = match bom_path.filter(|p| !p.is_empty()) {
        Some(p) => parse_order_bom(p)?,
        None => {
            let mut g = groups;
            sort_bom(&mut g);
            g
        }
    };
    finish(&mut board);
    let name = std::path::Path::new(pnp_path).file_stem().and_then(|s| s.to_str()).unwrap_or("Board").replace("Pick Place for ", "");
    Ok(Imported { board, bom, name })
}

#[cfg(test)]
mod tests {
    #[test]
    fn order_bom_sample() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../samples/BOM_ADA_AT-C-S_LV_full.xlsx");
        if !std::path::Path::new(path).exists() {
            return;
        }
        let bom = super::parse_order_bom(path).unwrap();
        for l in &bom {
            println!("{} | {} | {} | {} | qty {} | {} | {} | {:?} | notes {:.40} | {:?}", l.key, l.value, l.footprint, l.part_number, l.qty, l.layer, l.order_pn, l.refs, l.notes, l.info);
        }
        // every row stays its own step, in file order
        assert_eq!(bom[0].refs, vec!["B2000"]);
        assert_eq!(bom[2].value, "4.7u");
        assert_eq!(bom[2].refs.len(), 10);
        assert_eq!(bom[2].order_pn, "81-GCM21BR71C475KA3L");
        assert_eq!(bom[2].part_number, "GCM21BR71C475KA73L");
        let total: usize = bom.iter().map(|l| l.refs.len()).sum();
        let qty: usize = bom.iter().map(|l| l.qty.parse::<usize>().unwrap_or(0)).sum();
        assert_eq!(total, qty, "designators match the Quantity column");
    }
}
