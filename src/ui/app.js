'use strict';
// PlaceTrack interface. All data comes from the Rust side through api(name, args).
// Assembly follows the order BOM row by row, one side (TOP or BOTTOM) at a time.

const api = (name, args = {}) => window.__TAURI_INTERNALS__.invoke('api', { name, args });
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const main = $('#main');

const COLORS = ['#4f9cf9', '#f97362', '#2ecc71', '#f5c542', '#b07cf6', '#34d1c4', '#ff8fd0', '#ff9f1c', '#9ad04f', '#8fa8ff'];
const STATE_NAME = { planned: 'Planned', assembly: 'In assembly', done: 'Assembled' };
const SIDE = ['TOP', 'BOTTOM'];
/** what the board is built for; sets the reflow class of the KIP-2 form */
const MODELS = [['BB', 'BB / Prototype'], ['EM', 'EM'], ['FM', 'FM']];
const MODEL_CLASS = { BB: '2', EM: '3', FM: '4' };
const modelSeg = (id, cur, dis = '') => `<div class="seg model-seg" id="${id}">${MODELS.map(([k, l]) => `<button type="button" data-m="${k}" class="${cur === k ? 'on' : ''}" ${dis}>${l}</button>`).join('')}</div>`;
/** "1" · "2-3" · "1, 4, 7" · "A12" → ['S/N 1', …] */
function parseSerials(txt) {
  const out = [];
  for (const t of String(txt).split(/[,;\s]+/).map(x => x.trim().replace(/^S\/?N:?/i, '')).filter(Boolean)) {
    const m = t.match(/^(\d+)-(\d+)$/);
    if (m) { const a = +m[1], b = +m[2]; if (b < a || b - a > 499) return []; for (let k = a; k <= b; k++) out.push('S/N ' + k); }
    else out.push('S/N ' + t);
  }
  return [...new Set(out)].slice(0, 500);
}
/** two-pin parts where the direction matters: diodes, LEDs, tantalum / electrolytic caps */
function isPolar(ref) {
  if (/^(D|LED|ZD|CR|VD|TVS)\d/i.test(ref)) return true;
  const part = S.P && S.P.partByRef.get(ref); const l = part && S.P.lineById.get(part.line_id);
  if (!l) return false;
  return /\b(tant|tantal|polym|polar|elko|electrolytic|alu(minium)?[- ]?el|led|diode|schottky|zener|tvs|sod-?\d|do-?2\d\d|sm[abc]\b|powerdi|esd)/i
    .test(`${l.footprint} ${l.description} ${l.value} ${l.part_number}`);
}
/** the purposes of a board's S/N, e.g. EM ×1 · FM ×2 (falls back to the board's model) */
function modelChip(p) {
  const ms = (p.models != null ? String(p.models).split('|') : []).map(m => m || p.model || '').filter(Boolean);
  if (!ms.length) return p.model ? `<span class="model m-${p.model}">${esc(p.model)}</span>` : '';
  const n = new Map(); ms.forEach(m => n.set(m, (n.get(m) || 0) + 1));
  return [...n.entries()].map(([m, k]) => `<span class="model m-${m}" title="${k} S/N for ${m}">${esc(m)}${n.size > 1 || k > 1 ? ' ×' + k : ''}</span>`).join('');
}
const snModel = (b, p) => (b && b.model) || (p && p.model) || '';
const fileName = p => (p || '').split(/[\\/]/).pop();

const S = {
  settings: null, users: [], me: null, config: {},
  view: 'home', back: 'home', projects: [], homeQ: '', showArchive: false,
  P: null, boardId: null, pl: new Map(), kipSeen: new Set(),
  line: null, ref: null, tab: 'assemble', side: 0,
  q: '', mine: false, hideDone: false,
  bv: null, bvProject: null, undo: [], dataVersion: null, picked: new Set(), lastPick: null, askedRows: new Set(),
};

// per-PC preferences (Settings → This PC) and shared rules (Settings → Rules for everyone)
const PREF_DEFAULTS = { startSide: 'top', autoNext: true, zoomToRow: true, labels: true, labelSize: 'm', sideBySide: false, showFab: true, pin1: 'all' };
const pref = k => (S.settings && S.settings.prefs && k in S.settings.prefs ? S.settings.prefs[k] : PREF_DEFAULTS[k]);
async function setPref(k, v) { S.settings.prefs = await call('prefs_set', { prefs: { [k]: v } }); }
const CONFIG_DEFAULTS = { assignRule: 'ask', problemNote: 'optional' };
const conf = k => (k in S.config ? S.config[k] : CONFIG_DEFAULTS[k]);

function toast(msg, kind = '', action) {
  const t = document.createElement('div');
  t.className = 'toast ' + kind; t.textContent = msg;
  if (action) { const b = document.createElement('button'); b.textContent = action.label; b.onclick = () => { t.remove(); action.run(); }; t.appendChild(b); }
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), action ? 9000 : kind === 'err' ? 6000 : 3000);
}
async function call(name, args) {
  try { return await api(name, args); }
  catch (err) { toast(String(err), 'err'); throw err; }
}
const user = id => S.users.find(u => u.id === id);
const initials = n => (n || '?').split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
const fmtDate = d => d ? new Date(d.replace(' ', 'T')).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
const fmtTime = d => d ? new Date(d.replace(' ', 'T')).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
const today = () => new Date().toISOString().slice(0, 10);
const cleanFp = f => (f || '').replace(/-Footprint(-\d+)?$/i, '');

/** [1,2,3,5] -> "1–3, 5" */
function ranges(nums) {
  const v = [...nums].sort((a, b) => a - b), out = [];
  for (let i = 0; i < v.length; i++) {
    const s = v[i]; while (i + 1 < v.length && v[i + 1] === v[i] + 1) i++;
    out.push(s === v[i] ? `${s}` : `${s}–${v[i]}`);
  }
  return out.join(', ');
}

// ------------------------------------------------------------------ modal
/** the LICENSE file, as built into the exe */
async function showLicense() {
  const text = await call('license');
  modal(`<h2>📄 PlaceTrack license</h2><pre class="license">${esc(text || '')}</pre>
    <div class="modal-actions"><button data-close>Close</button></div>`, null, true);
}
function modal(html, onMount, wide) {
  const m = $('#modal'), box = $('#modalBox');
  box.innerHTML = html; box.classList.toggle('wide', !!wide); m.classList.remove('hidden'); m.onEsc = null;
  const close = () => m.classList.add('hidden');
  m.onmousedown = ev => { if (ev.target === m) close(); };
  $$('[data-close]', box).forEach(b => (b.onclick = close));
  onMount && onMount(box, close);
  const f = $('input:not([readonly]), select, textarea', box); f && f.focus();
  return close;
}
/** right-click menu: items = [{ label, run, danger }] or '-' for a line */
function ctxMenu(ev, items) {
  ev.preventDefault(); ev.stopPropagation();
  closeCtx();
  const m = document.createElement('div'); m.className = 'ctxmenu'; m.id = 'ctxmenu';
  m.innerHTML = items.filter(Boolean).map((it, k) => it === '-' ? '<hr>' : `<button data-k="${k}" class="${it.danger ? 'danger' : ''}">${it.label}</button>`).join('');
  document.body.appendChild(m);
  const list = items.filter(Boolean);
  $$('[data-k]', m).forEach(b => (b.onclick = () => { closeCtx(); list[+b.dataset.k].run(); }));
  m.style.left = Math.min(ev.clientX, window.innerWidth - m.offsetWidth - 6) + 'px';
  m.style.top = Math.min(ev.clientY, window.innerHeight - m.offsetHeight - 6) + 'px';
  setTimeout(() => {
    document.addEventListener('mousedown', ctxOutside, true);
    document.addEventListener('keydown', ctxKey, true);
    window.addEventListener('blur', closeCtx);
  });
}
function ctxOutside(ev) { if (!ev.target.closest('#ctxmenu')) closeCtx(); }
function ctxKey(ev) { if (ev.key === 'Escape') { ev.stopPropagation(); closeCtx(); } }
function closeCtx() {
  const m = $('#ctxmenu'); if (m) m.remove();
  document.removeEventListener('mousedown', ctxOutside, true);
  document.removeEventListener('keydown', ctxKey, true);
  window.removeEventListener('blur', closeCtx);
}
const projById = id => S.projects.find(p => p.id === id);
/** right-click on a board card */
function boardMenu(ev, id) {
  const p = projById(id); if (!p) return;
  ctxMenu(ev, [
    { label: '▶ Open', run: () => openProject(id) },
    p.state === 'planned' ? { label: 'Start assembly', run: () => cardAction(id, 'start') } : null,
    { label: '＋ Add assemblies (S/N)…', run: () => addAssemblies(id) },
    p.state === 'done' ? { label: '📄 Generate report', run: async () => { const P = await call('project', { id }); kipReport(id, P.boards[0].id); } } : null,
    '-',
    { label: '🗑 Delete board…', danger: true, run: () => deleteBoard(p) },
  ]);
}

function confirmBox(title, text, okLabel = 'OK', danger = false) {
  return new Promise(res => {
    modal(`<h2>${esc(title)}</h2><div class="dim">${text}</div>
      <div class="modal-actions"><button data-close>Cancel</button><button id="cOk" class="${danger ? 'danger' : 'primary'}">${esc(okLabel)}</button></div>`,
    (box, close) => {
      $('#cOk', box).onclick = () => { close(); res(true); };
      $$('[data-close]', box).forEach(b => (b.onclick = () => { close(); res(false); }));
    });
  });
}

// ------------------------------------------------------------------ boot / people
async function boot() {
  S.settings = await api('settings');
  $('#brand').onclick = () => showFolders();
  $('#settingsBtn').onclick = () => showSettings();
  $('#pnpBtn').onclick = () => showPnp();
  $('#meBtn').onclick = openWhoAmI;
  document.addEventListener('keydown', onKey);
  if (!S.settings.db_ok) {
    main.innerHTML = `<div class="pad"><h2>The database could not be opened</h2><div class="dim">${esc(S.settings.db_error || '')}</div>
      <div><button class="primary" id="fixDb">Open Settings</button></div></div>`;
    $('#fixDb').onclick = () => showSettings();
    return;
  }
  await Promise.all([loadUsers(), loadConfig(), loadPnpLib().catch(() => (S.pnpLib = []))]);
  S.me = user(S.settings.user) || null;
  renderMe();
  await showHome();
  if (!S.me) openWhoAmI();
  try { S.dataVersion = await api('poll'); } catch { }
  setInterval(poll, 3000);
}

async function loadUsers() { S.users = await call('users'); }
async function loadConfig() { S.config = await call('config'); }

function renderMe() {
  const b = $('#meBtn');
  b.innerHTML = S.me ? `<span class="dot" style="--c:${S.me.color}"></span>${esc(S.me.name)}` : `<span class="dot"></span>Who are you?`;
}

function openWhoAmI() {
  const active = S.users.filter(u => u.active);
  modal(`<h2>Who is working at this PC?</h2>
    <div class="dim">Everything you mark as placed is saved under this name.</div>
    <div class="pick-people">${active.map(u => `<button data-u="${u.id}" class="${S.me && S.me.id === u.id ? 'on' : ''}"><span class="dot" style="--c:${u.color}"></span>${esc(u.name)}</button>`).join('') || '<div class="faint">No people yet. Add yourself below.</div>'}</div>
    <div class="field-row"><input id="newName" placeholder="New person's name"><input type="color" id="newColor" value="${COLORS[S.users.length % COLORS.length]}" style="flex:none"><button id="addMe" style="flex:none">Add</button></div>
    <div class="modal-actions"><button data-close>Close</button></div>`,
  (box, close) => {
    $$('[data-u]', box).forEach(b => (b.onclick = async () => { await setMe(+b.dataset.u); close(); }));
    const add = async () => {
      const id = await call('user_add', { name: $('#newName', box).value, color: $('#newColor', box).value });
      await loadUsers(); await setMe(id); close();
    };
    $('#addMe', box).onclick = add;
    $('#newName', box).onkeydown = ev => { if (ev.key === 'Enter') add(); };
  });
}

async function setMe(id) {
  await call('me_set', { id });
  S.me = user(id); S.settings.user = id; renderMe();
  if (S.view === 'project') renderTab();
  if (S.view === 'settings') renderSettings();
}

// ------------------------------------------------------------------ live updates from other PCs
async function poll() {
  let v; try { v = await api('poll'); } catch { return; }
  if (S.dataVersion !== null && v !== S.dataVersion) {
    S.dataVersion = v;
    await Promise.all([loadUsers(), loadConfig()]);
    if (S.view === 'home') showHome(true);
    else if (S.view === 'folders') showFolders(true);
    else if (S.view === 'project' && S.P) reloadProject();
  }
  S.dataVersion = v;
}

// ------------------------------------------------------------------ first page: projects (ADA, HRT, DORT…), each holding boards
S.folders = []; S.folder = null; S.folderQ = '';
const pTitle = p => p.board_name || p.name;
const inFolder = (p, f) => (f ? p.folder_id === f : !p.folder_id);
const folderOf = id => S.folders.find(f => f.id === id);
const fInitials = n => (n.match(/[A-Za-z0-9]+/g) || ['?']).slice(0, 2).map(w => (w.length <= 4 && w === w.toUpperCase() ? w : w[0].toUpperCase())).join('').slice(0, 4);

function setCrumbs(items) {
  $('#crumbs').innerHTML = items.map((c, k) => `<span class="sep">›</span>${c.go ? `<a href="#" data-crumb="${k}">${esc(c.name)}</a>` : `<b>${esc(c.name)}</b>`}`).join('');
  $$('[data-crumb]').forEach(a => (a.onclick = ev => { ev.preventDefault(); items[+a.dataset.crumb].go(); }));
}

async function showFolders(quiet) {
  S.view = 'folders'; S.P = null; S.folder = null;
  [S.folders, S.projects] = await Promise.all([call('folders'), call('projects')]);
  setCrumbs([{ name: 'Projects' }]);
  const q = S.folderQ.toLowerCase();
  const match = f => !q || (f.name + ' ' + f.notes + ' ' + S.projects.filter(p => inFolder(p, f.id)).map(p => pTitle(p) + ' ' + p.name + ' ' + p.revision).join(' ')).toLowerCase().includes(q);
  const loose = S.projects.filter(p => !p.folder_id);
  const active = S.projects.filter(p => p.state === 'assembly').length;
  main.innerHTML = `<div class="folders">
    <div class="f-head">
      <div><h1>Projects</h1><div class="dim">${S.folders.length} project${S.folders.length === 1 ? '' : 's'} · ${S.projects.length} board${S.projects.length === 1 ? '' : 's'} · ${active} in assembly</div></div>
      <div class="spacer"></div>
      <input type="search" id="fSearch" placeholder="Search projects and boards…" value="${esc(S.folderQ)}">
      <button id="fNewBoard">＋ New board</button>
      <button class="primary" id="fNew">＋ New project</button>
    </div>
    <div class="fgrid" id="fgrid">
      ${S.folders.filter(match).map(fcard).join('')}
      ${q ? '' : `<div class="fcard add" id="fAdd"><div class="f-plus">＋</div><b>New project</b><span class="faint">Group the boards of one product or customer</span></div>`}
    </div>
    ${loose.length ? `<div class="loose"><h3>Not in a project <span class="faint">· drag a board onto a project to file it</span></h3>
      <div class="loose-list">${loose.map(p => `<div class="lchip ${p.state}" data-pid="${p.id}"><canvas class="thumb" data-id="${p.id}"></canvas><div><b>${esc(pTitle(p))}</b>${p.revision ? `<span class="ver">${esc(p.revision)}</span>` : ''}<div class="faint">${STATE_NAME[p.state]} · ${p.nboards} assembl${p.nboards === 1 ? 'y' : 'ies'}</div></div></div>`).join('')}</div></div>` : ''}
    ${!S.folders.length && !loose.length ? `<div class="detail-empty f-empty"><div class="big-icon">${ICON_PCB}</div><h2>Welcome to PlaceTrack</h2>
      <div class="dim">Make a project (e.g. ADA), then add its boards: each from an order BOM and the IPC-2581 file from Altium.</div></div>` : ''}
  </div>`;
  const fs = $('#fSearch');
  fs.oninput = () => { S.folderQ = fs.value; showFolders(true).then(() => { const n = $('#fSearch'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }); };
  $('#fNew').onclick = () => editFolder();
  if ($('#fAdd')) $('#fAdd').onclick = () => editFolder();
  $('#fNewBoard').onclick = () => openImport();
  $$('.fcard[data-fid]').forEach(c => {
    const id = +c.dataset.fid;
    c.onclick = ev => { if (S.dragged || ev.target.closest('[data-add]')) return; if (ev.target.closest('[data-edit]')) return editFolder(folderOf(id)); showHome(false, id); };
    c.onpointerdown = ev => { if (!ev.target.closest('[data-edit], [data-add]')) sortDrag(ev, c, '#fgrid', '.fcard[data-fid]', 'fid', 'grid', ids => call('folder_order', { ids })); };
    c.oncontextmenu = ev => ctxMenu(ev, [
      { label: '▶ Open', run: () => showHome(false, id) },
      { label: '＋ Add a board', run: () => openImport(id) },
      { label: '✎ Rename, colour, notes…', run: () => editFolder(folderOf(id)) },
      '-',
      { label: '🗑 Delete project…', danger: true, run: () => deleteFolder(folderOf(id)) },
    ]);
  });
  $$('.lchip').forEach(c => {
    const pid = +c.dataset.pid;
    c.onclick = () => { if (!S.dragged) openProject(pid); };
    c.onpointerdown = ev => moveDrag(ev, c, pid, () => $$('.fcard[data-fid]').map(el => ({ el, folder: +el.dataset.fid })));
    c.oncontextmenu = ev => boardMenu(ev, pid);
  });
  $$('[data-add]').forEach(b => (b.onclick = ev => { ev.stopPropagation(); openImport(+b.dataset.add); }));
  $$('canvas.thumb').forEach(cv => drawThumb(cv, +cv.dataset.id));
  // files from Explorer: dropped on a project card, they become a new board of that project
  const cardsAt = (x, y) => $$('.fcard[data-fid]').find(c => hit(c, x, y));
  pageDrop({
    over: (x, y) => { const c = cardsAt(x, y); $$('.fcard[data-fid]').forEach(el => { el.classList.add('drop-ok'); el.classList.toggle('drop-over', el === c); }); },
    leave: () => $$('.fcard[data-fid]').forEach(el => el.classList.remove('drop-ok', 'drop-over')),
    drop: (paths, x, y) => { const c = cardsAt(x, y); openImport(c ? +c.dataset.fid : null, paths); },
    hint: 'Drop the BOM and IPC-2581 files on a project to add a new board to it',
  });
}

/** the page takes files from Explorer (the New board dialog takes over while it is open) */
function pageDrop(h) {
  const banner = () => { let b = $('#dropBanner'); if (!b) { b = document.createElement('div'); b.id = 'dropBanner'; document.body.appendChild(b); } return b; };
  const off = () => { const b = $('#dropBanner'); if (b) b.remove(); document.body.classList.remove('filedrag'); };
  S.drop = {
    page: true,
    over: (x, y) => { document.body.classList.add('filedrag'); banner().textContent = h.hint; h.over(x, y); },
    leave: () => { off(); h.leave(); },
    drop: (paths, x, y) => { off(); h.leave(); h.drop(paths, x, y); },
  };
}

function fcard(f) {
  const ps = S.projects.filter(p => inFolder(p, f.id));
  const n = st => ps.filter(p => p.state === st).length;
  const live = ps.filter(p => p.state !== 'done');
  const total = live.reduce((t, p) => t + p.nparts * p.nboards, 0), placed = live.reduce((t, p) => t + p.nplaced, 0);
  const pct = total ? Math.min(100, Math.round(100 * placed / total)) : 0;
  const probs = ps.reduce((t, p) => t + p.nproblem, 0);
  const next = live.map(p => p.target_date).filter(Boolean).sort()[0];
  const versions = new Set(ps.map(p => pTitle(p) + '|' + p.revision)).size;
  const show = [...ps].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state]).slice(0, 4);
  return `<div class="fcard" data-fid="${f.id}" style="--fc:${f.color}">
    <div class="f-top">
      <div class="f-badge ${fInitials(f.name).length > 3 ? 'long' : ''}">${esc(fInitials(f.name))}</div>
      <div class="f-name"><b>${esc(f.name)}</b><span class="dim">${esc(f.notes.split('\n')[0] || '')}</span></div>
      <button class="f-add" data-add="${f.id}" title="Add a board to ${esc(f.name)} (or drop its BOM and IPC-2581 files on this card)">＋ Board</button>
      <button class="ghost f-edit" data-edit title="Rename, colour, notes, delete">⋯</button>
    </div>
    <div class="f-thumbs">${show.map(p => `<div class="f-th ${p.state}" title="${esc(pTitle(p))} ${esc(p.revision)} · ${STATE_NAME[p.state]}"><canvas class="thumb" data-id="${p.id}"></canvas><span>${esc(p.revision || pTitle(p))}</span></div>`).join('')}
      ${ps.length > 4 ? `<div class="f-more">+${ps.length - 4}</div>` : ''}${ps.length ? '' : '<div class="faint f-none">No boards yet</div>'}</div>
    <div class="f-stats"><span><b>${ps.length}</b> board${ps.length === 1 ? '' : 's'}</span><span><b>${versions}</b> version${versions === 1 ? '' : 's'}</span><span><b>${ps.reduce((t, p) => t + p.nboards, 0)}</b> assemblies</span></div>
    <div class="f-states">${n('assembly') ? `<span class="chip assembly">${n('assembly')} in assembly</span>` : ''}${n('planned') ? `<span class="chip planned">${n('planned')} planned</span>` : ''}${n('done') ? `<span class="chip done">${n('done')} assembled</span>` : ''}
      ${probs ? `<span class="chip warn">⚠ ${probs}</span>` : ''}</div>
    <div class="f-foot"><div class="bar"><div style="width:${pct}%"></div></div><span>${live.length ? pct + '%' : ps.length ? 'all done' : ''}</span>${next ? `<span class="${next < today() ? 'late' : 'dim'}">📅 ${fmtDate(next)}</span>` : ''}</div>
  </div>`;
}

