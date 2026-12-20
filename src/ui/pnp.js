'use strict';
// PlaceTrack: the pick-and-place (PnP) machine
// - library of what the machine can place (DB\pnp.db): resistors, caps, inductors by value + size, other parts by part number
// - sizes both ways: imperial 0402 = metric 1005 (enter one, the other follows)
// - BOM rows that match the library go on the machine when a board is assembled "Manual + PnP"

// ------------------------------------------------------------------ sizes and values
const SIZES = [['01005', '0402'], ['0201', '0603'], ['0402', '1005'], ['0603', '1608'], ['0805', '2012'], ['1008', '2520'],
  ['1206', '3216'], ['1210', '3225'], ['1806', '4516'], ['1812', '4532'], ['2010', '5025'], ['2220', '5750'], ['2512', '6332']];
const IMP2MET = Object.fromEntries(SIZES), MET2IMP = Object.fromEntries(SIZES.map(([a, b]) => [b, a]));
const KINDS = [['R', 'Resistor'], ['C', 'Capacitor'], ['L', 'Inductor'], ['X', 'Other']];
const KIND_NAME = Object.fromEntries(KINDS);

/** size of a footprint: IPC names (RESC1005…, CAPC1608…) are metric, "(0402)" or a bare 0603 is imperial */
function fpSize(text) {
  const t = String(text || '');
  let m = t.match(/(?:CAP|RES|IND|LED|DIO|FUS)[A-Z]{1,2}(\d{4})(?=X|\b)/i);
  if (m && MET2IMP[m[1]]) return { imp: MET2IMP[m[1]], met: m[1] };
  m = t.match(/\((\d{4,5})\)/);
  if (m && IMP2MET[m[1]]) return { imp: m[1], met: IMP2MET[m[1]] };
  m = t.match(/(?:^|[^\d.])(\d{4,5})(?![\d.])/);
  if (m && IMP2MET[m[1]]) return { imp: m[1], met: IMP2MET[m[1]] };
  return null;
}