/** new project, or rename / colour / notes / delete one */
function editFolder(f) {
  const isNew = !f;
  f = f || { name: '', color: COLORS[S.folders.length % COLORS.length], notes: '' };
  let color = f.color;
  modal(`<h2>${isNew ? 'New project' : 'Edit project'}</h2>
    <div class="field"><label>Project name</label><input id="eName" value="${esc(f.name)}" placeholder="e.g. ADA, HRT, DORT"></div>
    <div class="field"><label>Colour</label><div class="swatches">${COLORS.map(c => `<button class="sw-c ${c === color ? 'on' : ''}" data-c="${c}" style="--c:${c}"></button>`).join('')}</div></div>
    <div class="field"><label>Notes <span class="faint">· first line shows on the card</span></label><textarea id="eNotes" rows="3" placeholder="Customer, product, contact…">${esc(f.notes)}</textarea></div>
    <div class="modal-actions">${isNew ? '' : `<button class="danger" id="eDel">Delete project</button>`}<div class="spacer"></div><button data-close>Cancel</button><button class="primary" id="eSave">${isNew ? 'Create project' : 'Save'}</button></div>`,
  (box, close) => {
    const nm = $('#eName', box); nm.focus(); nm.select();
    $$('[data-c]', box).forEach(b => (b.onclick = () => { color = b.dataset.c; $$('[data-c]', box).forEach(x => x.classList.toggle('on', x === b)); }));
    const save = async () => {
      const name = nm.value.trim(); if (!name) { nm.focus(); return; }
      if (isNew) { if (S.folders.some(x => x.name.toLowerCase() === name.toLowerCase())) { toast('A project with this name already exists', 'err'); return; } await call('folder_add', { name, color }); }
      else await call('folder_update', { id: f.id, name, color, notes: $('#eNotes', box).value });
      if (isNew && $('#eNotes', box).value.trim()) { const id = (await call('folders')).find(x => x.name.toLowerCase() === name.toLowerCase()).id; await call('folder_update', { id, name, color, notes: $('#eNotes', box).value }); }
      close(); toast(isNew ? 'Project created' : 'Saved', 'ok');
      if (S.view === 'home') showHome(true, S.folder); else showFolders();
    };
    $('#eSave', box).onclick = save;
    nm.onkeydown = ev => { if (ev.key === 'Enter') save(); };
    if (!isNew) $('#eDel', box).onclick = () => { close(); deleteFolder(f); };
  });
}
async function deleteFolder(f) {
  const nBoards = S.projects.filter(p => inFolder(p, f.id)).length;
  if (!(await confirmBox('Delete this project?', `“${esc(f.name)}” is removed.${nBoards ? ` Its ${nBoards} board${nBoards > 1 ? 's are' : ' is'} kept and shown under “Not in a project”.` : ''}`, 'Delete', true))) return;
  await call('folder_delete', { id: f.id }); showFolders();
}

// ------------------------------------------------------------------ drag with the mouse (HTML drag and drop is taken by file drops in the app window)
/** start a drag after the mouse moved a few pixels; a click stays a click */
function startDrag(ev, el, h) {
  if (ev.button !== 0) return;
  const x0 = ev.clientX, y0 = ev.clientY;
  let ghost = null;
  const move = e => {
    if (!ghost) {
      if (Math.hypot(e.clientX - x0, e.clientY - y0) < 6) return;
      const r = el.getBoundingClientRect();
      ghost = el.cloneNode(true); ghost.classList.add('drag-ghost');
      ghost.style.width = r.width + 'px'; ghost.style.height = r.height + 'px';
      ghost.dataset.dx = x0 - r.left; ghost.dataset.dy = y0 - r.top;
      $$('canvas', el).forEach((c, k) => { const g = $$('canvas', ghost)[k]; g.width = c.width; g.height = c.height; g.getContext('2d').drawImage(c, 0, 0); });
      document.body.appendChild(ghost); el.classList.add('drag-src'); document.body.classList.add('dragging-ui');
      S.dragged = true; h.start && h.start();
    }
    ghost.style.left = e.clientX - ghost.dataset.dx + 'px'; ghost.style.top = e.clientY - ghost.dataset.dy + 'px';
    h.move(e.clientX, e.clientY);
  };
  const up = e => {
    window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
    if (!ghost) return;
    ghost.remove(); el.classList.remove('drag-src'); document.body.classList.remove('dragging-ui');
    h.drop(e.clientX, e.clientY);
    setTimeout(() => (S.dragged = false), 0);
  };
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
}
const hit = (el, x, y) => { const r = el.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; };

/** reorder cards inside one container; save the new order */
function sortDrag(ev, el, box, sel, key, axis, save, extra) {
  const cont = $(box); if (!cont) return;
  const before = () => $$(sel, cont).map(c => +c.dataset[key]).join();
  const was = before();
  startDrag(ev, el, {
    start: () => extra && extra.start(),
    move: (x, y) => {
      if (extra && extra.move(x, y)) return;
      const peers = $$(sel, cont).filter(c => c !== el && (!el.dataset.group || c.dataset.group === el.dataset.group));
      const t = peers.find(c => hit(c, x, y)); if (!t) return;
      const r = t.getBoundingClientRect();
      const after = axis === 'grid' ? x > r.left + r.width / 2 : y > r.top + r.height / 2;
      t.parentNode.insertBefore(el, after ? t.nextSibling : t);
    },
    drop: (x, y) => {
      if (extra && extra.drop(x, y)) return;
      if (before() !== was) save($$(sel, cont).map(c => +c.dataset[key]));
    },
  });
}

/** drag a board onto a project to move it there */
function moveDrag(ev, el, pid, targets, extra) {
  let T = [];
  const over = (x, y) => T.find(t => hit(t.el, x, y));
  return startDrag(ev, el, {
    start: () => { T = targets(); T.forEach(t => t.el.classList.add('drop-ok')); },
    move: (x, y) => { const o = over(x, y); T.forEach(t => t.el.classList.toggle('drop-over', t === o)); },
    drop: async (x, y) => {
      const o = over(x, y); T.forEach(t => t.el.classList.remove('drop-ok', 'drop-over'));
      if (!o) return;
      await call('project_move', { id: pid, folder_id: o.folder || null });
      const f = folderOf(o.folder);
      toast(`Moved to ${f ? f.name : 'Not in a project'}`, 'ok');
      S.view === 'folders' ? showFolders(true) : showHome(true, S.folder);
    },
  });
}

// ------------------------------------------------------------------ home: project cards on the left, the chosen project on the right
const STATE_ORDER = { assembly: 0, planned: 1, done: 2 };
S.homeSel = null; S.homeFilter = 'all'; S.thumbs = new Map();

async function showHome(quiet, folder) {
  if (folder !== undefined && folder !== S.folder) { S.folder = folder; S.homeSel = null; S.homeQ = ''; S.homeFilter = 'all'; }
  if (S.folder === null) return showFolders(quiet);
  S.view = 'home'; S.P = null;
  [S.folders, S.projects] = await Promise.all([call('folders'), call('projects')]);
  const F = folderOf(S.folder);
  if (S.folder && !F) return showFolders(quiet);
  setCrumbs([{ name: 'Projects', go: () => showFolders() }, { name: F ? F.name : 'Not in a project' }]);
  const mine = S.projects.filter(p => inFolder(p, S.folder));
  const q = S.homeQ.toLowerCase();
  const list = mine
    .filter(p => !q || (p.name + ' ' + p.board_name + ' ' + p.revision + ' ' + p.notes).toLowerCase().includes(q))
    .filter(p => S.homeFilter === 'all' || p.state === S.homeFilter)
    .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || (a.state === 'done' ? (b.finished || '').localeCompare(a.finished || '') : 0));
  if (!list.some(p => p.id === S.homeSel)) S.homeSel = list.length ? list[0].id : null;
  const count = st => mine.filter(p => st === 'all' || p.state === st).length;
  let lastState = null;
  const cards = list.map(p => {
    const head = p.state !== lastState && S.homeFilter === 'all' ? `<div class="pc-group">${STATE_NAME[p.state]}</div>` : '';
    lastState = p.state;
    return head + pcard(p);
  }).join('');
  main.innerHTML = `<div class="dash">
    <aside class="dash-list">
      <div class="dash-head"><button class="ghost" id="upBtn" title="All projects">←</button>${F ? `<div class="f-badge sm" style="--fc:${F.color}">${esc(fInitials(F.name))}</div>` : ''}<h1>${esc(F ? F.name : 'Not in a project')}</h1>
        ${F ? `<button class="ghost f-edit" id="editF" title="Rename, colour, notes">⋯</button>` : ''}<div class="spacer"></div><button class="primary" id="importBtn">＋ New board</button></div>
      <input type="search" id="homeSearch" placeholder="Search boards, versions…" value="${esc(S.homeQ)}">
      <div class="seg filters">${[['all', 'All'], ['assembly', 'In assembly'], ['planned', 'Planned'], ['done', 'Assembled']].map(([k, n]) =>
        `<button data-f="${k}" class="${S.homeFilter === k ? 'on' : ''}">${n} <small>${count(k)}</small></button>`).join('')}</div>
      <div class="pcards" id="pcards">${cards || `<div class="empty">${mine.length ? 'No board matches.' : 'No boards in this project yet.<br>Add one from an order BOM and an IPC-2581 file.'}</div>`}</div>
      <div class="movedock" id="moveDock"><div class="faint">Drop on a project to move the board there</div>
        <div class="md-list">${S.folders.filter(f => f.id !== S.folder).map(f => `<div class="md-f" data-mf="${f.id}" style="--fc:${f.color}"><span class="f-badge xs">${esc(fInitials(f.name))}</span>${esc(f.name)}</div>`).join('')}
        ${S.folder ? `<div class="md-f" data-mf="0" style="--fc:#666">Not in a project</div>` : ''}</div></div>
    </aside>
    <section class="dash-detail" id="detail"></section>
  </div>`;
  const hs = $('#homeSearch');
  hs.oninput = () => { S.homeQ = hs.value; showHome(true).then(() => { const n = $('#homeSearch'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }); };
  $('#importBtn').onclick = () => openImport(S.folder);
  $('#upBtn').onclick = () => showFolders();
  if ($('#editF')) $('#editF').onclick = () => editFolder(F);
  $$('[data-f]').forEach(b => (b.onclick = () => { S.homeFilter = b.dataset.f; showHome(true); }));
  const dock = $('#moveDock');
  $$('.pcard').forEach(c => {
    const id = +c.dataset.id;
    c.onpointerdown = ev => {
      let T = [];
      const over = (x, y) => T.find(t => hit(t.el, x, y));
      sortDrag(ev, c, '#pcards', '.pcard', 'id', 'list', ids => call('project_order', { ids: [...ids, ...S.projects.filter(p => !ids.includes(p.id)).map(p => p.id)] }), {
        start: () => { dock.classList.add('show'); T = $$('[data-mf]', dock).map(el => ({ el, folder: +el.dataset.mf })); },
        move: (x, y) => { const o = over(x, y); T.forEach(t => t.el.classList.toggle('drop-over', t === o)); return !!o || hit(dock, x, y); },
        drop: (x, y) => {
          dock.classList.remove('show'); const o = over(x, y); if (!o) return false;
          call('project_move', { id, folder_id: o.folder || null }).then(() => { const f = folderOf(o.folder); toast(`Moved to ${f ? f.name : 'Not in a project'}`, 'ok'); showHome(true); });
          return true;
        },
      });
    };
    c.onclick = () => { if (S.dragged) return; if (S.homeSel !== id) { S.homeSel = id; $$('.pcard').forEach(x => x.classList.toggle('sel', +x.dataset.id === id)); renderDetail(); } };
    c.ondblclick = () => openProject(id);
    c.oncontextmenu = ev => boardMenu(ev, id);
  });
  $$('canvas.thumb').forEach(cv => drawThumb(cv, +cv.dataset.id));
  const aside = $('.dash-list');
  pageDrop({
    over: () => aside.classList.add('drop-over'), leave: () => aside.classList.remove('drop-over'),
    drop: paths => openImport(S.folder || null, paths),
    hint: `Drop the BOM and IPC-2581 files to add a new board to ${F ? F.name : 'this list'}`,
  });
  renderDetail(quiet);
}

function pcard(p) {
  const total = p.nparts * p.nboards, pct = total ? Math.min(100, Math.round(100 * p.nplaced / total)) : 0;
  const late = p.state !== 'done' && p.target_date && p.target_date < today();
  return `<div class="pcard ${p.state} ${p.id === S.homeSel ? 'sel' : ''}" data-id="${p.id}" data-group="${p.state}" title="Drag to reorder or to move to another project">
    <canvas class="thumb" data-id="${p.id}" width="96" height="72"></canvas>
    <div class="pc-body">
      <div class="pc-title"><b>${esc(pTitle(p))}</b>${p.revision ? `<span class="ver">${esc(p.revision)}</span>` : ''}${modelChip(p)}</div>
      <div class="pc-sub">${p.name && p.name !== pTitle(p) ? esc(p.name) + ' · ' : ''}${p.nparts} parts · ${p.nboards} assembl${p.nboards === 1 ? 'y' : 'ies'}</div>
      <div class="pc-prog"><div class="bar"><div style="width:${pct}%"></div></div><span>${p.state === 'planned' ? (p.target_date ? `<span class="${late ? 'late' : ''}">📅 ${fmtDate(p.target_date)}</span>` : '<span class="faint">not started</span>') : pct + '%'}</span></div>
    </div>
    ${p.nproblem ? `<span class="pc-warn" title="${p.nproblem} open problem${p.nproblem > 1 ? 's' : ''}">⚠ ${p.nproblem}</span>` : ''}
  </div>`;
}

/** a small picture of the board (top side) for the project cards */
async function drawThumb(cv, id) {
  let t = S.thumbs.get(id);
  if (!t) { try { t = await api('thumb', { id }); } catch { return; } S.thumbs.set(id, t); }
  if (!t || !t.bbox || !cv.isConnected) return;
  const ctx = cv.getContext('2d'), d = window.devicePixelRatio || 1;
  const W = cv.clientWidth || 96, H = cv.clientHeight || 72;
  cv.width = W * d; cv.height = H * d;
  const [x0, y0, x1, y1] = t.bbox, m = 6;
  const s = Math.min((W - 2 * m) / Math.max(x1 - x0, 1), (H - 2 * m) / Math.max(y1 - y0, 1));
  const ox = (W - (x1 - x0) * s) / 2, oy = (H - (y1 - y0) * s) / 2;
  ctx.setTransform(d * s, 0, 0, -d * s, d * (ox - x0 * s), d * (H - oy + y0 * s));
  const path = new Path2D();
  for (const ring of t.outline || []) ring.forEach(([x, y], i) => (i ? path.lineTo(x, y) : path.moveTo(x, y)));
  ctx.fillStyle = '#0f3324'; ctx.fill(path, 'evenodd');
  ctx.strokeStyle = '#5fbf8a'; ctx.lineWidth = 1.2 / s; ctx.stroke(path);
  ctx.fillStyle = 'rgba(210,169,74,0.85)';
  for (const [, side, a, b, c, e] of t.parts) if (side === 0) ctx.fillRect(a, b, c - a, e - b);
}

/** right side of the dashboard: the chosen project */
async function renderDetail(quiet) {
  const el = $('#detail'); if (!el) return;
  const id = S.homeSel;
  const p = S.projects.find(x => x.id === id);
  if (!p) {
    el.innerHTML = `<div class="detail-empty"><div class="big-icon">${ICON_PCB}</div><h2>${S.projects.some(x => inFolder(x, S.folder)) ? 'No board matches' : 'No boards yet'}</h2>
      <div class="dim">Add a board from its order BOM and the IPC-2581 file from Altium.</div>
      <button class="primary" id="emptyNew">＋ New board</button></div>`;
    $('#emptyNew').onclick = () => openImport(S.folder);
    return;
  }
  if (!quiet || !S.detail || S.detail.id !== id) el.innerHTML = `<div class="detail-loading faint">Loading ${esc(p.name)}…</div>`;
  const [P0, rep, hist] = await Promise.all([call('project', { id }), call('report', { project_id: id }), call('history', { project_id: id })]);
  if (S.homeSel !== id || S.view !== 'home') return;
  const P = indexProject(P0);
  const keepBoard = S.detail && S.detail.id === id ? S.detail.board : null;
  S.detail = { id, P, rep, board: P.boards.some(b => b.id === keepBoard) ? keepBoard : (P.boards[0] || {}).id };

  const fitIds = new Set(P.fitLines.flatMap(l => l.fit.map(x => x.id)));
  const nTop = P.sideCount[0], nBot = P.sideCount[1];
  const per = b => {
    const rows = rep.filter(r => r.board_id === b.id && fitIds.has(r.part_id));
    const placed = rows.filter(r => r.status === 'placed').map(r => P.partById.get(r.part_id));
    const top = placed.filter(x => x.side !== 1).length, bot = placed.length - top;
    return { top, bot, all: placed.length, prob: rows.filter(r => r.status === 'problem').length };
  };
  const totalPlaced = P.boards.reduce((n, b) => n + per(b).all, 0);
  const total = (nTop + nBot) * P.boards.length;
  const pct = total ? Math.round(100 * totalPlaced / total) : 0;
  const late = p.state !== 'done' && p.target_date && p.target_date < today();
  const acts = {
    planned: `<button class="primary" data-act="start">Start assembly ▶</button>`,
    assembly: `<button data-act="back" title="Back to planned">◀ Planned</button><button class="ok" data-act="finish">Mark assembled ✓</button>`,
    done: `<button data-act="reopen">Reopen</button>`,
  }[p.state];

  // who does what: assigned row ranges + parts placed
  const load = new Map();
  for (const l of P.lines) { if (!l.assignee || l.pnp) continue; if (!load.has(l.assignee)) load.set(l.assignee, []); load.get(l.assignee).push(l.row); }
  const placedN = new Map();
  for (const r of rep) if (r.status === 'placed' && fitIds.has(r.part_id)) { const k = placedBy(r, P); placedN.set(k, (placedN.get(k) || 0) + 1); }
  const people = [...new Set([...load.keys(), ...placedN.keys()])].filter(uid => uid !== 'pnp').map(uid => {
    const u = user(uid) || { name: '?', color: '#888' };
    return `<div class="pp"><span class="dot" style="--c:${u.color}"></span><b>${esc(u.name)}</b>
      <span class="dim">${load.has(uid) ? 'rows ' + ranges(load.get(uid)) : 'no rows assigned'}</span><span class="spacer"></span><span>${placedN.get(uid) || 0} placed</span></div>`;
  }).join('') || '<div class="faint">Nobody assigned yet. Assign rows in the Plan tab.</div>';
  const machine = P.pnpLines.length ? `<div class="pp"><span class="dot" style="--c:#2f6fd6"></span><b class="pnpc">🤖 PnP machine</b><span class="dim">rows ${ranges(P.pnpLines.map(l => l.row))}</span><span class="spacer"></span><span>${placedN.get('pnp') || 0} placed · ${P.pnpLines.reduce((t, l) => t + l.fit.length, 0) * P.boards.length} parts</span></div>` : '';
  const actName = { placed: 'placed', clear: 'removed', problem: 'problem', state: 'state', assign: 'assigned', import: 'imported', board: 'assembly', kip: 'KIP-2', move: 'moved' };
  const recent = hist.slice(0, 6).map(e => {
    const u = user(e.user_id);
    const d = e.action === 'state' ? '→ ' + (STATE_NAME[e.detail] || e.detail) : e.detail;
    return `<div class="ev"><span class="faint">${fmtTime(e.ts)}</span>${u ? `<span class="dot" style="--c:${u.color}"></span>${esc(u.name)}` : ''}<span class="act-${e.action}">${actName[e.action] || esc(e.action)}</span><span class="dim ellip" title="${esc(d)}">${esc(d)}</span></div>`;
  }).join('') || '<div class="faint">Nothing yet.</div>';
  const bar = (n, of) => `<div class="bar"><div style="width:${of ? Math.round(100 * n / of) : 0}%"></div></div>`;

  el.innerHTML = `<div class="detail">
    <div class="d-head">
      <div><div class="d-title">${esc(pTitle(p))}${p.revision ? `<span class="ver">${esc(p.revision)}</span>` : ''}${modelChip(p)}<span class="state ${p.state}">${STATE_NAME[p.state]}</span></div>
        <div class="dim">${p.name && p.name !== pTitle(p) ? esc(p.name) + ' · ' : ''}created ${fmtDate(p.created)}${p.finished && p.state === 'done' ? ' · assembled ' + fmtDate(p.finished) : ''}</div></div>
      <div class="spacer"></div>${acts}${p.state === 'done' ? `<button id="dPdf" title="The filled-in KIP-2 form as a PDF, ready to print">📄 Generate report</button>` : ''}<button class="primary big" id="dOpen">${p.state === 'done' ? 'Open archive' : p.state === 'planned' ? 'Open plan' : 'Assemble'} ▶</button>
    </div>
    <div class="tiles">
      <div class="tile"><span>Progress</span><b>${pct}%</b>${bar(totalPlaced, total)}</div>
      <div class="tile"><span>BOM rows</span><b>${P.lines.length}</b><small>${P.dnpParts.length ? P.dnpParts.length + ' not fitted' : 'all fitted'}</small></div>
      <div class="tile"><span>Parts per board</span><b>${nTop + nBot}</b><small>${nTop} top · ${nBot} bottom</small></div>
      <div class="tile"><span>Assemblies</span><b>${P.boards.length}</b><small>${totalPlaced}/${total} placed</small></div>
      <div class="tile ${p.nproblem ? 'warn' : ''}"><span>Problems</span><b>${p.nproblem}</b><small>${p.nproblem ? 'open' : 'none'}</small></div>
      <div class="tile ${late ? 'late' : ''}"><span>Target</span><b class="tdate">${p.target_date ? fmtDate(p.target_date) : '—'}</b><small>${late ? 'late' : p.target_date ? 'planned' : 'no date'}</small></div>
    </div>
    <div class="d-board">
      <div class="d-board-head"><b>Board</b><span class="faint">top and bottom · placed parts in green${p.mode === 'pnp' ? ', machine parts in blue' : ''} · double-click to open</span><div class="spacer"></div>
        ${P.boards.length > 1 ? `<select id="dBoard">${P.boards.map(b => `<option value="${b.id}" ${b.id === S.detail.board ? 'selected' : ''}>${esc(b.serial)}</option>`).join('')}</select>` : ''}</div>
      <div class="d-canvas"><canvas id="dcv"></canvas></div>
    </div>
    <div class="d-cols">
      <div class="box"><h3>Assemblies</h3>${P.boards.map(b => { const x = per(b); return `<div class="asmrow"><b>${esc(b.serial)}</b>
        <span class="lbl">Top</span>${bar(x.top, nTop)}<span class="num">${x.top}/${nTop}</span>
        <span class="lbl">Bottom</span>${bar(x.bot, nBot)}<span class="num">${x.bot}/${nBot}</span>${x.prob ? `<span class="pc-warn">⚠ ${x.prob}</span>` : '<span></span>'}</div>`; }).join('')}</div>
      <div class="box"><h3>Who does what</h3>${machine}${people}</div>
      <div class="box"><h3>Recent activity</h3><div class="evs">${recent}</div></div>
    </div>
    ${pnpPanelHtml(P)}
  </div>`;
  wirePnpPanel(el, P, () => renderDetail(true));
  $('#dOpen').onclick = () => openProject(id);
  if ($('#dPdf')) $('#dPdf').onclick = () => kipReport(id, S.detail.board);
  $$('[data-act]', el).forEach(b => (b.onclick = () => cardAction(id, b.dataset.act)));
  const sel = $('#dBoard'); if (sel) sel.onchange = () => { S.detail.board = +sel.value; drawDetailBoard(); };
  drawDetailBoard();
}

async function drawDetailBoard() {
  const D = S.detail; if (!D || !$('#dcv')) return;
  const pl = new Map((await call('placements', { board_id: D.board })).map(r => [r.part_id, r]));
  const bv = new BoardView({
    state: ref => {
      const part = D.P.partByRef.get(ref); if (!part) return {};
      const s = pl.get(part.id), l = D.P.lineById.get(part.line_id), m = l && l.pnp;
      return s ? { st: m && s.status === 'placed' ? 'pnpdone' : s.status } : m ? { st: 'pnp' } : {};
    },
    onPick: () => { }, onToggle: () => openProject(D.id), onHover: (ref, ev) => { if (S.view === 'home') showTipHome(ref, ev, D.P, pl); },
  });
  bv.setGeometry(D.P.geometry || { bbox: [0, 0, 10, 10], parts: [], pads: [], outline: [] });
  bv.mode = bv.hasBottom ? 'both' : 'top';
  bv.showLabels = false; bv.showFab = false;
  bv.attach($('#dcv'));
  $('#dcv').ondblclick = () => openProject(D.id);
}

function showTipHome(ref, ev, P, pl) {
  const tip = $('#tip');
  const part = ref && P.partByRef.get(ref);
  if (!part) { tip.classList.add('hidden'); return; }
  const l = P.lineById.get(part.line_id), s = pl.get(part.id);
  tip.innerHTML = `<b>${esc(ref)}</b> <span class="faint">${part.side ? 'bottom' : 'top'}</span>${l ? `<br>${esc(lineTitle(l))}` : ''}<br>${part.dnp ? '<span class="faint">not fitted</span>' : s ? `<span class="act-${s.status}">${s.status}</span>` : '<span class="faint">not placed</span>'}`;
  tip.classList.remove('hidden');
  tip.style.left = Math.min(ev.clientX + 14, window.innerWidth - tip.offsetWidth - 8) + 'px';
  tip.style.top = Math.min(ev.clientY + 14, window.innerHeight - tip.offsetHeight - 8) + 'px';
}

async function cardAction(id, act) {
  const st = { start: 'assembly', finish: 'done', reopen: 'assembly', back: 'planned' }[act];
  if (act === 'finish') {
    const p = (await call('projects')).find(x => x.id === id);
    const open = p ? p.nparts * p.nboards - p.nplaced : 0;
    if (open > 0 && !(await confirmBox('Mark as assembled?', `${open} part${open > 1 ? 's are' : ' is'} not marked as placed yet. The project moves to the archive and becomes read-only.`, 'Mark assembled'))) return;
  }
  if (act === 'start') {
    const pr = S.P && S.P.project.id === id ? S.P.project : (await call('projects')).find(x => x.id === id);
    if (!(pr && pr.mode) && !(await chooseMode(id))) return; // not chosen yet and closed: not started
    const board = await kipStartCheck(id);
    if (board === null) return; // closed without starting
    await call('project_state', { id, state: st });
    S.tab = 'assemble';
    if (!S.P || S.P.project.id !== id) S.P = null;
    await openProject(id, 'assemble');
    if (board && S.boardId !== board) { S.boardId = board; await openProject(id, 'assemble'); }
    return;
  }
  await call('project_state', { id, state: st });
  if (S.view === 'project') await openProject(id); else { S.homeSel = id; showHome(true); }
}

/** before the first part: the incoming inspection, then the first-side solder paste. Resolves to the assembly to work on, or null if cancelled */
async function kipStartCheck(pid) {
  const P0 = S.P && S.P.project.id === pid ? S.P : await call('project', { id: pid });
  const boards = P0.boards;
  const bid = S.P && S.P.project.id === pid && S.boardId ? S.boardId : boards[0].id;
  const sec = KIP2.sections[0];
  const r = await kipAsk({ boards, board: bid, title: sec.title,
    intro: 'KIP-2 · before solder paste and placement. Answer now or later in the KIP-2 tab; a “No” needs a reason, it goes into the report.',
    items: sec.items.map(it => it.id), go: 'Save and continue ▶', later: 'Start without answering', cancel: true });
  if (!r) return null;
  S.kipSeen.add(r.board + ':pre');
  await kipStage(r.board, 'paste1', null);
  return r.board;
}

// ------------------------------------------------------------------ KIP-2 steps during the assembly
// paste1: before the first part · side1: first side placed → verify, reflow, clean
// paste2: before the first part of the second side · side2: second side placed → verify, reflow, final cleaning
const KIP_YES = { p1: 'Checked', p2: 'Checked', 4: 'Cleaned', 5: 'Paste OK', 6: 'All placed', 7: 'Verified', 8: 'Reflow done', 9: 'Cleaned', 10: 'Cleaned', 11: 'Paste OK', 12: 'All placed', 13: 'Verified', 14: 'Reflow done', 15: 'Cleaned' };
const kipItem = id => KIP_ITEMS.find(it => it.id === id);
const partSide = id => (S.P.partById.get(id).side === 1 ? 1 : 0);
const twoSided = () => S.P.sideCount[0] > 0 && S.P.sideCount[1] > 0;

function kipStageDef(key, side) {
  const nm = side == null ? '' : SIDE[side];
  if (key === 'paste1') return { title: 'KIP-2 · First side: solder paste', items: ['5'], go: 'Save and place parts ▶',
    intro: `Print the solder paste${nm ? ` on the ${nm.toLowerCase()} side` : ''} and check it under the microscope before placing parts.` };
  if (key === 'paste2') return { title: `KIP-2 · Second side (${nm}): clean and paste`, items: ['10', '11'], go: 'Save and place parts ▶',
    intro: `Before placing the ${nm.toLowerCase()} side: clean and dry the board, then print the solder paste.` };
  if (key === 'pnp1' || key === 'pnp2') return { title: `KIP-2 · ${nm} side: check the machine parts`, items: [key === 'pnp1' ? 'p1' : 'p2'], go: 'Checked · start placing by hand ▶',
    intro: `Before placing by hand: check every part the machine placed on the ${nm.toLowerCase()} side: position, orientation, value, nothing missing or tombstoned.` };
  if (key === 'side1') {
    const two = twoSided();
    return { title: `${nm} side placed → reflow`, items: two ? ['6', '7', '8', '9'] : ['6', '7', '8', '9', '15'], auto: { 6: 'yes' },
      go: two ? `Save and turn the board: ${SIDE[1 - side]} ▶` : 'Save ✓',
      intro: `All ${nm.toLowerCase()} parts are placed. Check them under the microscope, run the board through the reflow oven, then clean it. Answer each step when it is done.` };
  }
  return { title: `${nm} side placed → reflow`, items: ['12', '13', '14', '15'], auto: { 12: 'yes' }, go: 'Save ✓',
    intro: `All ${nm.toLowerCase()} parts are placed. Check them, run the reflow, then do the final cleaning.` };
}

/** one KIP-2 pop-up. Resolves to { board, go: true|false } (false = Later), or null when cancelled */
function kipAsk({ boards, board, title, intro, items, go, later = 'Later', cancel = false, auto = {} }) {
  let bid = board;
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; S.kipOpen = false; resolve(v); updateKipBtn(); } };
    S.kipOpen = true;
    modal(`<h2>${esc(title)}</h2>
      <div class="dim">${esc(intro)}</div>
      ${boards && boards.length > 1 ? `<div class="field" style="margin-top:10px"><label>Assembly</label><select id="ksBoard">${boards.map(b => `<option value="${b.id}" ${b.id === bid ? 'selected' : ''}>${esc(b.serial)}${b.model ? ' · ' + esc(b.model) : ''}</option>`).join('')}</select></div>` : ''}
      <div id="ksItems" class="ks-items"></div>
      <div class="modal-actions">${cancel ? '<button data-close>Cancel</button>' : ''}<div class="spacer"></div><button id="ksSkip">${esc(later)}</button><button class="primary" id="ksGo">${esc(go)}</button></div>`,
    async (box, close) => {
      const A = new Map();
      const load = async () => {
        A.clear();
        for (const r of await call('kip', { board_id: bid })) A.set(r.item, { answer: r.answer, note: r.note });
        for (const [id, v] of Object.entries(auto)) if (!(A.get(id) || {}).answer) A.set(id, { answer: v, note: '' });
        paint();
      };
      const paint = () => {
        $('#ksItems', box).innerHTML = items.map(kipItem).map(it => {
          const a = (A.get(it.id) || {}).answer || '';
          return `<div class="kitem ${a}" data-item="${it.id}"><div class="kno">${esc(it.no ?? it.id)}</div>
            <div class="ktxt"><b>${esc(it.t)}</b><div class="dim">${esc(it.c)}</div></div>
            <div class="kans"><div class="seg yn"><button data-a="yes" class="${a === 'yes' ? 'on' : ''}">✓ ${esc(KIP_YES[it.id] || 'Yes')}</button><button data-a="no" class="${a === 'no' ? 'on' : ''}">✗ No</button></div></div>
            ${a === 'no' ? `<textarea class="knote" rows="2" placeholder="Why not? This goes into the report.">${esc((A.get(it.id) || {}).note || '')}</textarea>` : ''}</div>`;
        }).join('');
        $$('.kitem', box).forEach(row => {
          const id = row.dataset.item;
          $$('[data-a]', row).forEach(b => (b.onclick = () => {
            const cur = A.get(id) || { answer: '', note: '' };
            A.set(id, { answer: cur.answer === b.dataset.a ? '' : b.dataset.a, note: cur.note });
            paint();
            if ((A.get(id) || {}).answer === 'no') { const t = $(`.kitem[data-item="${id}"] .knote`, box); if (t) t.focus(); }
          }));
          const t = $('.knote', row); if (t) t.oninput = () => (A.get(id).note = t.value);
        });
      };
      const sel = $('#ksBoard', box);
      if (sel) sel.onchange = () => { bid = +sel.value; load(); };
      const quit = () => { close(); finish(cancel ? null : { board: bid, go: false }); };
      $$('[data-close]', box).forEach(b => (b.onclick = quit));
      $('#modal').onmousedown = null; // a click beside the window must not close the checklist
      $('#modal').onEsc = quit;
      $('#ksSkip', box).onclick = () => { close(); finish({ board: bid, go: false }); };
      $('#ksGo', box).onclick = async () => {
        const missing = items.map(kipItem).find(it => (A.get(it.id) || {}).answer === 'no' && !(A.get(it.id).note || '').trim());
        if (missing) { toast(`Item ${(missing.no ?? missing.id) || 'IC'}: write why it is “No”`, 'err'); const t = $(`.kitem[data-item="${missing.id}"] .knote`, box); if (t) t.focus(); return; }
        for (const id of items) { const a = A.get(id); if (a) await call('kip_set', { board_id: bid, item: id, answer: a.answer, note: a.answer === 'no' ? a.note : '' }); }
        close(); finish({ board: bid, go: true });
      };
      await load();
    }, true);
  });
}

/** show a step unless it is answered or was already shown in this session */
async function kipStage(bid, key, side, A) {
  const tag = bid + ':' + key;
  if (S.kipSeen.has(tag)) return null;
  const def = kipStageDef(key, side);
  if (!A) A = new Map((await call('kip', { board_id: bid })).map(r => [r.item, r]));
  if (def.items.every(id => (A.get(id) || {}).answer)) return null;
  S.kipSeen.add(tag);
  return kipAsk({ board: bid, ...def });
}

/** the incoming inspection (1–4, IC temperatures) of one S/N, then its solder paste; skipped once started or already shown */
async function kipIncoming(bid) {
  const tag = bid + ':pre';
  if (S.kipSeen.has(tag)) return null;
  const A = new Map((await call('kip', { board_id: bid })).map(r => [r.item, r]));
  const sec = KIP2.sections[0];
  if (sec.items.some(it => (A.get(it.id) || {}).answer)) return null;
  S.kipSeen.add(tag);
  const b = (S.P.boards.find(x => x.id === bid) || {}), m = snModel(b, S.P.project);
  const r = await kipAsk({ board: bid, title: `${sec.title} · ${b.serial || ''}${m ? ' (' + m + ')' : ''}`,
    intro: `KIP-2 for ${b.serial || 'this assembly'}: every S/N has its own checklist. Answer now or later in the KIP-2 tab; a “No” needs a reason, it goes into the report.`,
    items: sec.items.map(it => it.id), go: 'Save and continue ▶', later: 'Later' });
  if (r && r.go) await kipStage(bid, 'paste1', null);
  return r;
}

/** before the first part of a side: solder paste (and cleaning before the second side);
 *  with PnP: before the first part by hand, the check of the machine's parts */
async function kipBeforePlace(ids) {
  const side = partSide(ids[0]);
  const bid = S.boardId;
  if (!boardStats(side).placed) {
    if (!boardStats(1 - side).placed) {
      await kipIncoming(bid); // the first part of this S/N: its incoming inspection first
      await call('kip_set', { board_id: bid, item: '_first', answer: String(side), note: '' });
      await kipStage(bid, 'paste1', side);
    } else await kipStage(bid, 'paste2', side);
  }
  if (isPnpMode()) {
    const line = S.P.lineById.get(S.P.partById.get(ids[0]).line_id), pp = pnpSideParts(side);
    if (line && !line.pnp && pp.length) {
      if (pp.every(p => (S.pl.get(p.id) || {}).status === 'placed')) await kipPnpCheck(side);
      else if (!S.kipSeen.has('pnpwarn:' + bid + ':' + side)) {
        S.kipSeen.add('pnpwarn:' + bid + ':' + side);
        toast(`The machine parts on ${SIDE[side]} are not marked placed yet. Run the machine first, then “🤖 Machine done”.`);
      }
    }
  }
}
/** the check of the machine-placed parts of a side */
async function kipPnpCheck(side) {
  const bid = S.boardId;
  const A = new Map((await call('kip', { board_id: bid })).map(r => [r.item, r]));
  const f = (A.get('_first') || {}).answer;
  const first = f === '0' || f === '1' ? +f : side;
  return kipStage(bid, !twoSided() || side === first ? 'pnp1' : 'pnp2', side, A);
}

/** after a side is complete: verify, reflow, clean; then turn the board */
async function kipAfterPlace(ids) {
  const side = partSide(ids[0]), st = boardStats(side);
  if (!st.total || st.placed < st.total) return;
  S.kipBusy = true; // the usual "side done" toast waits for this
  try {
    const bid = S.boardId;
    const A = new Map((await call('kip', { board_id: bid })).map(r => [r.item, r]));
    const f = (A.get('_first') || {}).answer;
    const first = f === '0' || f === '1' ? +f : boardStats(1 - side).placed < boardStats(1 - side).total ? side : 1 - side;
    const key = !twoSided() || side === first ? 'side1' : 'side2';
    const r = await kipStage(bid, key, side, A);
    if (r && r.go && key === 'side1' && twoSided()) {
      setSide(1 - side);
      startSide(1 - side);
      if (boardStats(1 - side).placed === 0) await kipStage(bid, 'paste2', 1 - side);
      startSide(1 - side);
    } else if (!r) sideDoneToast(side);
  } finally { S.kipBusy = false; }
}

// ------------------------------------------------------------------ files dragged in from Explorer
// The Rust side passes drags in (the page can't see file paths): kind = enter | over | drop | leave,
// x/y in physical pixels. Whoever shows a drop target sets S.drop = { over(x, y), drop(paths, x, y), leave() }.
window.onFileDrag = (kind, paths, x, y) => {
  const d = S.drop; if (!d) return;
  const r = window.devicePixelRatio || 1;
  if (kind === 'drop') d.drop(paths, x / r, y / r);
  else if (kind === 'leave') d.leave();
  else d.over(x / r, y / r);
};
const extOf = p => (p.split('.').pop() || '').toLowerCase();
const BOM_EXT = ['xlsx', 'xls', 'xlsm', 'csv', 'txt'], IPC_EXT = ['cvg', 'xml'];

const ICON_XLS = `<svg viewBox="0 0 48 48" width="44" height="44"><rect x="8" y="4" width="28" height="40" rx="3" fill="#1d6f42"/><path d="M28 4v9h8" fill="#2a8c55"/><rect x="14" y="18" width="16" height="2.4" fill="#c9f2d8"/><rect x="14" y="24" width="16" height="2.4" fill="#c9f2d8"/><rect x="14" y="30" width="16" height="2.4" fill="#c9f2d8"/><rect x="20.8" y="16" width="2.4" height="18" fill="#1d6f42"/><rect x="2" y="20" width="18" height="16" rx="2.5" fill="#21a366"/><path d="M6.5 24l9 8m0-8l-9 8" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/></svg>`;
const ICON_PCB = `<svg viewBox="0 0 48 48" width="44" height="44"><rect x="4" y="6" width="40" height="36" rx="4" fill="#0f3324" stroke="#5fbf8a" stroke-width="2"/><rect x="17" y="16" width="14" height="14" rx="1.5" fill="#1b1f27" stroke="#9aa1ad"/><g fill="#d2a94a">${[18.5, 22.5, 26.5].map(v => `<rect x="${v}" y="12" width="2" height="4"/><rect x="${v}" y="30" width="2" height="4"/><rect x="13" y="${v}" width="4" height="2"/><rect x="31" y="${v}" width="4" height="2"/>`).join('')}<circle cx="10" cy="12" r="2.2"/><circle cx="38" cy="36" r="2.2"/><rect x="8" y="30" width="5" height="3" rx=".6"/><rect x="35" y="11" width="5" height="3" rx=".6"/></g></svg>`;