const MULT = { p: 1e-12, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, R: 1, r: 1 };
/** "100n", "4.7u", "4k7", "2.2K", "10R", "0", "100nF", "10 kΩ" → number in base units, or null */
function parseValue(v) {
  let s = String(v || '').trim().replace(/[µμ]/g, 'u').replace(/\s+(?=[pnumkKMGRrΩ])/g, '').split(/[@\s,;(/]/)[0];
  s = s.replace(/(Ω|ohms?)$/i, '').replace(/(?<=[\dpnumkKMGRr])[FH]$/i, '');
  if (/^\d*\.?\d+$/.test(s)) return parseFloat(s);
  const m = s.match(/^(\d*\.?\d+)([pnumkKMGRr])(\d*)$/);
  if (!m || (m[3] && m[1].includes('.'))) return null;
  return parseFloat(m[1] + (m[3] ? '.' + m[3] : '')) * MULT[m[2]];
}
function fmtVal(n, kind) {
  if (n == null || isNaN(n)) return '';
  const u = { R: 'Ω', C: 'F', L: 'H' }[kind] || '';
  if (n === 0) return '0 ' + u;
  const pre = [[1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p']];
  const [f, p] = pre.find(([f]) => Math.abs(n) >= f * 0.9999) || pre[pre.length - 1];
  return `${+(n / f).toPrecision(4)} ${p}${u}`;
}
const near = (a, b) => (a === 0 || b === 0 ? a === b : Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b)));

/** R, C, L from the designators (or the footprint), otherwise null */
function lineKind(l) {
  const ref = ((l.fit && l.fit[0]) || (l.dnpParts && l.dnpParts[0]) || {}).refdes || '';
  if (/^R\d/i.test(ref) || /^RES/i.test(l.footprint)) return 'R';
  if (/^C\d/i.test(ref) || /^CAP/i.test(l.footprint)) return 'C';
  if (/^(L|FB)\d/i.test(ref) || /^IND/i.test(l.footprint)) return 'L';
  return null;
}
/** what the BOM row is, read the same way as the library: kind, value, size */
function lineSpec(l) {
  const kind = lineKind(l);
  return { kind, value: kind ? parseValue(l.value) ?? parseValue(l.description) : null, size: fpSize(l.footprint) || fpSize(l.description) };
}
/** the library entry this BOM row matches, or null */
function pnpMatch(l) {
  const lib = S.pnpLib || [];
  const mpn = (l.part_number || '').trim().toLowerCase();
  if (mpn) { const x = lib.find(x => x.mpn && x.mpn.trim().toLowerCase() === mpn); if (x) return x; }
  const sp = lineSpec(l);
  if (!sp.kind || sp.value == null || !sp.size) return null;
  return lib.find(x => x.kind === sp.kind && x.size_met === sp.size.met && x.value_num != null && near(x.value_num, sp.value)) || null;
}
async function loadPnpLib() { S.pnpLib = await call('pnp_list'); return S.pnpLib; }
/** mark the rows that go on the machine (only when the board is assembled with PnP, or when asked for a preview) */
function applyPnp(P, force) {
  const on = force || P.project.mode === 'pnp';
  for (const l of P.lines) l.pnp = on ? pnpMatch(l) : null;
  P.pnpLines = P.fitLines.filter(l => l.pnp);
  return P;
}
const isPnpMode = () => S.P && S.P.project.mode === 'pnp';
const pnpSideParts = side => (S.P.pnpLines || []).flatMap(l => l.sides[side]);

// ------------------------------------------------------------------ library page
function showPnp() {
  if (S.drop && S.drop.page) S.drop = null;
  if (S.view !== 'pnp') S.back = S.view === 'project' && S.P ? { project: S.P.project.id } : S.view === 'settings' ? 'folders' : S.view;
  S.view = 'pnp';
  S.pnpEdit = null;
  renderPnp();
}

async function renderPnp() {
  const lib = await loadPnpLib();
  if (S.view !== 'pnp') return;
  if (!S.projects.length) S.projects = await call('projects');
  const f = S.pnpFilter || '';
  const q = (S.pnpQ || '').toLowerCase();
  const shown = lib.filter(x => (!f || x.kind === f) && (!q || `${x.value} ${x.size_imp} ${x.size_met} ${x.mpn} ${x.feeder} ${x.notes}`.toLowerCase().includes(q)));
  const E = S.pnpEdit || { kind: 'R', value: '', size_imp: '', size_met: '', mpn: '', feeder: '', notes: '', unit: 'imp' };
  setCrumbs([{ name: 'Projects', go: () => showFolders() }, { name: 'PnP library' }]);
  main.innerHTML = `<div class="settings"><div class="settings-inner pnp-page">
    <div class="home-bar"><button class="ghost" id="nBack" title="Back">←</button><h1>🤖 PnP library</h1>
      <span class="dim">What the pick-and-place machine can place · ${lib.length} part${lib.length === 1 ? '' : 's'}</span></div>

    <section class="box pnp-form" id="pnpForm">
      <h3>${E.id ? 'Edit part' : 'Add a part'}</h3>
      <div class="pf-grid">
        <div class="field"><label>Type</label><div class="seg" id="nKind">${KINDS.map(([k, n]) => `<button data-k="${k}" class="${E.kind === k ? 'on' : ''}">${n}</button>`).join('')}</div></div>
        <div class="field nv"><label>Value</label><input id="nVal" value="${esc(E.value)}" placeholder="e.g. 10k, 4k7, 100n, 4.7u"><div class="faint nhint" id="nValHint"></div></div>
        <div class="field ns"><label>Size</label><div class="size-in"><input id="nSize" value="${esc(E.unit === 'met' ? E.size_met : E.size_imp)}" placeholder="e.g. 0402">
          <div class="seg" id="nUnit"><button data-u="imp" class="${E.unit !== 'met' ? 'on' : ''}">Imperial</button><button data-u="met" class="${E.unit === 'met' ? 'on' : ''}">Metric</button></div></div>
          <div class="faint nhint" id="nSizeHint"></div></div>
        <div class="field"><label>Part number <span class="faint">· optional; for “Other” it is the match</span></label><input id="nMpn" value="${esc(E.mpn)}" placeholder="e.g. GCM155R71C104KA55D"></div>
        <div class="field"><label>Feeder / slot <span class="faint">· optional</span></label><input id="nFeeder" value="${esc(E.feeder)}" placeholder="e.g. F12"></div>
        <div class="field"><label>Notes <span class="faint">· optional</span></label><input id="nNotes" value="${esc(E.notes)}"></div>
      </div>
      <div style="display:flex;gap:8px">${E.id ? '<button id="nCancel">Cancel</button>' : ''}<div class="spacer"></div><button class="primary" id="nSave">${E.id ? 'Save' : '＋ Add to library'}</button></div>
    </section>

    <section class="box">
      <div class="pnp-tools"><div class="seg" id="nFilter"><button data-f="" class="${!f ? 'on' : ''}">All</button>${KINDS.map(([k, n]) => `<button data-f="${k}" class="${f === k ? 'on' : ''}">${n}s <small>${lib.filter(x => x.kind === k).length}</small></button>`).join('')}</div>
        <div class="spacer"></div><input type="search" id="nQ" placeholder="Search value, size, part number…" value="${esc(S.pnpQ || '')}"></div>
      ${shown.length ? `<div class="table-wrap"><table class="pnp-table"><thead><tr><th>Type</th><th>Value</th><th>Imperial</th><th>Metric</th><th>Part number</th><th>Feeder</th><th>Notes</th><th></th></tr></thead><tbody>
        ${shown.map(x => `<tr data-id="${x.id}" class="${S.pnpEdit && S.pnpEdit.id === x.id ? 'editing' : ''}"><td><span class="kind k-${x.kind}">${esc(KIND_NAME[x.kind] || x.kind)}</span></td>
          <td><b>${esc(x.value)}</b>${x.value_num != null ? ` <span class="faint">${esc(fmtVal(x.value_num, x.kind))}</span>` : ''}</td>
          <td class="mono">${esc(x.size_imp)}</td><td class="mono">${esc(x.size_met)}</td><td class="mono dim">${esc(x.mpn)}</td><td>${esc(x.feeder)}</td><td class="dim">${esc(x.notes)}</td>
          <td class="acts"><button class="ghost" data-edit title="Edit">✎</button><button class="ghost danger" data-del title="Remove from the library">🗑</button></td></tr>`).join('')}</tbody></table></div>`
        : `<div class="empty">${lib.length ? 'Nothing matches.' : 'The library is empty. Add the parts your machine has on its feeders, above or from a board below.'}</div>`}
    </section>

    <section class="box">
      <h3>From a board <span class="faint">· resistors, caps and inductors of a board that are not in the library yet</span></h3>
      <div class="field-row" style="max-width:520px"><select id="nBoard"><option value="">Choose a board…</option>${S.projects.map(p => `<option value="${p.id}" ${S.pnpBoard === p.id ? 'selected' : ''}>${esc(folderName(p))} · ${esc(pTitle(p))}${p.revision ? ' ' + esc(p.revision) : ''}</option>`).join('')}</select></div>
      <div id="nMissing"></div>
    </section>
  </div></div>`;

  $('#nBack').onclick = () => (S.back && S.back.project ? openProject(S.back.project) : S.back === 'home' ? showHome() : showFolders());
  // form
  let kind = E.kind, unit = E.unit || 'imp';
  const paintHints = () => {
    const v = parseValue($('#nVal').value);
    $('#nValHint').textContent = kind === 'X' ? '' : $('#nVal').value.trim() ? (v == null ? 'not a value' : '= ' + fmtVal(v, kind)) : '';
    const sz = $('#nSize').value.trim(), other = unit === 'imp' ? IMP2MET[sz] : MET2IMP[sz];
    $('#nSizeHint').innerHTML = !sz ? '' : other ? `= <b>${esc(other)}</b> ${unit === 'imp' ? 'metric' : 'imperial'}` : '<span class="bad">unknown size</span>';
  };
  $$('#nKind [data-k]').forEach(b => (b.onclick = () => { kind = b.dataset.k; $$('#nKind [data-k]').forEach(x => x.classList.toggle('on', x === b)); paintHints(); }));
  $$('#nUnit [data-u]').forEach(b => (b.onclick = () => { unit = b.dataset.u; $$('#nUnit [data-u]').forEach(x => x.classList.toggle('on', x === b)); paintHints(); }));
  $('#nVal').oninput = paintHints; $('#nSize').oninput = paintHints;
  paintHints();
  const save = async () => {
    const sz = $('#nSize').value.trim();
    const imp = unit === 'imp' ? sz : MET2IMP[sz] || '', met = unit === 'met' ? sz : IMP2MET[sz] || '';
    const value = $('#nVal').value.trim(), num = parseValue(value);
    if (kind !== 'X') {
      if (num == null) { toast('Enter a value like 10k, 4k7 or 100n', 'err'); $('#nVal').focus(); return; }
      if (!imp || !met) { toast('Unknown size: use e.g. 0402 (imperial) or 1005 (metric)', 'err'); $('#nSize').focus(); return; }
      const dup = lib.find(x => x.id !== E.id && x.kind === kind && x.size_met === met && x.value_num != null && near(x.value_num, num));
      if (dup && !(await confirmBox('Already in the library', `${esc(KIND_NAME[kind])} ${esc(dup.value)} ${esc(dup.size_imp)} / ${esc(dup.size_met)} is there already${dup.feeder ? ' (feeder ' + esc(dup.feeder) + ')' : ''}. Add it again?`, 'Add again'))) return;
    }
    await call('pnp_save', { id: E.id, kind, value, value_num: kind === 'X' ? null : num, size_imp: imp, size_met: met, mpn: $('#nMpn').value.trim(), feeder: $('#nFeeder').value.trim(), notes: $('#nNotes').value.trim() });
    toast(E.id ? 'Saved' : 'Added to the library', 'ok');
    S.pnpEdit = null; renderPnp();
  };
  $('#nSave').onclick = save;
  $$('#pnpForm input').forEach(i => (i.onkeydown = ev => { if (ev.key === 'Enter') save(); }));
  if ($('#nCancel')) $('#nCancel').onclick = () => { S.pnpEdit = null; renderPnp(); };
  // list
  $$('#nFilter [data-f]').forEach(b => (b.onclick = () => { S.pnpFilter = b.dataset.f; renderPnp(); }));
  $('#nQ').oninput = ev => { S.pnpQ = ev.target.value; clearTimeout(S.pnpQt); S.pnpQt = setTimeout(() => renderPnp().then(() => { const n = $('#nQ'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }), 250); };
  $$('.pnp-table tr[data-id]').forEach(tr => {
    const x = lib.find(y => y.id === +tr.dataset.id);
    const edit = () => { S.pnpEdit = { ...x, unit: 'imp' }; renderPnp().then(() => $('#pnpForm').scrollIntoView({ behavior: 'smooth' })); };
    const del = async () => { if (await confirmBox('Remove from the library?', `${esc(KIND_NAME[x.kind])} ${esc(x.value || x.mpn)} ${esc(x.size_imp)}`, 'Remove', true)) { await call('pnp_delete', { id: x.id }); renderPnp(); } };
    $('[data-edit]', tr).onclick = edit; $('[data-del]', tr).onclick = del;
    tr.ondblclick = edit;
    tr.oncontextmenu = ev => ctxMenu(ev, [{ label: '✎ Edit', run: edit }, '-', { label: '🗑 Remove from the library', danger: true, run: del }]);
  });
  // missing parts of a board
  const sel = $('#nBoard');
  const fill = async () => {
    const box = $('#nMissing'); S.pnpBoard = +sel.value || null;
    if (!S.pnpBoard) { box.innerHTML = ''; return; }
    const P = indexProject(await call('project', { id: S.pnpBoard }));
    const rows = P.fitLines.filter(l => lineKind(l) && !pnpMatch(l));
    box.innerHTML = rows.length ? `<div class="table-wrap"><table class="pnp-table"><thead><tr><th>Row</th><th>Type</th><th>Value</th><th>Imperial</th><th>Metric</th><th>Footprint</th><th>Parts</th><th></th></tr></thead><tbody>
      ${rows.map(l => { const sp = lineSpec(l); return `<tr data-l="${l.id}"><td class="dim">${l.row}</td><td><span class="kind k-${sp.kind}">${KIND_NAME[sp.kind]}</span></td>
        <td><b>${esc(l.value)}</b>${sp.value != null ? ` <span class="faint">${esc(fmtVal(sp.value, sp.kind))}</span>` : ' <span class="bad">?</span>'}</td>
        <td class="mono">${sp.size ? esc(sp.size.imp) : '<span class="bad">?</span>'}</td><td class="mono">${sp.size ? esc(sp.size.met) : '<span class="bad">?</span>'}</td>
        <td class="dim">${esc(cleanFp(l.footprint))}</td><td>${l.fit.length}</td>
        <td><button data-add>${sp.size && sp.value != null ? '＋ Add' : 'Add…'}</button></td></tr>`; }).join('')}</tbody></table></div>`
      : `<div class="faint" style="padding:8px 0">✓ Every resistor, capacitor and inductor of this board is in the library.</div>`;
    $$('#nMissing tr[data-l]').forEach(tr => {
      const l = P.lineById.get(+tr.dataset.l), sp = lineSpec(l);
      $('[data-add]', tr).onclick = async () => {
        if (sp.size && sp.value != null) {
          await call('pnp_save', { kind: sp.kind, value: l.value, value_num: sp.value, size_imp: sp.size.imp, size_met: sp.size.met, mpn: '', feeder: '', notes: '' });
          toast(`Added ${KIND_NAME[sp.kind]} ${l.value} ${sp.size.imp}`, 'ok'); renderPnp();
        } else {
          S.pnpEdit = { kind: sp.kind, value: l.value || '', size_imp: sp.size ? sp.size.imp : '', size_met: sp.size ? sp.size.met : '', mpn: l.part_number || '', feeder: '', notes: '', unit: 'imp' };
          renderPnp().then(() => window.scrollTo(0, 0));
        }
      };
    });
  };
  sel.onchange = fill;
  if (S.pnpBoard) fill();
}
const folderName = p => { const f = folderOf(p.folder_id); return f ? f.name : 'No project'; };

// ------------------------------------------------------------------ manual or manual + PnP
const SK_HAND = `<svg viewBox="0 0 160 110" class="sk"><rect x="18" y="62" width="124" height="34" rx="4" class="sk-pcb"/>
  <g class="sk-pad"><rect x="34" y="72" width="10" height="6"/><rect x="54" y="72" width="10" height="6"/><rect x="88" y="70" width="22" height="16" rx="2"/><rect x="120" y="76" width="8" height="6"/></g>
  <path d="M96 14 L80 58 M104 16 L84 60" class="sk-tool"/><rect x="77" y="58" width="9" height="5" rx="1" class="sk-part"/>
  <path d="M100 8 q18 -2 24 12 q4 10 -6 16 l-14 -4" class="sk-line"/></svg>`;
const SK_MACHINE = `<svg viewBox="0 0 160 110" class="sk"><rect x="18" y="62" width="124" height="34" rx="4" class="sk-pcb"/>
  <g class="sk-pad"><rect x="34" y="72" width="10" height="6"/><rect x="54" y="72" width="10" height="6"/><rect x="88" y="70" width="22" height="16" rx="2"/><rect x="120" y="76" width="8" height="6"/></g>
  <rect x="8" y="8" width="144" height="8" rx="3" class="sk-line"/><rect x="40" y="16" width="26" height="14" rx="2" class="sk-head"/>
  <path d="M53 30 V52" class="sk-tool"/><rect x="48" y="52" width="10" height="5" rx="1" class="sk-part pnp"/>
  <rect x="30" y="72" width="10" height="6" class="sk-part pnp"/><rect x="118" y="76" width="8" height="6" class="sk-part pnp"/>
  <rect x="84" y="20" width="9" height="5" rx="1" class="sk-part"/><path d="M96 14 L88 24" class="sk-tool thin"/></svg>`;

/** at Start assembly: full manual, or manual + PnP. Resolves to 'manual' | 'pnp', or null when cancelled */
async function chooseMode(pid, fresh) {
  await loadPnpLib();
  const P = applyPnp(indexProject(await call('project', { id: pid })), true);
  const n = P.pnpLines.length, parts = P.pnpLines.reduce((t, l) => t + l.fit.length, 0);
  const side = s => P.pnpLines.reduce((t, l) => t + l.sides[s].length, 0);
  const cur = P.project.mode || '';
  return new Promise(resolve => {
    let done = false; const finish = v => { if (!done) { done = true; resolve(v); } };
    modal(`<h2>How is this board assembled?</h2>
      <div class="dim">${esc(pTitle(P.project))}${P.project.revision ? ' ' + esc(P.project.revision) : ''} · ${P.fitLines.length} BOM rows, ${P.fitLines.reduce((t, l) => t + l.fit.length, 0)} parts. With PnP, the machine's rows go to the machine, not to a person, when you plan. You can change it later on the board's page.</div>
      <div class="mode-cards">
        <button class="mode-card ${cur === 'manual' ? 'on' : ''}" data-mode="manual">${SK_HAND}
          <b>Full manual</b><span>Every part placed by hand, row by row from the BOM.</span></button>
        <button class="mode-card pnp ${cur === 'pnp' ? 'on' : ''}" data-mode="pnp" ${n ? '' : 'disabled'}>${SK_MACHINE}
          <b>Manual + PnP</b><span>${n ? `<b class="pnpc">${n} row${n > 1 ? 's' : ''} · ${parts} parts</b> go on the machine (top ${side(0)}, bottom ${side(1)}); the rest by hand.`
            : 'No BOM row of this board is in the PnP library yet.'}</span>
          ${n ? '' : '<a href="#" id="mLib">Open the PnP library</a>'}</button>
      </div>
      <div class="modal-actions"><button data-close>${fresh ? 'Decide later' : 'Cancel'}</button></div>`,
    (box, close) => {
      $$('[data-mode]', box).forEach(b => (b.onclick = async ev => {
        if (ev.target.id === 'mLib') return;
        await call('project_mode', { id: pid, mode: b.dataset.mode });
        close(); finish(b.dataset.mode);
      }));
      const lk = $('#mLib', box); if (lk) lk.onclick = ev => { ev.preventDefault(); ev.stopPropagation(); close(); finish(null); showPnp(); };
      $$('[data-close]', box).forEach(b => (b.onclick = () => { close(); finish(null); }));
      $('#modal').onmousedown = ev => { if (ev.target === $('#modal')) { close(); finish(null); } };
      $('#modal').onEsc = () => { close(); finish(null); };
    }, true);
  });
}

// ------------------------------------------------------------------ in Assemble: the machine's parts
/** button over the BOM list: mark every PnP part of this side placed once the machine has run */
function pnpBar() {
  if (!isPnpMode()) return '';
  const ps = pnpSideParts(S.side), open = ps.filter(p => (S.pl.get(p.id) || {}).status !== 'placed');
  if (!ps.length) return `<div class="pnp-bar faint">🤖 No machine parts on the ${SIDE[S.side].toLowerCase()}</div>`;
  return open.length
    ? `<div class="pnp-bar"><button class="pnp-go" id="pnpDone" title="After the machine run: all parts the machine placed on this side">🤖 Machine done · mark ${open.length} PnP part${open.length > 1 ? 's' : ''} on ${SIDE[S.side]} placed</button></div>`
    : `<div class="pnp-bar ok">🤖 Machine parts on ${SIDE[S.side]} placed (${ps.length})</div>`;
}
async function pnpDone() {
  const side = S.side;
  const ids = pnpSideParts(side).filter(p => (S.pl.get(p.id) || {}).status !== 'placed').map(p => p.id);
  if (!ids.length) return;
  if (!(await confirmBox('Machine done?', `Mark the <b>${ids.length}</b> parts the machine placed on the ${SIDE[side].toLowerCase()} side as placed?`, 'Mark placed'))) return;
  if (await setStatus(ids, 'placed', 'pnp')) { // note 'pnp': placed by the machine, run by this person
    toast(`${ids.length} machine parts placed`, 'ok');
    await kipPnpCheck(side);
  }
}

// ------------------------------------------------------------------ on the board page: manual or PnP, and what the library is missing
function pnpPanelHtml(P) {
  const p = P.project, ro = p.state === 'done';
  const all = P.fitLines.map(l => ({ l, m: pnpMatch(l) }));
  const mach = all.filter(x => x.m), miss = all.filter(x => !x.m && lineKind(x.l));
  const parts = mach.reduce((t, x) => t + x.l.fit.length, 0);
  const side = s => mach.reduce((t, x) => t + x.l.sides[s].length, 0);
  return `<div class="box pnp-panel" id="pnpPanel">
    <div class="pp-head"><h3>🤖 Pick and place</h3>
      <div class="seg" id="dMode"><button data-mode="manual" class="${p.mode !== 'pnp' ? 'on' : ''}" ${ro ? 'disabled' : ''}>✋ Full manual</button><button data-mode="pnp" class="${p.mode === 'pnp' ? 'on' : ''}" ${ro || !mach.length ? 'disabled' : ''}>🤖 Manual + PnP</button></div>
      <span class="dim">${mach.length ? `<b class="pnpc">${mach.length} row${mach.length > 1 ? 's' : ''} · ${parts} parts</b> in the library (top ${side(0)}, bottom ${side(1)})` : 'No row of this board is in the library yet'}</span>
      <div class="spacer"></div><button class="ghost" id="dLib">Open the PnP library</button></div>
    ${mach.length ? `<div class="pp-chips">${mach.map(({ l, m }) => `<span class="pp-chip" title="Row ${l.row}: ${esc(l.fit.map(x => x.refdes).join(', '))}"><b>${esc(l.value || m.mpn)}</b> ${esc(m.size_imp || '')}${m.size_met ? '<i>/' + esc(m.size_met) + '</i>' : ''} <span>×${l.fit.length}</span>${m.feeder ? ` <em>${esc(m.feeder)}</em>` : ''}</span>`).join('')}</div>` : ''}
    ${miss.length ? `<details class="pp-miss" ${mach.length ? '' : 'open'}><summary>${miss.length} resistor / capacitor / inductor row${miss.length > 1 ? 's' : ''} not in the library</summary>
      <div class="pp-chips">${miss.map(({ l }) => { const sp = lineSpec(l); const ok = sp.size && sp.value != null; return `<span class="pp-chip miss" data-l="${l.id}" title="Row ${l.row} · ${esc(cleanFp(l.footprint))}"><b>${esc(l.value)}</b> ${sp.size ? esc(sp.size.imp) + '<i>/' + esc(sp.size.met) + '</i>' : '<span class="bad">size?</span>'} <span>×${l.fit.length}</span>
        ${ok ? '<button class="ghost" data-add title="Add to the PnP library">＋</button>' : ''}</span>`; }).join('')}</div></details>` : ''}
  </div>`;
}
function wirePnpPanel(el, P, again) {
  const pid = P.project.id;
  $$('#dMode [data-mode]', el).forEach(b => (b.onclick = async () => {
    if (b.classList.contains('on')) return;
    await call('project_mode', { id: pid, mode: b.dataset.mode });
    toast(b.dataset.mode === 'pnp' ? 'Manual + PnP' : 'Full manual', 'ok'); again();
  }));
  const lib = $('#dLib', el); if (lib) lib.onclick = () => showPnp();
  $$('.pp-chip.miss [data-add]', el).forEach(b => (b.onclick = async () => {
    const l = P.lineById.get(+b.closest('[data-l]').dataset.l), sp = lineSpec(l);
    await call('pnp_save', { kind: sp.kind, value: l.value, value_num: sp.value, size_imp: sp.size.imp, size_met: sp.size.met, mpn: '', feeder: '', notes: '' });
    await loadPnpLib();
    toast(`Added ${KIND_NAME[sp.kind]} ${l.value} ${sp.size.imp} to the library`, 'ok'); again();
  }));
}