// ------------------------------------------------------------------ new project: order BOM + IPC-2581
function openImport(folder, files) {
  const pageDropWas = S.drop && S.drop.page ? S.drop : null;
  const F = { bom: '', ipc: '', pnp: '', usePnp: false, nameTouched: false, boardTouched: false };
  const fname = (folderOf(folder) || {}).name || '';
  const close = modal(`<h2>New board</h2>
    <div class="np-grid">
      <div class="field"><label>Project <span class="faint">· pick one or type a new name</span></label><input id="fName" list="folderList" value="${esc(fname)}" placeholder="e.g. ADA, HRT, DORT" autocomplete="off">
        <datalist id="folderList">${S.folders.map(f => `<option value="${esc(f.name)}">`).join('')}</datalist></div>
      <div class="field"><label>Board name</label><input id="fBoard" placeholder="from the IPC-2581 file"></div>
      <div class="field"><label>Board version</label><input id="fRev" placeholder="e.g. Rev B, V1.2"></div>
      <div class="field" style="grid-column:1/-1"><label>Model <span class="faint">· what this build is for; sets the reflow class in KIP-2</span></label>${modelSeg('fModel', '')}</div>
      <div class="field"><label>Serial numbers (S/N) <span class="faint">· the boards in this build</span></label>
        <input id="fSn" placeholder="e.g. 1  ·  2-3  ·  1, 4, 7" autocomplete="off"><div class="sn-hint faint" id="fSnHint"></div></div>
    </div>
    <div class="dropcards">
      <div class="dropcard xls" id="cBom" tabindex="0">
        <div class="dc-icon">${ICON_XLS}</div>
        <div class="dc-title">Order BOM</div>
        <div class="dc-sub">Excel or CSV · the list you assemble from, row by row</div>
        <div class="dc-file"></div>
        <div class="dc-actions"><span class="dc-hint">Drop the file here or</span><button class="dc-browse">Browse…</button><button class="dc-clear ghost" title="Remove">✕</button></div>
      </div>
      <div class="dropcard ipc" id="cIpc" tabindex="0">
        <div class="dc-icon">${ICON_PCB}</div>
        <div class="dc-title">IPC-2581</div>
        <div class="dc-sub">From Altium · the drawing: where every part sits, top and bottom</div>
        <div class="dc-file"></div>
        <div class="dc-actions"><span class="dc-hint">Drop the file here or</span><button class="dc-browse">Browse…</button><button class="dc-clear ghost" title="Remove">✕</button></div>
        <a href="#" class="dc-alt" id="swPnp">No IPC-2581? Use a Pick and Place file</a>
      </div>
    </div>
    <div id="check"></div>
    <div class="modal-actions"><button data-close>Cancel</button><button class="primary" id="doImp" disabled>Add board</button></div>`,
  (box, close) => {
    const card = { bom: $('#cBom', box), ipc: $('#cIpc', box) };
    const drawing = () => (F.usePnp ? F.pnp : F.ipc);
    const paint = () => {
      const show = (el, path, empty) => {
        el.classList.toggle('filled', !!path);
        $('.dc-file', el).innerHTML = path ? `<b>✓ ${esc(fileName(path))}</b><span>${esc(path.slice(0, path.length - fileName(path).length))}</span>` : '';
        $('.dc-hint', el).textContent = path ? '' : empty;
        $('.dc-browse', el).textContent = path ? 'Change…' : 'Browse…';
      };
      show(card.bom, F.bom, 'Drop the file here or');
      show(card.ipc, drawing(), 'Drop the file here or');
      $('.dc-title', card.ipc).textContent = F.usePnp ? 'Pick and Place' : 'IPC-2581';
      $('.dc-sub', card.ipc).textContent = F.usePnp ? 'From Altium · positions only, parts drawn as boxes' : 'From Altium · the drawing: where every part sits, top and bottom';
      $('#swPnp', box).textContent = F.usePnp ? 'Use an IPC-2581 file instead' : 'No IPC-2581? Use a Pick and Place file';
      $('#doImp', box).disabled = !drawing();
    };
    const check = async () => {
      paint();
      if (!drawing()) { $('#check', box).innerHTML = F.bom ? `<div class="hint">Now add the ${F.usePnp ? 'Pick and Place' : 'IPC-2581'} file.</div>` : ''; return; }
      $('#check', box).innerHTML = `<div class="faint">Checking the files…</div>`;
      let r;
      try { r = await api('bom_check', { ipc: F.usePnp ? '' : F.ipc, pnp: F.usePnp ? F.pnp : '', bom: F.bom }); }
      catch (err) { $('#check', box).innerHTML = `<div class="banner bad">${esc(err)}</div>`; $('#doImp', box).disabled = true; return; }
      if (!F.boardTouched && r.name) { $('#fBoard', box).value = r.name; if (S.snPaint) S.snPaint(); }
      const list = (a, n = 40) => esc(a.slice(0, n).join(', ')) + (a.length > n ? ` … (+${a.length - n})` : '');
      $('#check', box).innerHTML = `<div class="checkbox">
        <div><b>${r.lines}</b> BOM rows · <b>${r.parts}</b> parts on the board (<b>${r.top}</b> top, <b>${r.bottom}</b> bottom)${F.bom ? '' : ' <span class="faint">· no order BOM yet: the BOM inside the drawing file would be used</span>'}</div>
        ${r.missing.length ? `<div class="warnline">⚠ ${r.missing.length} designator${r.missing.length > 1 ? 's are' : ' is'} in the BOM but not on the board (no position, shown as a list only): <span class="mono">${list(r.missing)}</span></div>` : ''}
        ${r.extra.length ? `<div class="infoline">ℹ ${r.extra.length} part${r.extra.length > 1 ? 's are' : ' is'} on the board but not in the BOM (treated as not fitted): <span class="mono">${list(r.extra)}</span></div>` : ''}
        ${r.sides && r.sides.length ? `<div class="warnline">⚠ Side differs from the BOM's Layer column (the board file is used): <span class="mono">${esc(r.sides.map(x => `${x.ref} (BOM ${x.bom}, board ${x.board})`).join(', '))}</span></div>` : ''}
        ${!r.missing.length && !r.extra.length && !(r.sides || []).length ? `<div class="okline">✓ BOM and board match</div>` : ''}</div>`;
    };
    const set = (key, path) => {
      if (key === 'ipc' && F.usePnp) key = 'pnp';
      F[key] = path; check();
    };
    const browse = async key => {
      const isBom = key === 'bom';
      const p = await call('pick_file', isBom
        ? { title: 'Order BOM', filters: [{ name: 'BOM', ext: BOM_EXT }, { name: 'All files', ext: ['*'] }] }
        : F.usePnp ? { title: 'Pick and Place file', filters: [{ name: 'Pick and Place', ext: ['csv', 'txt'] }, { name: 'All files', ext: ['*'] }] }
          : { title: 'IPC-2581 file', filters: [{ name: 'IPC-2581', ext: IPC_EXT }, { name: 'All files', ext: ['*'] }] });
      if (p) set(key, p);
    };
    for (const key of ['bom', 'ipc']) {
      const el = card[key];
      el.onclick = ev => { if (!ev.target.closest('.dc-clear, .dc-alt')) browse(key); };
      el.onkeydown = ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); browse(key); } };
      $('.dc-clear', el).onclick = () => { if (key === 'bom') F.bom = ''; else if (F.usePnp) F.pnp = ''; else F.ipc = ''; check(); };
    }
    $('#swPnp', box).onclick = ev => { ev.preventDefault(); ev.stopPropagation(); F.usePnp = !F.usePnp; check(); };
    $('#fName', box).oninput = () => (F.nameTouched = true);
    $('#fBoard', box).oninput = () => (F.boardTouched = true);
    // serial numbers: suggest the next free one of this board, warn about ones already used
    const snIn = $('#fSn', box);
    let snTouched = false;
    const usedSn = () => {
      const f = S.folders.find(x => x.name.toLowerCase() === $('#fName', box).value.trim().toLowerCase());
      const b = $('#fBoard', box).value.trim().toLowerCase();
      return new Set(S.projects.filter(p => f && p.folder_id === f.id && (p.board_name || p.name).toLowerCase() === b)
        .flatMap(p => (p.serials || '').split('|')).filter(Boolean));
    };
    const snPaint = () => {
      const used = usedSn();
      if (!snTouched) {
        const nums = [...used].map(x => +(x.match(/^S\/N (\d+)$/) || [])[1]).filter(n => n > 0);
        snIn.value = String(nums.length ? Math.max(...nums) + 1 : 1);
      }
      const sns = parseSerials(snIn.value), dup = sns.filter(x => used.has(x));
      $('#fSnHint', box).innerHTML = !snIn.value.trim() ? '' : !sns.length ? '<span class="bad">Not a serial number</span>'
        : `${sns.length} board${sns.length > 1 ? 's' : ''}: ${esc(sns.slice(0, 6).join(', '))}${sns.length > 6 ? ' …' : ''}${dup.length ? ` · <span class="bad">already used for this board: ${esc(dup.join(', '))}</span>` : ''}`;
    };
    snIn.oninput = () => { snTouched = true; snIn.classList.remove('need'); snPaint(); };
    box.addEventListener('input', ev => { if (ev.target.id === 'fName' || ev.target.id === 'fBoard') snPaint(); });
    S.snPaint = snPaint; snPaint();

    // drag and drop: onto a card, or anywhere (then the file type decides)
    const cardAt = (x, y) => Object.keys(card).find(k => { const r = card[k].getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; });
    const clearHover = () => Object.values(card).forEach(c => c.classList.remove('hover', 'dragging'));
    S.drop = {
      over: (x, y) => { const k = cardAt(x, y); for (const [n, c] of Object.entries(card)) { c.classList.add('dragging'); c.classList.toggle('hover', n === k); } },
      leave: clearHover,
      drop: (paths, x, y) => {
        clearHover();
        const target = cardAt(x, y);
        for (const p of paths) {
          const e = extOf(p);
          const kind = BOM_EXT.includes(e) && !(F.usePnp && target === 'ipc') ? 'bom' : IPC_EXT.includes(e) || (F.usePnp && ['csv', 'txt'].includes(e)) ? 'ipc' : target;
          if (paths.length === 1 && target) set(target, p);
          else if (kind) set(kind, p);
          else toast(`${fileName(p)}: not a BOM or IPC-2581 file`, 'err');
        }
      },
    };
    $('#doImp', box).onclick = async () => {
      const fn = $('#fName', box);
      if (!fn.value.trim()) { toast('Choose the project this board belongs to', 'err'); fn.focus(); fn.classList.add('need'); return; }
      if (!parseSerials(snIn.value).length) { toast('Enter the serial number(s), e.g. 1 or 2-3', 'err'); snIn.focus(); snIn.classList.add('need'); return; }
      const mOn = $('#fModel .on', box);
      if (!mOn) { toast('Choose the model: BB / Prototype, EM or FM', 'err'); $('#fModel', box).classList.add('need'); return; }
      $('#doImp', box).disabled = true;
      try {
        const r = await call('import_project', {
          ipc: F.usePnp ? '' : F.ipc, pnp: F.usePnp ? F.pnp : '', bom: F.bom,
          folder: $('#fName', box).value.trim(), board_name: $('#fBoard', box).value.trim(), revision: $('#fRev', box).value.trim(), model: mOn.dataset.m,
          serials: parseSerials(snIn.value),
        });
        close(); toast('Board added', 'ok');
        await chooseMode(r.id, true); // before planning: machine rows are not assigned to people
        openProject(r.id, 'plan');
      } catch { $('#doImp', box).disabled = false; }
    };
    paint();
    $('#fName', box).oninput = () => $('#fName', box).classList.remove('need');
    $$('#fModel [data-m]', box).forEach(b => (b.onclick = () => { $$('#fModel [data-m]', box).forEach(x => x.classList.toggle('on', x === b)); $('#fModel', box).classList.remove('need'); }));
    if (files && files.length) S.drop.drop(files, -1, -1);
    if (!fname) $('#fName', box).focus();
  }, true);
  const m = $('#modal');
  const obs = new MutationObserver(() => { if (m.classList.contains('hidden')) { S.drop = pageDropWas && (S.view === 'folders' || S.view === 'home') ? pageDropWas : null; obs.disconnect(); } });
  obs.observe(m, { attributes: true, attributeFilter: ['class'] });
  return close;
}

function openReplaceBom() {
  const p = S.P.project;
  (async () => {
    const path = await call('pick_file', { title: 'New version of the order BOM', filters: [{ name: 'BOM', ext: ['xlsx', 'xls', 'xlsm', 'csv', 'txt'] }, { name: 'All files', ext: ['*'] }] });
    if (!path) return;
    if (!(await confirmBox('Replace the BOM?', `The rows of <b>${esc(p.name)}</b> are replaced by <span class="mono">${esc(fileName(path))}</span>.
      Parts that were already placed stay placed (matched by designator). Row assignments are cleared.`, 'Replace BOM'))) return;
    await call('bom_replace', { project_id: p.id, path });
    toast('BOM replaced', 'ok'); await reloadProject();
  })();
}

// ------------------------------------------------------------------ project data
const refKey = r => { const m = /^([^\d]*)(\d*)(.*)$/.exec(r); return [m[1].toUpperCase(), +m[2] || 0, m[3]]; };
const refCmp = (a, b) => { const x = refKey(a.refdes), y = refKey(b.refdes); return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1] || (x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0); };

function indexProject(P) {
  P.partById = new Map(P.parts.map(p => [p.id, p]));
  P.partByRef = new Map(P.parts.map(p => [p.refdes, p]));
  P.lineById = new Map(P.lines.map(l => [l.id, l]));
  P.partsOf = new Map(P.lines.map(l => [l.id, []]));
  P.noLine = [];
  const geo = new Set(((P.geometry && P.geometry.parts) || []).map(g => g.r));
  for (const p of P.parts) {
    p.hasPos = geo.has(p.refdes);
    if (p.line_id != null && P.partsOf.has(p.line_id)) P.partsOf.get(p.line_id).push(p); else P.noLine.push(p);
  }
  for (const l of P.lines) {
    const ps = P.partsOf.get(l.id).sort(refCmp); // C4003, C4007, C4011 … whatever order the files had
    l.fit = ps.filter(p => !p.dnp);
    l.dnpParts = ps.filter(p => p.dnp);
    l.sides = [l.fit.filter(p => p.side !== 1), l.fit.filter(p => p.side === 1)];
    try { l.infoList = JSON.parse(l.info || '[]'); } catch { l.infoList = []; }
  }
  P.fitLines = P.lines.filter(l => l.fit.length);
  P.dnpParts = [...P.lines.flatMap(l => l.dnpParts), ...P.noLine].sort(refCmp);
  P.sideCount = [0, 1].map(s => P.fitLines.reduce((n, l) => n + l.sides[s].length, 0));
  applyPnp(P);
  return P;
}

async function openProject(id, tab) {
  if (S.drop && S.drop.page) S.drop = null;
  if (!S.folders.length) S.folders = await call('folders');
  await loadPnpLib();
  const P = indexProject(await call('project', { id }));
  const same = S.P && S.P.project.id === id;
  S.P = P; S.view = 'project';
  if (!same || !P.boards.some(b => b.id === S.boardId)) S.boardId = P.boards[0] && P.boards[0].id;
  if (!same) {
    S.line = null; S.ref = null; S.undo = []; S.picked = new Set(); S.q = ''; S.askedRows = new Set();
    const ss = pref('startSide');
    S.side = ss === 'bottom' ? 1 : ss === 'last' ? (pref('lastSide') || 0) : 0;
    if (!P.sideCount[S.side] && P.sideCount[1 - S.side]) S.side = 1 - S.side;
  }
  S.tab = tab || (same ? S.tab : (P.project.state === 'planned' ? 'plan' : 'assemble'));
  if (S.bvProject !== id) { S.bv = null; S.bvProject = id; }
  await loadPlacements();
  renderProject();
}

async function reloadProject() {
  const P = indexProject(await call('project', { id: S.P.project.id }));
  S.P = P;
  if (!P.boards.some(b => b.id === S.boardId)) S.boardId = P.boards[0].id;
  if (S.line != null && S.line !== 'dnp' && !P.lineById.has(S.line)) { S.line = null; S.ref = null; }
  await loadPlacements();
  renderProject();
}

async function loadPlacements() {
  setPlacements(S.boardId ? await call('placements', { board_id: S.boardId }) : []);
}
function setPlacements(rows) { S.pl = new Map(rows.map(r => [r.part_id, r])); }

/** progress of one row; side = 0/1 for one side, undefined for both */
function lineStats(l, side) {
  const parts = side == null ? l.fit : l.sides[side];
  let placed = 0, problem = 0;
  for (const p of parts) { const s = S.pl.get(p.id); if (s) s.status === 'placed' ? placed++ : problem++; }
  return { placed, problem, total: parts.length, done: placed === parts.length };
}
function boardStats(side) {
  let total = 0, placed = 0, problem = 0;
  for (const l of S.P.fitLines) { const s = lineStats(l, side); total += s.total; placed += s.placed; problem += s.problem; }
  return { total, placed, problem, pct: total ? Math.round(100 * placed / total) : 0 };
}

// ------------------------------------------------------------------ project view
function renderProject() {
  const { project: p, boards } = S.P;
  const st = boardStats();
  const next = {
    planned: `<button class="primary" data-state="assembly">Start assembly ▶</button>`,
    assembly: `<button data-state="planned" title="Back to planned">◀ Planned</button><span id="pKip"></span><button class="ok" data-state="done">Mark assembled ✓</button>`,
    done: `<button data-state="assembly">Reopen</button><span id="pKip"></span>`,
  }[p.state];
  main.innerHTML = `<div class="proj">
    <div class="proj-bar">
      <button class="ghost" id="back" title="Back to the project">←</button>
      <div class="ptitle"><b>${esc(pTitle(p))}</b>${p.name && p.name !== pTitle(p) ? `<span class="dim">${esc(p.name)}</span>` : ''}${p.revision ? `<span class="ver">${esc(p.revision)}</span>` : ''}<span class="state ${p.state}">${STATE_NAME[p.state]}</span></div>
      <div class="tabs">${[['assemble', 'Assemble'], ['plan', 'Plan'], ['kip', 'KIP-2'], ['history', 'History'], ['report', 'Who did what']].map(([k, n]) => `<button data-tab="${k}" class="${S.tab === k ? 'on' : ''}">${n}</button>`).join('')}</div>
      <div class="spacer"></div>
      <div class="prog" title="Placed on this board"><div class="bar"><div style="width:${st.pct}%"></div></div><span id="progTxt">${st.placed}/${st.total}</span></div>
      ${next}
    </div>
    <div class="sn-bar"><span class="sn-lbl">Assemblies</span>
      <div class="sn-tabs" title="Which physical board (S/N) you are working on">${boards.map(b => { const m = snModel(b, p); return `<button data-sn="${b.id}" class="${b.id === S.boardId ? 'on' : ''}">${esc(b.serial)}${m ? `<span class="model m-${m}">${esc(m)}</span>` : ''}</button>`; }).join('')}</div>
      <button class="ghost sn-add" id="snAdd" title="More boards of this design later, e.g. FM after the EM tests">＋ Add S/N</button>
      <span class="faint sn-help">click an S/N to switch · right-click to rename, change BB / EM / FM or remove</span></div>
    <div class="proj-body" id="tabBody"></div></div>`;
  $('#back').onclick = () => showHome(false, p.folder_id || 0);
  const pf = folderOf(p.folder_id);
  setCrumbs([{ name: 'Projects', go: () => showFolders() }, { name: pf ? pf.name : 'Not in a project', go: () => showHome(false, p.folder_id || 0) }, { name: pTitle(p) + (p.revision ? ' ' + p.revision : '') }]);
  $$('[data-tab]').forEach(b => (b.onclick = () => { S.tab = b.dataset.tab; renderProject(); }));
  $$('[data-state]').forEach(b => (b.onclick = () => cardAction(p.id, { assembly: p.state === 'done' ? 'reopen' : 'start', done: 'finish', planned: 'back' }[b.dataset.state])));
  updateKipBtn();
  $$('[data-sn]').forEach(b => (b.onclick = async () => {
    const v = +b.dataset.sn; if (v === S.boardId) return;
    S.boardId = v; S.undo = []; await loadPlacements(); renderProject();
    if (S.P.project.state === 'assembly' && !S.pl.size) await kipIncoming(v); // a new S/N starts with its own incoming inspection
  }));
  $$('[data-sn]').forEach(b => (b.oncontextmenu = ev => snMenu(ev, +b.dataset.sn)));
  if ($('#snAdd')) $('#snAdd').onclick = () => addAssemblies(p.id);
  renderTab();
}

/** top bar: "Generate report" once every KIP-2 item of this assembly is answered, otherwise what is still open */
async function updateKipBtn() {
  if (!$('#pKip') || !S.P) return;
  const p = S.P.project, bid = S.boardId;
  const rows = await call('kip', { board_id: bid });
  const el = $('#pKip'); if (!el || !S.P || S.P.project.id !== p.id || S.boardId !== bid) return;
  const A = new Map(rows.map(r => [r.item, r.answer]));
  const need = KIP_ITEMS.filter(it => !(it.sec.side === 2 && !twoSided() && !it.always) && !(it.pnp && p.mode !== 'pnp'));
  const open = need.filter(it => !A.get(it.id)).length;
  el.innerHTML = open
    ? `<button class="kip-need" title="${open} of ${need.length} KIP-2 items still need an answer for ${esc((S.P.boards.find(b => b.id === bid) || {}).serial || '')}">✎ KIP-2 needs your input · ${open}</button>`
    : `<button class="primary" title="Every KIP-2 item is answered: the filled-in form as a PDF">📄 Generate report</button>`;
  $('button', el).onclick = () => { if (open) { S.tab = 'kip'; renderProject(); } else kipReport(p.id, bid); };
}

function renderTab() {
  const body = $('#tabBody'); if (!body) return;
  ({ assemble: renderAssemble, plan: renderPlan, kip: renderKip, history: renderHistory, report: renderReport }[S.tab] || renderAssemble)(body);
}

function updateProgress() {
  const st = boardStats();
  const bar = $('.prog .bar > div'); if (bar) bar.style.width = st.pct + '%';
  const t = $('#progTxt'); if (t) t.textContent = `${st.placed}/${st.total}`;
  for (const s of [0, 1]) {
    const el = $(`[data-side="${s}"] small`); if (!el) continue;
    const b = boardStats(s); el.textContent = `${b.placed}/${b.total}`;
    el.parentElement.classList.toggle('complete', b.total > 0 && b.placed === b.total);
  }
}

// ------------------------------------------------------------------ assemble tab
function renderAssemble(body) {
  const p = S.P.project;
  const banner = p.state === 'planned'
    ? `<div class="banner info">This project is planned. Look around freely; to mark parts as placed, <button class="primary" id="bStart">Start assembly ▶</button></div>`
    : p.state === 'done' ? `<div class="banner done">Assembled ${fmtDate(p.finished)}. This is the archive (read-only). Turn on “Color by person” to see who placed what.</div>` : '';
  const sb = s => { const b = boardStats(s); return `<button data-side="${s}" class="${S.side === s ? 'on' : ''} ${b.total && b.placed === b.total ? 'complete' : ''}" ${S.P.sideCount[s] ? '' : 'disabled'}>${SIDE[s]}<small>${b.placed}/${b.total}</small></button>`; };
  body.innerHTML = `<div class="asm">${banner}<div class="asm-main">
    <aside class="bom">
      <div class="side-switch" title="Which side you are assembling (T / B)">${sb(0)}${sb(1)}</div>
      <div class="bom-tools">
        <input type="search" id="q" placeholder="Search designator, value, part no…  ( / )" value="${esc(S.q)}">
        <label><input type="checkbox" id="fMine" ${S.mine ? 'checked' : ''}>My rows</label>
        <label><input type="checkbox" id="fDone" ${S.hideDone ? 'checked' : ''}>Hide done</label>
      </div>
      <div id="pnpBar"></div>
      <div class="bom-list" id="bomList"></div>
    </aside>
    <section class="viewer">
      <div class="viewer-tools">
        <button id="fit" title="Fit board (F)">Fit</button>
        <button id="both" title="Show top and bottom next to each other">Side by side</button>
        <button id="byUser" title="Color placed parts by the person who placed them">Color by person</button>
        <button id="fabT" title="Show the assembly drawing layer">Assembly layer</button>
        <div class="spacer"></div>
        <div class="legend"><span><i style="background:#ff4848"></i>to place</span><span><i style="background:#2ecc71"></i>placed</span><span><i style="background:#ff9f1c"></i>problem</span>${isPnpMode() ? '<span><i class="lg-pnp"></i>PnP to place</span><span><i style="background:#2f6fd6"></i>PnP placed</span>' : ''}<span><i style="background:#c792ff"></i>not fitted (DNP)</span><span><i class="lg-pin1"></i>pin 1</span></div>
      </div>
      <div class="canvas-wrap"><canvas id="cv"></canvas></div>
      <div class="linebar" id="lineBar"></div>
    </section></div></div>`;
  const bs = $('#bStart'); if (bs) bs.onclick = () => cardAction(p.id, 'start');
  const q = $('#q');
  q.oninput = () => { S.q = q.value; renderBomList(); };
  q.onkeydown = ev => { if (ev.key === 'Enter') { const first = visibleLines()[0]; if (first) selectLine(first.id); q.blur(); } if (ev.key === 'Escape') { q.value = ''; S.q = ''; renderBomList(); q.blur(); } };
  $('#fMine').onchange = ev => { S.mine = ev.target.checked; renderBomList(); };
  $('#fDone').onchange = ev => { S.hideDone = ev.target.checked; renderBomList(); };
  $$('[data-side]').forEach(b => (b.onclick = () => setSide(+b.dataset.side)));

  if (!S.bv) {
    S.bv = new BoardView({
      state: ref => {
        const part = S.P.partByRef.get(ref); if (!part) return {};
        if (part.dnp) return { st: 'dnp' };
        const s = S.pl.get(part.id), pl = S.P.lineById.get(part.line_id), mach = pl && pl.pnp;
        if (!s) return mach ? { st: 'pnp' } : {};
        if (mach && s.status === 'placed') return { st: 'pnpdone' };
        const u = user(s.user_id);
        return { st: s.status, color: u && u.color };
      },
      onPick: ref => {
        if (!ref) { if (S.ref) { S.ref = null; refreshSelection(); } return; }
        const part = S.P.partByRef.get(ref);
        if (!part) return;
        if (part.side !== S.side) setSide(part.side, true);
        S.line = part.line_id != null && !part.dnp ? part.line_id : (part.dnp ? 'dnp' : null);
        S.ref = part.id;
        renderBomList();
        refreshSelection(true);
      },
      onToggle: ref => { const part = S.P.partByRef.get(ref); if (part && !part.dnp) togglePart(part.id); },
      onHover: (ref, ev) => showTip(ref, ev),
      polar: ref => isPolar(ref),
    });
    S.bv.setGeometry(S.P.geometry || { bbox: [0, 0, 10, 10], parts: [], pads: [], outline: [] });
    S.bv.colorByUser = S.P.project.state === 'done';
  }
  const bv = S.bv;
  bv.showFab = pref('showFab');
  bv.showLabels = pref('labels');
  bv.pin1 = pref('pin1');
  bv.labelScale = { s: 0.8, m: 1, l: 1.35 }[pref('labelSize')] || 1;
  bv.mode = pref('sideBySide') && S.bv.hasBottom ? 'both' : (S.side ? 'bottom' : 'top');
  bv.attach($('#cv'));
  $('#fit').onclick = () => bv.fit();
  const both = $('#both');
  both.classList.toggle('on', bv.mode === 'both');
  both.disabled = !bv.hasBottom;
  both.onclick = async () => { await setPref('sideBySide', bv.mode !== 'both'); bv.setMode(pref('sideBySide') ? 'both' : (S.side ? 'bottom' : 'top')); both.classList.toggle('on', bv.mode === 'both'); };
  const tg = (id, key, prefKey) => {
    const b = $(id); b.classList.toggle('on', bv[key]);
    b.onclick = () => { bv[key] = !bv[key]; b.classList.toggle('on', bv[key]); bv.render(); if (prefKey) setPref(prefKey, bv[key]); };
  };
  tg('#byUser', 'colorByUser'); tg('#fabT', 'showFab', 'showFab');
  renderBomList();
  refreshSelection();
}

/** switch the side being assembled */
function setSide(s, keepLine) {
  if (s === S.side || !S.P.sideCount[s]) return;
  S.side = s; setPref('lastSide', s);
  $$('[data-side]').forEach(b => b.classList.toggle('on', +b.dataset.side === s));
  if (S.bv && S.bv.mode !== 'both') S.bv.setMode(s ? 'bottom' : 'top');
  if (!keepLine) {
    const l = S.line != null && S.line !== 'dnp' ? S.P.lineById.get(S.line) : null;
    if (!l || !l.sides[s].length) { S.line = null; }
    S.ref = null;
    renderBomList(); refreshSelection(true);
  }
}

function visibleLines() {
  const q = S.q.trim().toLowerCase();
  const all = isPnpMode() ? [...S.P.fitLines.filter(l => l.pnp), ...S.P.fitLines.filter(l => !l.pnp)] : S.P.fitLines;
  return all.filter(l => {
    if (!l.sides[S.side].length) return false;
    if (S.mine && (!S.me || l.assignee !== S.me.id)) return false;
    if (S.hideDone && lineStats(l, S.side).done && l.id !== S.line) return false;
    if (!q) return true;
    if (String(l.row) === q) return true;
    const hay = (l.value + ' ' + l.description + ' ' + l.part_number + ' ' + l.footprint + ' ' + l.order_pn).toLowerCase();
    return hay.includes(q) || l.fit.some(p => p.refdes.toLowerCase() === q || p.refdes.toLowerCase().startsWith(q) && q.length > 1);
  });
}

function lineTitle(l) { return l.value || l.part_number || l.description || cleanFp(l.footprint) || '(no name)'; }
function lineSub(l) { const t = lineTitle(l); return [l.value ? l.part_number : '', cleanFp(l.footprint), l.description].filter(x => x && x !== t).join(' · '); }

function renderBomList() {
  const el = $('#bomList'); if (!el) return;
  const lines = visibleLines();
  const other = 1 - S.side;
  const rowHtml = l => {
    const s = lineStats(l, S.side), u = user(l.assignee);
    const elsewhere = l.sides[other].length;
    const cls = ['row', l.id === S.line ? 'sel' : '', s.done ? 'done' : '', s.problem ? 'problem' : ''].join(' ');
    return `<div class="${cls}" data-line="${l.id}">
      <div class="rn">${l.row}</div>
      <div class="cnt">${s.done ? '✓ ' : ''}${s.placed}/${s.total}</div>
      <div class="info"><div class="val">${esc(lineTitle(l))}${l.pnp ? `<span class="pnp-chip" title="Placed by the machine${l.pnp.feeder ? ' · feeder ' + esc(l.pnp.feeder) : ''}">PnP${l.pnp.feeder ? ' · ' + esc(l.pnp.feeder) : ''}</span>` : ''}</div><div class="desc">${esc(lineSub(l))}</div>
        <div class="refs">${esc(l.sides[S.side].map(p => p.refdes).join(', '))}${elsewhere ? ` <span class="faint">+${elsewhere} on ${SIDE[other].toLowerCase()}</span>` : ''}</div></div>
      ${l.pnp ? `<div class="who" style="--c:#2f6fd6" title="PnP machine">🤖</div>` : u ? `<div class="who" style="--c:${u.color}" title="Assigned to ${esc(u.name)}">${esc(initials(u.name))}</div>` : `<div class="who none" title="Not assigned"></div>`}
    </div>`;
  };
  const onlyOther = S.P.fitLines.filter(l => !l.sides[S.side].length).length;
  let html;
  if (isPnpMode()) {
    const m = lines.filter(l => l.pnp), h = lines.filter(l => !l.pnp);
    html = (m.length ? `<div class="section-h pnp">🤖 Pick and place machine · ${m.length} row${m.length > 1 ? 's' : ''}</div>` + m.map(rowHtml).join('') : '')
      + (h.length ? `<div class="section-h">✋ By hand · ${h.length} row${h.length > 1 ? 's' : ''}</div>` + h.map(rowHtml).join('') : '');
    html = html || `<div class="empty">No rows match.</div>`;
  } else html = lines.map(rowHtml).join('') || `<div class="empty">No rows match.</div>`;
  if (onlyOther && !S.q) html += `<div class="section-h">${onlyOther} row${onlyOther > 1 ? 's are' : ' is'} only on the ${SIDE[other].toLowerCase()}: <a href="#" id="goOther">switch to ${SIDE[other]}</a></div>`;
  if (S.P.dnpParts.length && !S.q && !S.mine)
    html += `<div class="section-h">Not fitted / not in BOM</div><div class="row dnp ${S.line === 'dnp' ? 'sel' : ''}" data-line="dnp"><div class="rn">–</div><div class="cnt">${S.P.dnpParts.length}</div>
      <div class="info"><div class="val">Do not place</div><div class="refs">${esc(S.P.dnpParts.map(p => p.refdes).join(', '))}</div></div><div></div></div>`;
  el.innerHTML = html;
  $$('.row', el).forEach(r => (r.onclick = () => selectLine(r.dataset.line === 'dnp' ? 'dnp' : +r.dataset.line)));
  const pb = $('#pnpBar');
  if (pb) { pb.innerHTML = S.P.project.state === 'assembly' ? pnpBar() : ''; const b = $('#pnpDone'); if (b) b.onclick = pnpDone; }
  const go = $('#goOther'); if (go) go.onclick = ev => { ev.preventDefault(); setSide(other); };
}

/** the board was turned: back to the top of the list, on the first row with open parts on this side */
function startSide(side) {
  if (S.side !== side) return;
  const open = l => l.sides[side].some(p => (S.pl.get(p.id) || {}).status !== 'placed');
  const l = visibleLines().find(open) || visibleLines().find(x => x.sides[side].length);
  S.line = l ? l.id : null; S.ref = null;
  renderBomList();
  const el = $('#bomList'); if (el) el.scrollTop = 0;
  refreshSelection(true);
}

function selectLine(id, keepRef) {
  S.line = id; if (!keepRef) S.ref = null;
  refreshSelection(true);
}

/** the parts that Space / Placed acts on: the row's parts on the current side */
function selParts() {
  if (S.line === 'dnp') return S.P.dnpParts.filter(p => p.side === S.side || !p.hasPos);
  const l = S.P.lineById.get(S.line);
  return l ? l.sides[S.side] : [];
}

function refreshSelection(scroll) {
  const bv = S.bv; if (!bv) return;
  const parts = selParts();
  const l = S.line != null && S.line !== 'dnp' ? S.P.lineById.get(S.line) : null;
  // side by side: light up the row on both sides; otherwise the current side only
  bv.hl = new Set((bv.mode === 'both' && l ? l.fit : parts).map(p => p.refdes));
  const sp = S.ref != null ? S.P.partById.get(S.ref) : null;
  bv.selRef = sp ? sp.refdes : null;
  if (scroll && parts.length && pref('zoomToRow')) bv.ensureVisible(sp ? [sp.refdes] : parts.map(p => p.refdes));
  bv.render();
  $$('#bomList .row').forEach(r => r.classList.toggle('sel', String(r.dataset.line) === String(S.line)));
  if (scroll) { const r = $(`#bomList .row[data-line="${S.line}"]`); if (r) r.scrollIntoView({ block: 'nearest' }); }
  renderLineBar();
}

function renderLineBar() {
  const el = $('#lineBar'); if (!el) return;
  const editable = S.P.project.state === 'assembly';
  if (S.line == null) {
    el.innerHTML = `<div class="hint">Pick a row on the left, or a part on the board. <span class="kbd">↑</span> <span class="kbd">↓</span> row · <span class="kbd">Space</span> placed · <span class="kbd">T</span> / <span class="kbd">B</span> top / bottom · double-click a part to place it · <span class="kbd">P</span> problem · <span class="kbd">Ctrl+Z</span> undo · <span class="kbd">F</span> fit · scroll to zoom, drag to move</div>`;
    return;
  }
  const parts = selParts();
  const isDnp = S.line === 'dnp';
  const l = isDnp ? null : S.P.lineById.get(S.line);
  const s = l ? lineStats(l, S.side) : null;
  const u = l && user(l.assignee);
  const chip = p => {
    const pl = S.pl.get(p.id);
    const cls = ['rc', pl ? pl.status : '', p.id === S.ref ? 'sel' : '', p.hasPos ? '' : 'nopos'].join(' ');
    const by = pl ? ` · ${pl.status === 'placed' ? 'placed' : 'problem'} by ${(user(pl.user_id) || {}).name || '?'} ${fmtTime(pl.ts)}${pl.note ? ': ' + pl.note : ''}` : '';
    return `<span class="${cls}" data-p="${p.id}" title="${esc(p.refdes)}${p.hasPos ? '' : ' (no position in the drawing)'}${esc(by)}">${esc(p.refdes)}</span>`;
  };
  const other = l ? l.sides[1 - S.side] : [];
  const target = S.ref != null ? S.P.partById.get(S.ref).refdes : `${parts.length} on ${SIDE[S.side].toLowerCase()}`;
  const facts = l ? [
    l.part_number && l.value ? ['MPN', l.part_number] : null,
    l.footprint ? ['Footprint', cleanFp(l.footprint)] : null,
    l.order_pn ? ['Order no.', l.order_pn] : null,
    l.qty ? ['Qty', l.qty] : null,
    ...(l.infoList || []).filter(([k]) => !/^quantity|^qty/i.test(k)),
  ].filter(Boolean) : [];
  el.innerHTML = `<div class="head">
      ${l ? `<span class="rowno">Row ${l.row}</span><b class="big">${esc(lineTitle(l))}</b>
        <span class="chip">${s.placed}/${s.total} placed on ${SIDE[S.side].toLowerCase()}</span>
        ${u ? `<span class="chip"><span class="dot" style="--c:${u.color}"></span>${esc(u.name)}</span>` : ''}` : `<b>Not fitted</b><span class="dim">do not place these parts</span>`}
      ${!isDnp && editable ? `<div class="acts">
        <button class="ok" id="aPlace">✓ Placed (${esc(target)}) <span class="kbd">Space</span></button>
        <button class="warn" id="aProb">⚠ Problem <span class="kbd">P</span></button>
        <button id="aClear">↺ Clear</button></div>` : ''}
    </div>
    ${facts.length ? `<div class="facts">${facts.map(([k, v]) => `<span><i>${esc(k)}</i>${esc(v)}</span>`).join('')}</div>` : ''}
    <div class="refchips">${parts.map(chip).join('')}
      ${other.length ? `<span class="otherside" title="These parts of the row are on the other side">also on ${SIDE[1 - S.side].toLowerCase()}: ${esc(other.map(p => p.refdes).join(', '))}</span>` : ''}</div>`;
  $$('.rc', el).forEach(c => {
    c.onclick = () => { S.ref = +c.dataset.p === S.ref ? null : +c.dataset.p; refreshSelection(true); };
    c.ondblclick = () => { if (!isDnp) togglePart(+c.dataset.p); };
  });
  if (!isDnp && editable) {
    $('#aPlace').onclick = () => placeCurrent();
    $('#aProb').onclick = () => problemCurrent();
    $('#aClear').onclick = () => { const ids = currentIds(); setStatus(ids, 'clear'); };
  }
}

function currentIds() {
  if (S.ref != null) return [S.ref];
  return selParts().map(p => p.id);
}

/** Shared rule: may this person place parts of a row assigned to someone else? */
async function allowedForRows(ids) {
  if (!S.me) return true;
  const rows = new Set(ids.map(id => S.P.partById.get(id)).filter(p => p && p.line_id != null).map(p => p.line_id));
  const foreign = [...rows].map(r => S.P.lineById.get(r)).filter(l => l && !l.pnp && l.assignee && l.assignee !== S.me.id);
  if (!foreign.length) return true;
  const rule = conf('assignRule');
  if (rule === 'allow') return true;
  const names = [...new Set(foreign.map(l => (user(l.assignee) || {}).name || '?'))].join(', ');
  if (rule === 'block') { toast(`Row ${foreign.map(l => l.row).join(', ')} is assigned to ${names}. Only they can place it (Settings → Rules).`, 'err'); return false; }
  if (foreign.every(l => S.askedRows.has(l.id))) return true;
  const ok = await confirmBox('Row assigned to someone else', `Row ${foreign.map(l => l.row).join(', ')} is assigned to <b>${esc(names)}</b>. Place it anyway, under your name?`, 'Place anyway');
  if (ok) foreign.forEach(l => S.askedRows.add(l.id));
  return ok;
}

async function setStatus(ids, status, note = '') {
  if (!ids.length) return;
  if (S.P.project.state !== 'assembly') { toast(S.P.project.state === 'planned' ? 'Start the assembly first (button at the top right).' : 'This project is archived. Reopen it to make changes.', 'err'); return false; }
  if (!S.me) { openWhoAmI(); return false; }
  if (status !== 'clear' && !(await allowedForRows(ids))) return false;
  if (status === 'placed') await kipBeforePlace(ids);
  const prev = ids.map(id => { const p = S.pl.get(id); return { id, status: p ? p.status : 'clear', note: p ? p.note : '' }; });
  const rows = await call('place', { board_id: S.boardId, part_ids: ids, status, note });
  S.undo.push(prev); if (S.undo.length > 100) S.undo.shift();
  setPlacements(rows);
  try { S.dataVersion = await api('poll'); } catch { }
  renderBomList(); refreshSelection(); updateProgress();
  if (status === 'placed') kipAfterPlace(ids);
  return true;
}

async function placeCurrent() {
  if (S.line == null || S.line === 'dnp') return;
  const l = S.P.lineById.get(S.line);
  const parts = l.sides[S.side];
  let ids;
  if (S.ref != null) {
    const cur = S.pl.get(S.ref);
    ids = [S.ref];
    if (cur && cur.status === 'placed') { alreadyPlaced(); return; }
  } else {
    const open = parts.filter(p => (S.pl.get(p.id) || {}).status !== 'placed').map(p => p.id);
    if (!open.length) { alreadyPlaced(); if (pref('autoNext')) advanceLine(); return; }
    ids = open;
  }
  if (await setStatus(ids, 'placed')) {
    if (S.ref != null) {
      const nextP = parts.find(p => !S.pl.get(p.id));
      S.ref = nextP ? nextP.id : null;
    }
    if (lineStats(l, S.side).done && pref('autoNext')) advanceLine();
    else refreshSelection(true);
  }
}

function advanceLine() {
  const lines = visibleLines();
  const i = lines.findIndex(x => x.id === S.line);
  const next = lines.slice(i + 1).concat(lines.slice(0, Math.max(i, 0))).find(x => !lineStats(x, S.side).done);
  if (next) { selectLine(next.id); return; }
  refreshSelection();
  if (S.kipBusy) return; // the KIP-2 step takes over
  sideDoneToast(S.side);
}
function sideDoneToast(side) {
  const o = 1 - side, rest = boardStats(o);
  if (rest.total && rest.placed < rest.total)
    toast(`${SIDE[side]} side done 🎉 ${rest.total - rest.placed} parts left on the ${SIDE[o].toLowerCase()}.`, 'ok', { label: `Turn the board: ${SIDE[o]}`, run: () => setSide(o) });
  else toast('All rows in this view are placed 🎉', 'ok');
}

/** double-click on a part: place it; a placed part stays placed (↺ Clear or Ctrl+Z takes it off) */
async function togglePart(id) {
  const cur = S.pl.get(id);
  if (cur && cur.status === 'placed') { alreadyPlaced(); return; }
  await setStatus([id], 'placed');
}
function alreadyPlaced() { toast('Already placed. To take it off: ↺ Clear, or Ctrl+Z right after placing.'); }

function problemCurrent() {
  const ids = currentIds(); if (!ids.length || S.line === 'dnp') return;
  const names = ids.map(i => S.P.partById.get(i).refdes).join(', ');
  const required = conf('problemNote') === 'required';
  modal(`<h2>Report a problem</h2><div class="dim">${esc(names)}</div>
    <input id="pNote" placeholder="What is wrong? e.g. part missing, wrong orientation, tombstone${required ? ' (required)' : ''}">
    <div class="modal-actions"><button data-close>Cancel</button><button class="warn" id="pOk">Save problem</button></div>`,
  (box, close) => {
    const go = async () => {
      const note = $('#pNote', box).value.trim();
      if (required && !note) { toast('Please describe the problem', 'err'); return; }
      close(); await setStatus(ids, 'problem', note);
    };
    $('#pOk', box).onclick = go;
    $('#pNote', box).onkeydown = ev => { if (ev.key === 'Enter') go(); };
  });
}

async function undo() {
  const prev = S.undo.pop(); if (!prev) { toast('Nothing to undo'); return; }
  const groups = new Map();
  for (const p of prev) { const k = p.status + '\u0000' + (p.note || ''); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p.id); }
  for (const [k, ids] of groups) {
    const [status, note] = k.split('\u0000');
    setPlacements(await call('place', { board_id: S.boardId, part_ids: ids, status, note }));
  }
  try { S.dataVersion = await api('poll'); } catch { }
  renderBomList(); refreshSelection(); updateProgress();
}

function showTip(ref, ev) {
  const tip = $('#tip');
  if (!ref || !S.P) { tip.classList.add('hidden'); return; }
  const part = S.P.partByRef.get(ref);
  if (!part) { tip.classList.add('hidden'); return; }
  const l = S.P.lineById.get(part.line_id);
  const pl = S.pl.get(part.id);
  const st = part.dnp ? '<span class="faint">not fitted</span>'
    : pl ? `<span class="${pl.status === 'placed' ? 'act-placed' : 'act-problem'}">${pl.status} by ${esc((user(pl.user_id) || {}).name || '?')}</span> <span class="faint">${fmtTime(pl.ts)}</span>${pl.note ? `<br>${esc(pl.note)}` : ''}`
      : '<span style="color:#ff6b6b">not placed</span>';
  tip.innerHTML = `<b>${esc(ref)}</b> <span class="faint">${part.side ? 'bottom' : 'top'}</span>${l ? ` · row ${l.row}<br>${esc(lineTitle(l))}<br><span class="faint">${esc(lineSub(l))}</span>` : ''}<br>${st}`;
  tip.classList.remove('hidden');
  const x = Math.min(ev.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
  const y = Math.min(ev.clientY + 14, window.innerHeight - tip.offsetHeight - 8);
  tip.style.left = x + 'px'; tip.style.top = y + 'px';
}

function onKey(ev) {
  if (!$('#modal').classList.contains('hidden')) { if (ev.key === 'Escape') { const m = $('#modal'); if (m.onEsc) m.onEsc(); else m.classList.add('hidden'); } return; }
  const tag = (ev.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (S.view !== 'project' || S.tab !== 'assemble') return;
  const lines = visibleLines();
  const idx = lines.findIndex(l => l.id === S.line);
  const k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key;
  if (ev.ctrlKey || ev.metaKey) { if (k === 'z') { ev.preventDefault(); undo(); } return; }
  if (k === 'ArrowDown' || k === 'ArrowUp') {
    ev.preventDefault();
    const n = k === 'ArrowDown' ? Math.min(idx + 1, lines.length - 1) : Math.max(idx - 1, 0);
    if (lines[n]) selectLine(lines[n].id);
  } else if (k === ' ') { ev.preventDefault(); placeCurrent(); }
  else if (k === 'p') problemCurrent();
  else if (k === 'f') S.bv && S.bv.fit();
  else if (k === 't') setSide(0);
  else if (k === 'b') setSide(1);
  else if (k === '/') { ev.preventDefault(); $('#q').focus(); }
  else if (k === 'Escape') { S.line = null; S.ref = null; refreshSelection(); }
  else if (k === 'Tab' && S.line != null && S.line !== 'dnp') {
    ev.preventDefault();
    const ps = selParts(); if (!ps.length) return;
    const i = ps.findIndex(p => p.id === S.ref);
    const n = ev.shiftKey ? (i <= 0 ? ps.length - 1 : i - 1) : (i + 1) % ps.length;
    S.ref = ps[n].id; refreshSelection(true);
  }
}

// ------------------------------------------------------------------ plan tab
function renderPlan(body) {
  const { project: p, boards, lines } = S.P;
  const ro = p.state === 'done';
  const active = S.users.filter(u => u.active);
  const opts = sel => `<option value="">— nobody —</option>` + active.map(u => `<option value="${u.id}" ${u.id === sel ? 'selected' : ''}>${esc(u.name)}</option>`).join('');

  const load = new Map();
  for (const l of lines) {
    const k = l.pnp ? 'pnp' : l.assignee || 0;
    if (!load.has(k)) load.set(k, { lines: 0, parts: 0, rows: [] });
    const o = load.get(k); o.lines++; o.parts += l.fit.length; o.rows.push(l.row);
  }
  const loadHtml = [...load.entries()].sort((a, b) => (b[0] === 'pnp') - (a[0] === 'pnp') || (a[0] === 0) - (b[0] === 0)).map(([k, o]) => {
    const u = k === 'pnp' ? null : user(k);
    return `<span>${k === 'pnp' ? '<span class="dot" style="--c:#2f6fd6"></span>' : u ? `<span class="dot" style="--c:${u.color}"></span>` : '<span class="dot" style="--c:transparent;border:1px dashed #555"></span>'}</span>
      <span>${k === 'pnp' ? '<b class="pnpc">🤖 PnP machine</b>' : u ? esc(u.name) : '<span class="faint">Not assigned</span>'}<div class="ranges">rows ${ranges(o.rows)}</div></span>
      <span class="dim">${o.lines} rows · ${o.parts} parts</span>`;
  }).join('');
  const sideTxt = l => [l.sides[0].length ? `T ${l.sides[0].length}` : '', l.sides[1].length ? `B ${l.sides[1].length}` : ''].filter(Boolean).join(' · ');

  body.innerHTML = `<div class="plan">
    <div class="plan-side">
      <div class="box"><h3>Board</h3>
        <div class="field"><label>Project</label><select id="pFolder" ${ro ? 'disabled' : ''}><option value="0">— not in a project —</option>${S.folders.map(f => `<option value="${f.id}" ${f.id === p.folder_id ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Board name</label><input id="pBoard" value="${esc(p.board_name)}" ${ro ? 'disabled' : ''}></div>
        <div class="field"><label>Label <span class="faint">· optional, e.g. order or batch number</span></label><input id="pName" value="${esc(p.name !== p.board_name ? p.name : '')}" ${ro ? 'disabled' : ''}></div>
        <div class="field"><label>Model <span class="faint">· default for new S/N; each S/N has its own below</span></label>${modelSeg('pModel', p.model, ro ? 'disabled' : '')}</div>
        <div class="field-row"><div class="field"><label>Board version</label><input id="pRev" value="${esc(p.revision)}" placeholder="e.g. Rev B" ${ro ? 'disabled' : ''}></div>
          <div class="field"><label>Target date</label><input type="date" id="pDate" value="${esc(p.target_date)}" ${ro ? 'disabled' : ''}></div></div>
        <div class="field"><label>Notes</label><textarea id="pNotes" rows="4" placeholder="Order numbers, special instructions…" ${ro ? 'disabled' : ''}>${esc(p.notes)}</textarea></div>
        <div style="display:flex;gap:8px">${ro ? '' : '<button class="primary" id="pSave">Save</button>'}<div class="spacer"></div><button class="danger" id="pDel">Delete board</button></div>
        <div class="hint">BOM: ${esc(fileName(p.bom_file) || '(from the drawing file)')}<br>Drawing: ${esc(fileName(p.source_file))} · ${fmtDate(p.created)}</div>
        ${ro ? '' : `<button id="pBom" title="Load a new version of the order BOM; placed parts stay placed">Replace BOM…</button>`}
      </div>
      <div class="box"><h3>Assemblies</h3><div class="hint">One entry per physical board (serial number), so each one's progress and KIP-2 are tracked separately. ＋ adds the next S/N.</div>
        <div class="blist">${boards.map(b => `<div class="brow" data-b="${b.id}"><input value="${esc(b.serial)}" ${ro ? 'disabled' : ''}>
          <select data-bm title="What this S/N is for" ${ro ? 'disabled' : ''}><option value="">—</option>${MODELS.map(([k, l]) => `<option value="${k}" ${snModel(b, p) === k ? 'selected' : ''}>${k}</option>`).join('')}</select>
          ${ro ? '' : `<button class="ghost danger" data-del title="Remove board">✕</button>`}</div>`).join('')}</div>
        <button id="addBoard">＋ Add assemblies (S/N)…</button>
      </div>
      <div class="box"><h3>Who does what</h3>${p.mode === 'pnp' ? `<div class="hint">🤖 Manual + PnP: the machine's rows are not assigned to people. Change it on the board's page.</div>` : ''}<div class="load">${loadHtml}</div></div>
    </div>
    <div class="plan-main">
      ${ro ? '' : `<div class="assign-bar">
        <b>Assign</b> rows <input type="number" id="rFrom" min="1" max="${lines.length}" placeholder="from"> to <input type="number" id="rTo" min="1" max="${lines.length}" placeholder="to">
        → <select id="rUser">${opts(S.me ? S.me.id : null)}</select><button class="primary" id="rGo">Assign rows</button>
        <span class="faint">or tick rows (Shift-click for a range):</span><button id="pickGo" disabled>Assign ticked (0)</button>
      </div>`}
      <div class="table-wrap"><table>
        <thead><tr>${ro ? '' : '<th style="width:30px"><input type="checkbox" id="pickAll"></th>'}<th>Row</th><th>Component</th><th>Designators</th><th>Qty</th><th>Side</th><th>Footprint</th><th>Order no.</th><th>Assigned to</th></tr></thead>
        <tbody>${lines.map(l => `<tr data-l="${l.id}" class="${S.picked.has(l.id) ? 'picked' : ''} ${l.pnp ? 'pnp-row' : ''}">
          ${ro ? '' : l.pnp ? '<td></td>' : `<td><input type="checkbox" data-pick ${S.picked.has(l.id) ? 'checked' : ''}></td>`}
          <td class="dim">${l.row}</td>
          <td><b>${esc(lineTitle(l))}</b>${l.value && l.part_number ? `<div class="desc">${esc(l.part_number)}</div>` : ''}</td>
          <td class="refs-cell" title="${esc(l.fit.map(p => p.refdes).join(', '))}">${esc(l.fit.map(p => p.refdes).join(', '))}${l.dnpParts.length ? ` <span class="faint">(+${l.dnpParts.length} not fitted)</span>` : ''}</td>
          <td>${l.fit.length}</td><td class="dim" style="white-space:nowrap">${sideTxt(l)}</td><td class="dim">${esc(cleanFp(l.footprint))}</td><td class="dim mono" style="font-size:12px">${esc(l.order_pn)}</td>
          <td>${l.pnp ? `<span class="pnp-chip big">🤖 PnP machine${l.pnp.feeder ? ' · ' + esc(l.pnp.feeder) : ''}</span>` : ro ? esc((user(l.assignee) || {}).name || '') : `<select data-assign>${opts(l.assignee)}</select>`}</td></tr>`).join('')}</tbody></table></div>
    </div></div>`;
  $('#pDel').onclick = () => deleteBoard(p);
  if (ro) return;

  const pid = p.id;
  $$('#pModel [data-m]').forEach(b => (b.onclick = () => $$('#pModel [data-m]').forEach(x => x.classList.toggle('on', x === b))));
  $('#pSave').onclick = async () => {
    const board = $('#pBoard').value.trim();
    if (!board) { toast('The board needs a name', 'err'); return; }
    if (+$('#pFolder').value !== (p.folder_id || 0)) await call('project_move', { id: pid, folder_id: +$('#pFolder').value || null });
    await call('project_update', { id: pid, name: $('#pName').value.trim() || board, board_name: board, revision: $('#pRev').value, target_date: $('#pDate').value, notes: $('#pNotes').value, model: ($('#pModel .on') || { dataset: { m: '' } }).dataset.m });
    toast('Saved', 'ok'); await reloadProject();
  };
  $('#pBom').onclick = openReplaceBom;
  $$('.brow[data-b]').forEach(r => {
    const id = +r.dataset.b;
    $('input', r).onchange = async ev => { await call('board_rename', { id, serial: ev.target.value }); await reloadProject(); };
    const d = $('[data-del]', r);
    if (d) d.onclick = async () => {
      if (!(await confirmBox('Remove this assembly?', 'Its placement records are deleted too.', 'Remove', true))) return;
      await call('board_delete', { id }); await reloadProject();
    };
  });
  $('#addBoard').onclick = () => addAssemblies(pid);
  $$('.brow[data-b]').forEach(r => (r.oncontextmenu = ev => { if (!ev.target.closest('input, select')) snMenu(ev, +r.dataset.b); }));
  $$('.brow[data-b] [data-bm]').forEach(sel => (sel.onchange = async () => { await call('board_model', { id: +sel.closest('.brow').dataset.b, model: sel.value }); toast('Saved', 'ok'); await reloadProject(); }));

  const assign = async (ids, userId) => {
    const mach = ids.filter(id => (S.P.lineById.get(id) || {}).pnp);
    ids = ids.filter(id => !mach.includes(id));
    if (mach.length) toast(`${mach.length} row${mach.length > 1 ? 's go' : ' goes'} to the PnP machine and stay${mach.length > 1 ? '' : 's'} with it`);
    if (!ids.length) return;
    await call('assign', { project_id: pid, line_ids: ids, user_id: userId ? +userId : null });
    S.picked.clear(); await reloadProject();
  };
  $('#rGo').onclick = () => {
    const a = +$('#rFrom').value, b = +$('#rTo').value || a;
    if (!a) { toast('Enter the first row', 'err'); return; }
    const lo = Math.min(a, b), hi = Math.max(a, b);
    assign(lines.filter(l => l.row >= lo && l.row <= hi).map(l => l.id), $('#rUser').value);
  };
  $$('[data-assign]').forEach(sel => (sel.onchange = () => assign([+sel.closest('tr').dataset.l], sel.value)));
  const pickBtn = $('#pickGo');
  const updPick = () => { pickBtn.disabled = !S.picked.size; pickBtn.textContent = `Assign ticked (${S.picked.size})`; $$('tr[data-l]').forEach(tr => tr.classList.toggle('picked', S.picked.has(+tr.dataset.l))); };
  $$('[data-pick]').forEach(cb => (cb.onclick = ev => {
    const id = +cb.closest('tr').dataset.l;
    const ids = lines.map(l => l.id);
    if (ev.shiftKey && S.lastPick != null) {
      const [a, b] = [ids.indexOf(S.lastPick), ids.indexOf(id)].sort((x, y) => x - y);
      for (let i = a; i <= b; i++) { cb.checked ? S.picked.add(ids[i]) : S.picked.delete(ids[i]); }
      $$('[data-pick]').forEach(c => (c.checked = S.picked.has(+c.closest('tr').dataset.l)));
    } else cb.checked ? S.picked.add(id) : S.picked.delete(id);
    S.lastPick = id; updPick();
  }));
  $('#pickAll').onclick = ev => { lines.filter(l => !l.pnp).forEach(l => (ev.target.checked ? S.picked.add(l.id) : S.picked.delete(l.id))); $$('[data-pick]').forEach(c => (c.checked = ev.target.checked)); updPick(); };
  pickBtn.onclick = () => assign([...S.picked], $('#rUser').value);
  updPick();
}

/** right-click on an S/N: rename, what it is for, remove */
function snMenu(ev, bid) {
  const P = S.P, p = P.project, b = P.boards.find(x => x.id === bid); if (!b) return;
  const ro = p.state === 'done', m = snModel(b, p);
  ctxMenu(ev, [
    { label: '✎ Rename…', run: () => renameSn(b) },
    ...MODELS.map(([k, l]) => ({ label: `${m === k ? '✓' : '<span style="opacity:0">✓</span>'} ${l}`, run: async () => { if (m === k) return; await call('board_model', { id: bid, model: k }); toast(`${b.serial}: ${k}`, 'ok'); await reloadProject(); } })),
    '-',
    { label: '＋ Add assemblies (S/N)…', run: () => addAssemblies(p.id) },
    ro ? null : { label: '🗑 Remove this S/N…', danger: true, run: () => removeSn(b) },
  ]);
}
function renameSn(b) {
  modal(`<h2>Rename ${esc(b.serial)}</h2><input id="rnSn" value="${esc(b.serial)}">
    <div class="modal-actions"><button data-close>Cancel</button><button class="primary" id="rnGo">Save</button></div>`, (box, close) => {
    const i = $('#rnSn', box); i.select();
    const go = async () => {
      const v = i.value.trim(); if (!v) return;
      if (S.P.boards.some(x => x.id !== b.id && x.serial === v)) { toast(`${v} is already there`, 'err'); return; }
      await call('board_rename', { id: b.id, serial: v }); close(); await reloadProject();
    };
    $('#rnGo', box).onclick = go; i.onkeydown = ev => { if (ev.key === 'Enter') go(); };
  });
}
async function removeSn(b) {
  if (S.P.boards.length <= 1) { toast('A board needs at least one S/N. Delete the board instead (right-click its card).', 'err'); return; }
  const n = (await call('placements', { board_id: b.id })).length;
  if (!(await confirmBox(`Remove ${b.serial}?`, `${n ? `Its <b>${n}</b> placed / problem record${n > 1 ? 's' : ''} and its` : 'Its'} KIP-2 answers are deleted. The other S/N stay as they are. This cannot be undone.`, 'Remove', true))) return;
  await call('board_delete', { id: b.id });
  toast(`${b.serial} removed`, 'ok');
  if (S.boardId === b.id) { S.boardId = S.P.boards.find(x => x.id !== b.id).id; S.undo = []; }
  await reloadProject();
}

/** more S/N of a board, later and for another purpose: e.g. S/N 1 EM first, then S/N 2-3 FM after the tests */
async function addAssemblies(pid) {
  const P = S.P && S.P.project.id === pid ? S.P : await call('project', { id: pid });
  const p = P.project, used = new Set(P.boards.map(b => b.serial));
  const nums = [...used].map(x => +(x.match(/^S\/N (\d+)$/) || [])[1]).filter(n => n > 0);
  const next = nums.length ? Math.max(...nums) + 1 : P.boards.length + 1;
  const lastModel = (P.boards[P.boards.length - 1] || {}).model || p.model || '';
  modal(`<h2>Add assemblies</h2>
    <div class="dim">${esc(pTitle(p))}${p.revision ? ' ' + esc(p.revision) : ''} · now: ${P.boards.map(b => `${esc(b.serial)}${snModel(b, p) ? ' <span class="model m-' + snModel(b, p) + '">' + snModel(b, p) + '</span>' : ''}`).join(', ')}</div>
    <div class="field"><label>Serial numbers (S/N)</label><input id="aaSn" value="${next}" placeholder="e.g. 2  ·  2-3  ·  4, 7"><div class="sn-hint faint" id="aaHint"></div></div>
    <div class="field"><label>What they are for</label>${modelSeg('aaModel', lastModel === 'EM' ? 'FM' : lastModel)}</div>
    ${p.state === 'done' ? '<div class="hint">This board is assembled. Adding S/N puts it back to <b>planned</b>; the finished S/N keep their records and reports.</div>' : ''}
    <div class="modal-actions"><button data-close>Cancel</button><button class="primary" id="aaGo">Add</button></div>`,
  (box, close) => {
    const inp = $('#aaSn', box);
    const paint = () => {
      const sns = parseSerials(inp.value), dup = sns.filter(x => used.has(x));
      $('#aaHint', box).innerHTML = !inp.value.trim() ? '' : !sns.length ? '<span class="bad">Not a serial number</span>'
        : `${sns.length} board${sns.length > 1 ? 's' : ''}: ${esc(sns.slice(0, 8).join(', '))}${sns.length > 8 ? ' …' : ''}${dup.length ? ` · <span class="bad">already there: ${esc(dup.join(', '))}</span>` : ''}`;
    };
    inp.oninput = paint; paint(); inp.select();
    $$('#aaModel [data-m]', box).forEach(b => (b.onclick = () => { $$('#aaModel [data-m]', box).forEach(x => x.classList.toggle('on', x === b)); $('#aaModel', box).classList.remove('need'); }));
    const go = async () => {
      const sns = parseSerials(inp.value).filter(x => !used.has(x));
      if (!sns.length) { toast('Enter new serial numbers, e.g. 2-3', 'err'); inp.focus(); return; }
      const m = $('#aaModel .on', box);
      if (!m) { toast('Choose what they are for: BB, EM or FM', 'err'); $('#aaModel', box).classList.add('need'); return; }
      const r = await call('boards_add', { project_id: pid, serials: sns, model: m.dataset.m });
      close();
      toast(`Added ${sns.join(', ')} (${m.dataset.m})${r.reopened ? ' · the board is planned again' : ''}`, 'ok');
      if (S.view === 'project' && S.P && S.P.project.id === pid) {
        S.boardId = r.ids[0]; S.undo = []; await reloadProject();
        if (S.P.project.state === 'assembly') await kipIncoming(r.ids[0]); // the new S/N starts with its own incoming inspection
      }
      else { S.projects = await call('projects'); if (S.view === 'home') showHome(true); else if (S.view === 'folders') showFolders(true); }
    };
    $('#aaGo', box).onclick = go;
    inp.onkeydown = ev => { if (ev.key === 'Enter') go(); };
  });
}

// ------------------------------------------------------------------ history tab
async function renderHistory(body) {
  body.innerHTML = `<div class="pad"><div class="faint">Loading…</div></div>`;
  const ev = await call('history', { project_id: S.P.project.id });
  const name = { placed: 'Placed', clear: 'Removed', problem: 'Problem', state: 'State', assign: 'Assigned', import: 'Imported', board: 'Board', kip: 'KIP-2', move: 'Moved' };
  const detail = e => e.action === 'state' ? `→ ${STATE_NAME[e.detail] || e.detail}` : esc(e.detail);
  body.innerHTML = `<div class="pad"><h2>History</h2>
    <table><thead><tr><th>Time</th><th>Person</th><th>Board</th><th>Action</th><th>Details</th></tr></thead><tbody>
    ${ev.map(e => {
      const u = user(e.user_id);
      return `<tr><td class="dim" style="white-space:nowrap">${fmtTime(e.ts)}</td>
        <td style="white-space:nowrap">${u ? `<span class="dot" style="--c:${u.color}"></span> ${esc(u.name)}` : '<span class="faint">—</span>'}</td>
        <td class="dim">${esc(e.board || '')}</td><td class="act-${e.action}">${name[e.action] || esc(e.action)}</td>
        <td class="mono" style="font-size:12.5px">${detail(e)}</td></tr>`;
    }).join('') || '<tr><td colspan="5" class="faint">Nothing yet.</td></tr>'}</tbody></table></div>`;
}

// ------------------------------------------------------------------ report tab ("who did what")
/** placed by the pick-and-place machine? (Machine done marks them with note 'pnp') */
function byMachine(r, P) {
  if (!r || r.status !== 'placed') return false;
  if (r.note === 'pnp') return true;
  if (r.note || (P.project.mode !== 'pnp')) return false;
  const part = P.partById.get(r.part_id), l = part && P.lineById.get(part.line_id);
  return !!(l && l.pnp);
}
/** who placed it, as a key: a person's id, or 'pnp' for the machine */
const placedBy = (r, P) => (byMachine(r, P) ? 'pnp' : r.user_id);
const PNP_WHO = { name: '🤖 PnP machine', color: '#2f6fd6' };
const whoOf = k => (k === 'pnp' ? PNP_WHO : user(k) || { name: '?', color: '#888' });

async function renderReport(body) {
  body.innerHTML = `<div class="pad"><div class="faint">Loading…</div></div>`;
  const P = S.P;
  const all = await call('report', { project_id: P.project.id });
  const total = P.fitLines.reduce((n, l) => n + l.fit.length, 0);
  const fit = new Set(P.fitLines.flatMap(l => l.fit.map(p => p.id)));

  const boardsHtml = P.boards.map(b => {
    const rows = all.filter(r => r.board_id === b.id && fit.has(r.part_id));
    const placed = rows.filter(r => r.status === 'placed');
    const per = new Map();
    for (const r of placed) { const k = placedBy(r, P); per.set(k, (per.get(k) || 0) + 1); }
    const ran = [...new Set(placed.filter(r => byMachine(r, P)).map(r => r.user_id))].map(u => (user(u) || { name: '?' }).name);
    const prob = rows.filter(r => r.status === 'problem').length;
    const pct = total ? Math.round(100 * placed.length / total) : 0;

    // rows grouped by who placed them, as row ranges ("rows 1–20: Sina")
    const byUserRows = new Map(); const mixed = [], started = [];
    for (const l of P.fitLines) {
      const recs = l.fit.map(p => rows.find(r => r.part_id === p.id && r.status === 'placed'));
      if (recs.some(r => !r)) { if (recs.some(Boolean)) started.push(l.row); continue; }
      const us = new Set(recs.map(r => placedBy(r, P)));
      if (us.size === 1) { const u = [...us][0]; if (!byUserRows.has(u)) byUserRows.set(u, []); byUserRows.get(u).push(l.row); }
      else mixed.push(l.row);
    }
    return `<div class="box"><h3>${esc(b.serial)}</h3>
      <div class="stat"><div class="bar"><div style="width:${pct}%"></div></div><span>${placed.length}/${total} (${pct}%)</span></div>
      ${prob ? `<div style="color:var(--warn)">⚠ ${prob} open problem${prob > 1 ? 's' : ''}</div>` : ''}
      <div class="load">${[...per.entries()].sort((a, b) => (a[0] === 'pnp' ? -1 : b[0] === 'pnp' ? 1 : b[1] - a[1])).map(([uid, n]) => {
        const u = whoOf(uid);
        return `<span class="dot" style="--c:${u.color}"></span><span>${esc(u.name)}<div class="ranges">${byUserRows.has(uid) ? 'rows ' + ranges(byUserRows.get(uid)) : ''}${uid === 'pnp' && ran.length ? `${byUserRows.has(uid) ? ' · ' : ''}run by ${esc(ran.join(', '))}` : ''}</div></span><span class="dim">${n} part${n === 1 ? '' : 's'}</span>`;
      }).join('') || '<span></span><span class="faint">Nothing placed yet.</span><span></span>'}</div>
      ${mixed.length ? `<div class="ranges">Finished together: rows ${ranges(mixed)}</div>` : ''}
      ${started.length ? `<div class="ranges">Started, not finished: rows ${ranges(started)}</div>` : ''}
    </div>`;
  }).join('');

  const bid = S.boardId;
  const detail = P.fitLines.flatMap(l => l.fit.map(p => ({ l, p, r: all.find(r => r.board_id === bid && r.part_id === p.id) })));
  body.innerHTML = `<div class="pad">
    <div style="display:flex;align-items:center;gap:10px"><h2>Who did what</h2><div class="spacer"></div><button id="exp">Export CSV…</button></div>
    <div class="grid2">${boardsHtml}</div>
    <h2>${esc((P.boards.find(b => b.id === bid) || {}).serial || '')}: every part</h2>
    <table><thead><tr><th>Row</th><th>Designator</th><th>Side</th><th>Component</th><th>Status</th><th>By</th><th>Time</th><th>Note</th></tr></thead><tbody>
    ${detail.map(({ l, p, r }) => {
      const mach = byMachine(r, P), u = r && user(r.user_id);
      return `<tr class="${mach ? 'pnp-row' : ''}"><td class="dim">${l.row}</td><td class="mono">${esc(p.refdes)}</td><td class="dim">${p.side ? 'Bottom' : 'Top'}</td><td>${esc(lineTitle(l))}</td>
        <td class="${r ? 'act-' + r.status : 'faint'}">${r ? r.status : 'open'}</td>
        <td>${mach ? `<span class="dot" style="--c:${PNP_WHO.color}"></span> ${PNP_WHO.name} <span class="faint">· ${esc((u || { name: '?' }).name)}</span>` : u ? `<span class="dot" style="--c:${u.color}"></span> ${esc(u.name)}` : ''}</td><td class="dim">${r ? fmtTime(r.ts) : ''}</td><td>${esc(r && r.note !== 'pnp' ? r.note : '')}</td></tr>`;
    }).join('')}</tbody></table></div>`;
  $('#exp').onclick = async () => { const p = await call('export_csv', { project_id: P.project.id }); if (p) toast('Saved ' + p, 'ok'); };
}

// ------------------------------------------------------------------ settings page
function showSettings() {
  if (S.drop && S.drop.page) S.drop = null;
  if (S.view !== 'settings') S.back = S.view === 'project' && S.P ? { project: S.P.project.id } : S.view;
  S.view = 'settings';
  renderSettings();
}

function renderSettings() {
  const st = S.settings;
  const seg = (key, options, cur) => `<div class="seg" data-pref="${key}">${options.map(([v, n]) => `<button data-v="${v}" class="${String(cur) === String(v) ? 'on' : ''}">${n}</button>`).join('')}</div>`;
  const cseg = (key, options) => `<div class="seg" data-conf="${key}">${options.map(([v, n]) => `<button data-v="${v}" class="${conf(key) === v ? 'on' : ''}">${n}</button>`).join('')}</div>`;
  const sw = (key, label, hint) => `<label class="sw"><input type="checkbox" data-sw="${key}" ${pref(key) ? 'checked' : ''}><span>${label}${hint ? `<small>${hint}</small>` : ''}</span></label>`;
  const people = S.users.map(u => `<div class="person" data-id="${u.id}">
      <input type="color" value="${u.color}" data-k="color"><input type="text" value="${esc(u.name)}" data-k="name">
      <label style="display:flex;gap:4px;align-items:center"><input type="checkbox" data-k="active" ${u.active ? 'checked' : ''}>active</label></div>`).join('');
  main.innerHTML = `<div class="settings"><div class="settings-inner">
    <div class="home-bar"><button class="ghost" id="sBack" title="Back">←</button><h1>Settings</h1></div>

    <section class="box"><h3>You <span class="faint">· this PC</span></h3>
      <div class="setrow"><div>Working at this PC<small>Every placed part is saved under this name.</small></div>
        <button id="sMe">${S.me ? `<span class="dot" style="--c:${S.me.color}"></span> ${esc(S.me.name)}` : 'Choose…'}</button></div>
      <div class="setrow"><div>Start a project on<small>Which side opens first in Assemble.</small></div>${seg('startSide', [['top', 'Top'], ['bottom', 'Bottom'], ['last', 'Last used']], pref('startSide'))}</div>
      <div class="setrow"><div>After a row is placed</div>${seg('autoNext', [[true, 'Go to the next row'], [false, 'Stay on the row']], pref('autoNext'))}</div>
      <div class="setrow"><div>Designators on the board</div>${seg('labelSize', [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']], pref('labelSize'))}</div>
      ${sw('labels', 'Show designators on all parts', 'Off: only the parts of the selected row are labelled.')}
      <div class="setrow"><div>Pin 1 marker <span class="pin1-dot"></span><small>A cyan dot on pin 1 of ICs, diodes, LEDs and other polarised parts, from the pad numbers (works even when the silkscreen dot was removed).</small></div>${seg('pin1', [['all', 'All parts'], ['row', 'Selected row'], ['off', 'Off']], pref('pin1'))}</div>
      ${sw('zoomToRow', 'Move the board to the selected row', 'When the row is off screen.')}
      ${sw('sideBySide', 'Show top and bottom side by side', 'Off: one big view of the side you are assembling.')}
      ${sw('showFab', 'Show the assembly layer (part outlines from Altium)')}
    </section>

    <section class="box"><h3>People <span class="faint">· shared</span></h3>
      <div class="people">${people || '<div class="faint">No people yet.</div>'}</div>
      <div class="field-row"><input id="sName" placeholder="Add a person"><input type="color" id="sColor" value="${COLORS[S.users.length % COLORS.length]}" style="flex:none"><button id="sAdd" style="flex:none">Add</button></div>
      <div class="hint">Untick “active” for people who left: their work stays in the archive.</div>
    </section>

    <section class="box"><h3>Rules for everyone <span class="faint">· shared</span></h3>
      <div class="setrow"><div>Placing a row assigned to someone else</div>${cseg('assignRule', [['allow', 'Allowed'], ['ask', 'Ask first'], ['block', 'Not allowed']])}</div>
      <div class="setrow"><div>Note when reporting a problem</div>${cseg('problemNote', [['optional', 'Optional'], ['required', 'Required']])}</div>
    </section>

    <section class="box"><h3>Database</h3>
      <div class="mono dim" style="word-break:break-all;font-size:12.5px">${esc(st.db_path)}${st.is_default ? ' <span class="faint">(default)</span>' : ''}</div>
      <div class="hint">To work together, put the database on a shared network folder and open the same file on every PC.
        Or put PlaceTrack.exe itself on the shared drive: it then keeps its DB folder right next to it.</div>
      <div class="field-row" style="flex-wrap:wrap"><button id="dbOpen">Open existing…</button><button id="dbNew">Create new…</button>
        ${st.is_default ? '' : '<button id="dbDef">Use the default</button>'}<button id="dbFolder">Show in Explorer</button></div>
    </section>

    <section class="box" id="bkBox"><h3>Backups</h3><div class="faint">Loading…</div></section>

    <section class="box"><h3>About</h3>
      <div class="kv"><span>Version</span><span>PlaceTrack ${esc(st.version)}</span>
        <span>Program</span><span class="mono">${esc(st.exe)}</span>
        <span>This PC's settings</span><span class="mono">${esc(st.settings_file)}</span>
        <span>Copyright</span><span>© 2026 Sina Heidari and Engineering Minds Munich GmbH</span></div>
      <button id="sLic" class="lic-card" title="Read the full license">
        <span class="lic-ico">📄</span>
        <span class="lic-txt"><b>License</b><small>Proprietary and confidential · owned jointly · no sale without both</small></span>
        <span class="lic-go">View ›</span>
      </button>
    </section>
  </div></div>`;

  $('#sBack').onclick = () => (S.back && S.back.project ? openProject(S.back.project) : S.back === 'home' ? showHome() : showFolders());
  $('#sMe').onclick = openWhoAmI;
  $('#sLic').onclick = showLicense;
  $$('.seg[data-pref]').forEach(g => $$('button', g).forEach(b => (b.onclick = async () => {
    const raw = b.dataset.v, v = raw === 'true' ? true : raw === 'false' ? false : raw;
    await setPref(g.dataset.pref, v); renderSettings();
  })));
  $$('.seg[data-conf]').forEach(g => $$('button', g).forEach(b => (b.onclick = async () => {
    await call('config_set', { values: { [g.dataset.conf]: b.dataset.v } }); await loadConfig(); renderSettings();
  })));
  $$('[data-sw]').forEach(c => (c.onchange = () => setPref(c.dataset.sw, c.checked)));
  $$('.person').forEach(row => {
    const id = +row.dataset.id;
    $$('[data-k]', row).forEach(inp => (inp.onchange = async () => {
      const k = inp.dataset.k;
      await call('user_update', { id, [k]: k === 'active' ? inp.checked : inp.value });
      await loadUsers(); S.me = user(S.settings.user) || null; renderMe();
    }));
  });
  const add = async () => { await call('user_add', { name: $('#sName').value, color: $('#sColor').value }); await loadUsers(); renderSettings(); };
  $('#sAdd').onclick = add;
  $('#sName').onkeydown = ev => { if (ev.key === 'Enter') add(); };
  const swDb = async kind => {
    const p = await call(kind);
    if (!p) return;
    toast('Database: ' + p, 'ok');
    setTimeout(() => location.reload(), 600);
  };
  $('#dbOpen').onclick = () => swDb('db_open');
  $('#dbNew').onclick = () => swDb('db_new');
  const dd = $('#dbDef'); if (dd) dd.onclick = () => swDb('db_default');
  $('#dbFolder').onclick = () => call('open_folder', { what: 'data' });
  renderBackups();
}

/** Settings → Backups: one a day, the newest 30 kept; restore puts the projects and PnP library back */
async function renderBackups() {
  const box = $('#bkBox'); if (!box) return;
  let b; try { b = await call('backups'); } catch { box.innerHTML = '<h3>Backups</h3><div class="faint">The database is not open.</div>'; return; }
  const when = n => { const m = n.match(/^(\d{4}-\d{2}-\d{2}) (\d{2})(\d{2})(\d{2})(.*)$/); return m ? `${fmtDate(m[1])} ${m[2]}:${m[3]}${m[5] ? ' ·' + esc(m[5]) : ''}` : esc(n); };
  const mb = x => (x / 1048576).toFixed(x < 10485760 ? 1 : 0) + ' MB';
  box.innerHTML = `<h3>Backups</h3>
    <div class="setrow"><div>Every day PlaceTrack keeps a copy of the projects, the PnP library and this PC's settings. The newest 30 are kept.
        <small>${b.list.length ? `Last backup: <b>${when(b.list[0].name)}</b> · ${b.list.length} backup${b.list.length > 1 ? 's' : ''}` : 'No backup yet.'} · <span class="mono">${esc(b.dir)}</span></small></div></div>
    <div class="field-row" style="flex-wrap:wrap"><button id="bkNow">Back up now</button><button id="bkRestore" ${b.list.length ? '' : 'disabled'}>Restore…</button><button id="bkFolder">Show in Explorer</button></div>`;
  $('#bkNow').onclick = async () => { const n = await call('backup_now'); toast('Backup made: ' + when(n), 'ok'); renderBackups(); };
  $('#bkFolder').onclick = () => call('open_folder', { what: 'backups' });
  $('#bkRestore').onclick = () => modal(`<h2>Restore a backup</h2>
      <div class="dim">The projects and the PnP library go back to the moment of the backup. Everything recorded after it is replaced, so PlaceTrack first saves the current state as a backup “before restore”. This PC's settings stay as they are.</div>
      <div class="bk-list">${b.list.map((x, k) => `<label class="bk-row"><input type="radio" name="bk" value="${k}" ${k ? '' : 'checked'}><span>${when(x.name)}</span><span class="faint">${mb(x.size)}</span></label>`).join('')}</div>
      <div class="modal-actions"><button data-close>Cancel</button><button class="danger" id="bkGo">Restore</button></div>`, (mbox, close) => {
    $('#bkGo', mbox).onclick = async () => {
      const x = b.list[+$('input[name=bk]:checked', mbox).value];
      if (!(await confirmBox('Restore this backup?', `Back to <b>${when(x.name)}</b>. Work done after it is replaced (it is saved as a backup first).`, 'Restore', true))) return;
      close();
      await call('backup_restore', { name: x.name });
      toast('Restored · reloading', 'ok');
      setTimeout(() => location.reload(), 700);
    };
  });
}

boot();

// ------------------------------------------------------------------ KIP-2 checklist (company form EMM-PRJ-KIP-2), one per assembly
const KIP2 = {
  name: 'KIP-2', phase: 'Before PCB placement',
  ecss: [
    'ECSS-Q-ST-70-38C – High-reliability soldering for surface-mount and through-hole connections',
    'ECSS-Q-ST-10-09C – Nonconformance control system',
    'ECSS-Q-ST-20C – Quality assurance',
    'ECSS-Q-ST-70-01C – Cleanliness and contamination control',
  ],
  objective: 'Ensure components, PCB, stencil, and assembly preparation are correct before starting solder paste application and component placement.',
  reflowClass: {
    2: { label: 'Class 2 · BB / Prototype', text: 'BB / Prototypes: Class 2 → Process validation and control, periodic logging.' },
    3: { label: 'Class 3 · EM', text: 'EM: Class 3 → Process validation plus documented, repeatable temperature profile logging with traceability for each relevant production run.' },
    4: { label: 'Class 4 · FM', text: 'FM: Class 4 → Process validation plus documented, repeatable temperature profile logging with traceability for each relevant production run.' },
  },
  sections: [
    { key: 'pre', title: 'KIP Checklist – Incoming Inspection', short: 'Before placement', items: [
      { id: '1', t: 'PCB incoming inspection', c: 'PCB free from mechanical damage, warpage, contamination, and meets order specification', e: 'Visual inspection record' },
      { id: '2', t: 'Stencil verification', c: 'Stencil matches PCB footprint design and is compatible with paste printer', e: 'Stencil inspection record' },
      { id: '3', t: 'Assembly kit readiness', c: 'All required components sorted in kitting boxes, labelled, and complete', e: 'Component checklist' },
      { id: 'ic', no: '', t: 'Check IC temperature limitations and recommended soldering times', c: 'From selected ICs the datasheets are to be checked for any temperature limitations and soldering times', e: 'Component datasheets, add remarks to PCB placement procedure' },
      { id: '4', t: 'PCB cleaning', c: 'PCB cleaned per ECSS-Q-ST-70-01 requirements prior to paste printing', e: 'Cleaning log' },
    ] },
    { key: 's1', side: 1, title: 'KIP Checklist – First-Side Assembly', short: 'First side', items: [
      { id: '5', t: 'First side: Solder paste printing', c: 'Paste applied with correct stencil, printer settings, and alignment', e: 'Printing log and high-resolution microscope photo. Share with QA/PA' },
      { id: 'p1', no: '5a', t: 'First side: PnP placement check', c: 'Parts placed by the pick-and-place machine checked (position, orientation, value, none missing) before manual placement starts', e: 'Visual inspection, PnP program / feeder list', pnp: true },
      { id: '6', t: 'First side: SMD placement', c: 'All SMDs on first side placed according to placement plan', e: 'Placement log', auto: 'place' },
      { id: '7', t: 'KIP: Component verification on first side', c: 'Orientation, value, and DNP parts verified against BOM and placement drawing', e: 'Annotated microscope photo to be shared with PA/QA', kip: true },
      { id: '8', t: 'First side: Reflow', c: 'Profile logging', e: 'Reflow log', reflow: true },
      { id: '9', t: 'First side: Cleaning after reflow', c: 'Flux residues removed per ECSS-Q-ST-70-01', e: 'Cleaning log' },
    ] },
    { key: 's2', side: 2, title: 'KIP Checklist – Second-Side Assembly', short: 'Second side', items: [
      { id: '10', t: 'PCB second-side cleaning', c: 'First side cleaned and dried before paste printing on second side', e: 'Cleaning log' },
      { id: '11', t: 'Second side: Solder paste printing', c: 'Paste applied with correct stencil and alignment', e: 'Printing log and high-resolution microscope photo. Share with QA/PA' },
      { id: 'p2', no: '11a', t: 'Second side: PnP placement check', c: 'Parts placed by the pick-and-place machine checked (position, orientation, value, none missing) before manual placement starts', e: 'Visual inspection, PnP program / feeder list', pnp: true },
      { id: '12', t: 'Second side: SMD placement', c: 'All SMDs on second side placed according to placement plan', e: 'Placement log', auto: 'place' },
      { id: '13', t: 'KIP: Component verification of second side', c: 'Orientation, value, and DNP parts verified against BOM and placement drawing', e: 'Annotated microscope photo', kip: true },
      { id: '14', t: 'Second side: Reflow', c: 'Profile logging', e: 'Reflow log', reflow: true },
      { id: '15', t: 'Final cleaning', c: 'Entire assembly cleaned according to ECSS-Q-ST-70-01. EMM practise is to use "Kontakt LR Leiterplattenreiniger".', e: 'Cleaning log', always: true },
    ] },
  ],
  note: 'Please take pictures of PCB front and back side! Highlight critical soldering points. Save pictures in project folder or insert into this sheet and print pdf.',
};
KIP2.sections.forEach(sec => sec.items.forEach(it => (it.sec = sec)));
const KIP_ITEMS = KIP2.sections.flatMap(sec => sec.items);

/** EMM-<project>-KIP-2-<board>, e.g. EMM-ADA-KIP-2-AT-C-S-LV */
function kipRef(p) {
  const F = folderOf(p.folder_id);
  let board = (p.board_name || p.name || '').trim();
  if (F && board.toLowerCase().startsWith(F.name.toLowerCase())) board = board.slice(F.name.length).trim();
  const clean = s => s.replace(/[\s_]+/g, '-').replace(/^-+|-+$/g, '');
  return `EMM-${clean(F ? F.name : 'PRJ')}-KIP-2-${clean(board) || 'XX'}`;
}

/** everything the checklist and the report need for one assembly */
async function kipContext(pid, boardId) {
  const P = S.P && S.P.project.id === pid ? S.P : indexProject(await call('project', { id: pid }));
  if (!S.folders.length) S.folders = await call('folders');
  const [all, rows] = await Promise.all([call('report', { project_id: pid }), call('kip', { board_id: boardId })]);
  const board = P.boards.find(b => b.id === boardId) || P.boards[0];
  const K = new Map(rows.map(r => [r.item, r]));
  const fit = new Map(P.fitLines.flatMap(l => l.fit.map(p => [p.id, p])));
  const placed = all.filter(r => r.board_id === board.id && r.status === 'placed' && fit.has(r.part_id));
  // which side came first: the one placed first; otherwise the side with parts (top first)
  const firstTs = s => placed.filter(r => (fit.get(r.part_id).side === 1 ? 1 : 0) === s).map(r => r.ts).sort()[0];
  const has = [P.sideCount[0] > 0, P.sideCount[1] > 0];
  let first = has[0] ? 0 : 1;
  const f0 = (K.get('_first') || {}).answer;
  if (has[0] && has[1]) { if (f0 === '0' || f0 === '1') first = +f0; else { const t0 = firstTs(0), t1 = firstTs(1); if (t1 && (!t0 || t1 < t0)) first = 1; } }
  const sides = { 1: first, 2: has[0] && has[1] ? 1 - first : null };
  const sideLog = s => {
    const rs = placed.filter(r => (fit.get(r.part_id).side === 1 ? 1 : 0) === s);
    const per = new Map(); for (const r of rs) { const k = placedBy(r, P); per.set(k, (per.get(k) || 0) + 1); }
    return { n: rs.length, total: P.sideCount[s], last: rs.map(r => r.ts).sort().pop(), people: [...per.entries()].sort((a, b) => b[1] - a[1]) };
  };
  const lastTs = placed.map(r => r.ts).sort().pop() || '';
  const assembled = (P.project.state === 'done' && P.project.finished ? P.project.finished : lastTs).slice(0, 10);
  return { P, p: P.project, board, K, sides, sideLog, assembled, ref: (K.get('_ref') || {}).answer || kipRef(P.project) };
}
const kipNA = (ctx, it) => (it.sec.side === 2 && ctx.sides[2] === null && !it.always) || (it.pnp && ctx.p.mode !== 'pnp');
const kipSideName = (ctx, n) => (ctx.sides[n] === null ? '' : SIDE[ctx.sides[n]]);
function kipPlaceText(ctx, it) {
  const s = ctx.sides[it.sec.side]; if (s === null || s === undefined) return '';
  const g = ctx.sideLog(s);
  const who = g.people.map(([u, n]) => `${u === 'pnp' ? 'PnP machine' : whoOf(u).name} ${n}`).join(', ');
  return `${SIDE[s]}: ${g.n}/${g.total} parts placed${who ? ' · ' + who : ''}${g.last ? ' · last ' + fmtTime(g.last) : ''}`;
}

async function renderKip(body) {
  // redrawing after an answer keeps the page where it was
  const old = $('.kip', body), keep = old ? old.scrollTop : 0;
  if (!old) body.innerHTML = `<div class="pad"><div class="faint">Loading…</div></div>`;
  const pid = S.P.project.id, bid = S.boardId;
  const ctx = await kipContext(pid, bid);
  if (S.tab !== 'kip' || S.boardId !== bid) return;
  const { K, p } = ctx;
  const val = k => (K.get(k) || {}).answer || '';
  const need = KIP_ITEMS.filter(it => !kipNA(ctx, it));
  const done = need.filter(it => val(it.id)).length, nos = need.filter(it => val(it.id) === 'no');
  const bm = snModel(ctx.board, p);
  const cls = val('_class') || MODEL_CLASS[bm] || '2';
  const item = it => {
    const k = K.get(it.id) || {}, a = k.answer || '', na = kipNA(ctx, it);
    const by = k.ts && a ? `${esc((user(k.user_id) || { name: '' }).name)} · ${fmtTime(k.ts)}` : '';
    return `<div class="kitem ${na ? 'na' : a}" data-item="${it.id}">
      <div class="kno">${esc(it.no ?? it.id)}</div>
      <div class="ktxt"><b>${esc(it.t)}</b><div class="dim">${esc(it.c)}${it.reflow ? ` · <span class="kcls">${esc((KIP2.reflowClass[cls] || KIP2.reflowClass[2]).text)}</span>` : ''}</div>
        <div class="faint">Evidence: ${esc(it.e)}</div>
        ${it.auto === 'place' && !na ? `<div class="kauto">📋 ${esc(kipPlaceText(ctx, it))}</div>` : ''}</div>
      <div class="kans">${na ? '<span class="faint">not needed</span>' : `<div class="seg yn"><button data-a="yes" class="${a === 'yes' ? 'on' : ''}">✓ Yes</button><button data-a="no" class="${a === 'no' ? 'on' : ''}">✗ No</button></div>`}
        <div class="kby faint">${by}</div></div>
      ${a === 'no' && !na ? `<textarea class="knote" rows="2" placeholder="Why not? This goes into the report as an action item.">${esc(k.note || '')}</textarea>` : ''}
    </div>`;
  };
  body.innerHTML = `<div class="kip">
    <div class="box kip-head">
      <div class="kh-top"><div><h2>KIP-2 checklist <span class="faint">· ${esc(ctx.board.serial)}</span></h2>
        <div class="dim">${KIP2.objective}</div></div><div class="spacer"></div>
        <div class="kprog"><b>${done}/${need.length}</b> answered${nos.length ? ` · <span class="bad">${nos.length} No</span>` : ''}<div class="bar"><div style="width:${need.length ? Math.round(100 * done / need.length) : 0}%"></div></div></div>
        <button class="primary big" id="kPdf">📄 Generate report (PDF)</button></div>
      <div class="field-row"><div class="field" style="flex:2"><label>Ref.</label><input id="kRef" value="${esc(ctx.ref)}"></div>
        <div class="field"><label>Reflow profile logging${bm ? ` <span class="faint">· ${esc(ctx.board.serial)} is ${esc(bm)}</span>` : ''}</label><div class="seg" id="kCls">${Object.entries(KIP2.reflowClass).map(([k, c]) => `<button data-c="${k}" class="${cls === k ? 'on' : ''}">${esc(c.label)}</button>`).join('')}</div></div></div>
    </div>
    ${KIP2.sections.map(sec => `<div class="box ksec"><h3>${esc(sec.title)}${sec.side ? ` <span class="kside">${ctx.sides[sec.side] === null ? 'one-sided board: only final cleaning' : kipSideName(ctx, sec.side)}</span>` : ''}</h3>
      ${sec.items.map(item).join('')}</div>`).join('')}
    <div class="box"><h3>Action items <span class="faint">· every “No” becomes one</span></h3>
      ${nos.length ? `<table class="ktable"><thead><tr><th>ID</th><th>Description</th><th>Responsible</th><th>Due date</th></tr></thead><tbody>
        ${nos.map(it => `<tr><td>${esc(it.no ?? it.id) || 'IC'}</td><td>${esc(it.t)}${(K.get(it.id) || {}).note ? ': ' + esc(K.get(it.id).note) : ''}</td>
          <td><input data-meta="_ai_${it.id}_resp" value="${esc(val('_ai_' + it.id + '_resp'))}"></td><td><input type="date" data-meta="_ai_${it.id}_due" value="${esc(val('_ai_' + it.id + '_due'))}"></td></tr>`).join('')}</tbody></table>`
        : '<div class="faint">None.</div>'}</div>
    <div class="grid2">
      <div class="box"><h3>Conclusion</h3><textarea data-meta="_conclusion" rows="4" placeholder="e.g. Board assembled and inspected, no open points.">${esc(val('_conclusion'))}</textarea></div>
      <div class="box"><h3>Approval signatures <span class="faint">· signed by hand on the printout</span></h3>
        ${[['_prepared', 'Prepared by', val('_prepared') || (S.me ? S.me.name : '')], ['_pm', 'Project Manager', val('_pm')], ['_pa', 'Product Assurance', val('_pa')]].map(([k, l, v]) =>
          `<div class="field-row"><div class="field" style="flex:2"><label>${l}</label><input data-meta="${k}" value="${esc(v)}"></div>
            <div class="field"><label>Date</label><input type="date" data-meta="${k}_date" value="${esc(val(k + '_date') || ctx.assembled)}"></div></div>`).join('')}
        <div class="faint">The date starts as the assembly date${ctx.assembled ? ` (${esc(fmtDate(ctx.assembled))})` : ''}.</div></div>
    </div>
    <div class="hint">⚠ ${esc(KIP2.note)}</div>
  </div>`;
  if (keep) $('.kip', body).scrollTop = keep;

  const set = (item, answer, note = '') => call('kip_set', { board_id: bid, item, answer, note });
  $$('.kitem[data-item]', body).forEach(row => {
    const id = row.dataset.item;
    $$('[data-a]', row).forEach(b => (b.onclick = async () => {
      const cur = (K.get(id) || {}).answer || '';
      const a = cur === b.dataset.a ? '' : b.dataset.a;
      await set(id, a, a === 'no' ? (K.get(id) || {}).note || '' : '');
      await renderKip(body);
      if (a === 'no') { const t = $(`.kitem[data-item="${id}"] .knote`, body); if (t) t.focus(); }
    }));
    const t = $('.knote', row);
    if (t) { let tm; t.oninput = () => { clearTimeout(tm); tm = setTimeout(() => set(id, 'no', t.value), 400); }; t.onblur = () => { clearTimeout(tm); set(id, 'no', t.value).then(() => renderKip(body)); }; }
  });
  $$('[data-meta]', body).forEach(el => (el.onchange = () => set(el.dataset.meta, el.value)));
  $('#kRef', body).onchange = ev => set('_ref', ev.target.value.trim() === kipRef(p) ? '' : ev.target.value.trim());
  $$('[data-c]', body).forEach(b => (b.onclick = async () => { await set('_class', b.dataset.c); renderKip(body); }));
  $('#kPdf', body).onclick = () => kipReport(pid, bid);
  updateKipBtn();
}

/** the filled-in form as a printable page */
function kipReportHtml(ctx) {
  const { K, p, P, board } = ctx;
  const val = k => (K.get(k) || {}).answer || '';
  const cls = val('_class') || MODEL_CLASS[snModel(board, p)] || '2';
  const sdate = k => esc(fmtDate(val(k + '_date') || ctx.assembled));
  const F = folderOf(p.folder_id);
  const nos = KIP_ITEMS.filter(it => !kipNA(ctx, it) && val(it.id) === 'no');
  const res = it => {
    if (kipNA(ctx, it)) return '<span class="r-na">N/A</span>';
    const a = val(it.id);
    return a === 'yes' ? '<span class="r-yes">☑ Yes</span>&nbsp; ☐ No' : a === 'no' ? '☐ Yes&nbsp; <span class="r-no">☑ No</span>' : '☐ Yes&nbsp; ☐ No';
  };
  const remark = it => {
    const k = K.get(it.id) || {}, bits = [esc(it.e)];
    if (it.auto === 'place' && !kipNA(ctx, it)) bits.push(`<i>${esc(kipPlaceText(ctx, it))}</i>`);
    if (k.answer === 'no' && k.note) bits.push(`<b>Not OK:</b> ${esc(k.note)}`);
    if (k.answer && k.ts) bits.push(`<span class="by">${esc((user(k.user_id) || { name: '' }).name)}, ${esc(fmtTime(k.ts))}</span>`);
    return bits.join('<br>');
  };
  // who placed what on this assembly
  const people = [0, 1].flatMap(s => P.sideCount[s] ? [[s, ctx.sideLog(s)]] : []);
  return `<div class="rp">
    <table class="rp-head">
      <tr><th>Ref.:</th><td><b>${esc(ctx.ref)}</b></td></tr>
      <tr><th>Phase:</th><td>${esc(KIP2.phase)}</td></tr>
      <tr><th>ECSS Ref.:</th><td>${KIP2.ecss.map(esc).join('<br>')}</td></tr>
      <tr><th>Objective:</th><td>${esc(KIP2.objective)}</td></tr>
    </table>
    <table class="rp-info"><tr>
      <td><span>Project</span>${esc(F ? F.name : '—')}</td><td><span>Board</span>${esc(p.board_name || p.name)}</td>
      <td><span>Version</span>${esc(p.revision || '—')}</td><td><span>Model</span>${esc(snModel(board, p) || '—')}</td><td><span>Assembly</span>${esc(board.serial)}</td>
      <td><span>Assembled</span>${ctx.assembled ? esc(fmtDate(ctx.assembled)) : '—'}</td><td><span>Report</span>${esc(fmtDate(new Date().toISOString()))}</td></tr>
      <tr><td colspan="7"><span>Placement</span>${people.map(([s, g]) => `${SIDE[s]} ${g.n}/${g.total}: ${g.people.map(([u, n]) => `${esc(u === 'pnp' ? 'PnP machine' : whoOf(u).name)} ${n}`).join(', ') || '—'}`).join(' &nbsp;·&nbsp; ')}
        &nbsp;·&nbsp; BOM rows ${P.lines.length} · ${esc(fileName(p.bom_file) || '')}</td></tr></table>
    ${KIP2.sections.map(sec => `<h3>📝 ${esc(sec.title)}${sec.side && ctx.sides[sec.side] !== null ? ` <small>(${kipSideName(ctx, sec.side)})</small>` : ''}</h3>
      <table class="rp-tab"><thead><tr><th class="c-no">No.</th><th class="c-it">Inspection Item</th><th class="c-cr">Acceptance Criteria</th><th class="c-res">Result</th><th class="c-ev">Evidence / Remarks</th><th class="c-ai">AI</th></tr></thead><tbody>
      ${sec.items.map(it => `<tr class="${kipNA(ctx, it) ? 'na' : val(it.id)}"><td class="c-no">${esc(it.no ?? it.id)}</td><td class="c-it">${esc(it.t)}</td>
        <td class="c-cr">${esc(it.c)}${it.reflow ? `:<br>${esc((KIP2.reflowClass[cls] || KIP2.reflowClass[2]).text)}` : ''}</td><td class="c-res">${res(it)}</td><td class="c-ev">${remark(it)}${photoRefs(ctx, it.id)}</td>
        <td class="c-ai">${val(it.id) === 'no' && !kipNA(ctx, it) ? '●' : ''}</td></tr>`).join('')}</tbody></table>`).join('')}
    <h3>Action Items</h3>
    <table class="rp-tab"><thead><tr><th class="c-no">ID</th><th>Description</th><th style="width:22%">Responsible</th><th style="width:14%">Due Date</th></tr></thead><tbody>
      ${nos.length ? nos.map(it => `<tr><td class="c-no">${esc(it.no ?? it.id) || 'IC'}</td><td>${esc(it.t)}${(K.get(it.id) || {}).note ? ': ' + esc(K.get(it.id).note) : ''}</td><td>${esc(val('_ai_' + it.id + '_resp'))}</td><td>${esc(fmtDate(val('_ai_' + it.id + '_due')))}</td></tr>`).join('')
        : '<tr><td class="c-no">—</td><td>None</td><td></td><td></td></tr>'}</tbody></table>
    <h3>Conclusion</h3><div class="rp-box">${esc(val('_conclusion')).replace(/\n/g, '<br>') || '&nbsp;'}</div>
    <h3>Approval Signatures</h3>
    <table class="rp-tab rp-sign"><thead><tr><th style="width:24%"></th><th style="width:28%">Name</th><th style="width:16%">Date</th><th>Signature</th></tr></thead><tbody>
      <tr><td>Prepared By:</td><td>${esc(val('_prepared') || (S.me ? S.me.name : ''))}</td><td>${sdate('_prepared')}</td><td></td></tr>
      <tr><td>Project Manager:</td><td>${esc(val('_pm'))}</td><td>${sdate('_pm')}</td><td></td></tr>
      <tr><td>Product Assurance:</td><td>${esc(val('_pa'))}</td><td>${sdate('_pa')}</td><td></td></tr></tbody></table>
    <div class="rp-note">Note: ${esc(KIP2.note)}</div>
    ${reportPhotosHtml(ctx)}
    <div class="rp-foot">Generated by PlaceTrack ${esc((S.settings || {}).version || '')} · ${esc(new Date().toLocaleString())}</div>
  </div>`;
}

/** delete a board with everything recorded on it, after asking */
async function deleteBoard(p) {
  const what = `“${esc(pTitle(p))}${p.revision ? ' ' + esc(p.revision) : ''}”`;
  const extra = p.state === 'done' ? ' It is <b>assembled</b>: its archive (who placed what, KIP-2 answers) goes too — generate the report first if you need it.' : '';
  if (!(await confirmBox('Delete this board?', `${what} and all its assembly records will be removed for everyone.${extra} This cannot be undone.`, 'Delete board', true))) return;
  await call('project_delete', { id: p.id });
  toast('Board deleted', 'ok');
  S.homeSel = null; showHome(false, p.folder_id || 0);
}

// ------------------------------------------------------------------ photos for the KIP-2 report (kept per S/N)
const PHOTO_ITEMS = () => KIP_ITEMS.filter(it => !/^_/.test(it.id));
function photoRefs(ctx, item) {
  const n = (ctx.photos || []).map((ph, k) => (ph.item === item ? k + 1 : 0)).filter(Boolean);
  return n.length ? `<div class="by">📷 Photo ${n.join(', ')} (see Photos)</div>` : '';
}
function reportPhotosHtml(ctx) {
  const ph = ctx.photos || [];
  if (!ph.length) return '';
  const label = id => { const it = KIP_ITEMS.find(x => x.id === id); return it ? `Item ${esc(it.no ?? it.id) || 'IC'} · ${esc(it.t)}` : 'General'; };
  return `<h3 class="rp-ph-h">Photos</h3><div class="rp-photos">${ph.map((p, k) => `<figure class="rp-ph"><img src="${p.data}">
      <figcaption><b>Photo ${k + 1}</b> · ${label(p.item)}${p.caption ? `<br>${esc(p.caption)}` : ''}</figcaption></figure>`).join('')}</div>`;
}

/** before the report: add or check the photos of this S/N. Resolves to the photos (with data) or null = cancelled */
function reportPhotos(ctx) {
  const bid = ctx.board.id;
  return new Promise(resolve => {
    let done = false, list = [];
    const dropWas = S.drop;
    const finish = v => { if (done) return; done = true; S.drop = dropWas; resolve(v); };
    const items = PHOTO_ITEMS().filter(it => !kipNA(ctx, it));
    const close = modal(`<h2>Photos for the report · ${esc(ctx.board.serial)}</h2>
      <div class="dim">Microscope photos and others go at the end of the KIP-2 report, with a caption and the item they belong to. They are kept with this S/N for the next report.</div>
      <div class="ph-grid" id="phGrid"></div>
      <div class="ph-drop" id="phDrop">📷 <b>Add photos…</b> <span class="faint">or drop pictures here (jpg, png)</span></div>
      <div class="modal-actions"><button id="phCancel">Cancel</button><div class="spacer"></div><button class="primary" id="phGo">Generate report ▶</button></div>`,
    async (box, closeIt) => {
      const paint = async () => {
        list = await call('photos', { board_id: bid });
        $('#phGo', box).textContent = list.length ? `Generate report with ${list.length} photo${list.length > 1 ? 's' : ''} ▶` : 'Generate report without photos ▶';
        $('#phGrid', box).innerHTML = list.map((p, k) => `<div class="ph-card" data-id="${p.id}">
            <div class="ph-img"><span class="faint">…</span></div>
            <div class="ph-meta"><b>Photo ${k + 1}</b>
              <select data-item><option value="">General</option>${items.map(it => `<option value="${it.id}" ${p.item === it.id ? 'selected' : ''}>${esc(it.no ?? it.id) || 'IC'} · ${esc(it.t)}</option>`).join('')}</select>
              <input data-cap placeholder="Caption, e.g. paste print top, U1000" value="${esc(p.caption)}"></div>
            <button class="ghost danger ph-x" title="Remove from the report">✕</button></div>`).join('');
        $$('.ph-card', box).forEach(el => {
          const id = +el.dataset.id;
          const save = () => call('photo_update', { id, caption: $('[data-cap]', el).value.trim(), item: $('[data-item]', el).value });
          $('[data-cap]', el).onchange = save; $('[data-item]', el).onchange = save;
          $('.ph-x', el).onclick = async () => { await call('photo_delete', { id }); paint(); };
          call('photo_data', { id }).then(src => { const d = $('.ph-img', el); if (d) d.innerHTML = `<img src="${src}">`; }).catch(() => {});
        });
      };
      const add = async paths => {
        let n = 0;
        for (const path of paths) { try { await call('photo_add', { board_id: bid, path, caption: '', item: '' }); n++; } catch { } }
        if (n) await paint();
      };
      const dz = $('#phDrop', box);
      dz.onclick = async () => { const ps = await call('pick_files', { title: 'Photos for the KIP-2 report' }); if (ps && ps.length) add(ps); };
      S.drop = {
        over: () => dz.classList.add('over'), leave: () => dz.classList.remove('over'),
        drop: paths => { dz.classList.remove('over'); add(paths); },
      };
      $('#phCancel', box).onclick = () => { closeIt(); finish(null); };
      $('#phGo', box).onclick = async () => {
        const go = $('#phGo', box); go.disabled = true; go.textContent = 'Preparing…';
        const out = [];
        for (const p of list) { try { out.push({ ...p, caption: $(`.ph-card[data-id="${p.id}"] [data-cap]`, box).value.trim(), item: $(`.ph-card[data-id="${p.id}"] [data-item]`, box).value, data: await call('photo_data', { id: p.id }) }); } catch { } }
        closeIt(); finish(out);
      };
      paint();
    }, true);
    const m = $('#modal');
    const obs = new MutationObserver(() => { if (m.classList.contains('hidden')) { obs.disconnect(); finish(null); } });
    obs.observe(m, { attributes: true, attributeFilter: ['class'] });
  });
}

/** ask where (Desktop first), then print the filled-in form to PDF */
async function kipReport(pid, boardId) {
  const ctx = await kipContext(pid, boardId);
  const photos = await reportPhotos(ctx);
  if (!photos) return;
  ctx.photos = photos;
  const name = ctx.ref + (ctx.P.boards.length > 1 ? '_' + ctx.board.serial.replace(/\s+/g, '-') : '');
  const path = await call('report_path', { name });
  if (!path) return;
  let root = $('#printRoot');
  if (!root) { root = document.createElement('div'); root.id = 'printRoot'; document.body.appendChild(root); }
  root.innerHTML = kipReportHtml(ctx);
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  try {
    await window.__TAURI_INTERNALS__.invoke('print_pdf', { path });
    toast(`Report saved: ${fileName(path)}`, 'ok', { label: 'Show', run: () => call('reveal', { path }) });
  } catch (err) { toast(String(err), 'err'); }
  finally { root.innerHTML = ''; }
}
