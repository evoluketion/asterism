// Continuing a pane's work on another PC: the ☁ in the toolbar and on each pane, the prompt that
// covers a pane when another PC has newer work, and the sync window.

const BUSY = new Set(['working', 'permission', 'question']);
const HOLDING = new Set(['newer', 'conflict']);
const LABEL = {
  synced: 'Saved to the sync server', saving: 'Saving…', checking: 'Checking for newer work…',
  offline: 'Saved on this PC only. It will be sent when the server is back',
  newer: 'Another PC has newer work', conflict: 'Changed on both PCs', empty: 'Nothing to save until the first message',
  blocked: 'Can\'t save right now', error: 'Could not sync', unsupported: 'Can\'t be synced', off: 'Not synced',
};
const TONE = { synced: 'good', newer: 'warn', conflict: 'warn', offline: 'dim', off: 'dim', empty: 'dim', blocked: 'bad', error: 'bad', unsupported: 'dim' };

const plural = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
function when(at) {
  if (!at) return '';
  const min = Math.round((Date.now() - at) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function createSync({ S, api, $, esc, toast, newPane, createProject, showPopover, hidePopover, flushSession, shortPath, oneLine }) {
  let state = { on: false, folders: [], memory: [], server: null, error: null };
  let resolving = false;
  let announced = new Set();
  let modalOpen = null;   // redraws the sync window while it is open

  /** Calls main, showing a failure as a toast. Resolves null when it failed. */
  async function call(name, ...args) {
    const r = await api.sync[name](...args);
    if (r.projects) S.projects = r.projects;
    if (r.error) { toast(r.error); return null; }
    return { value: r.value };
  }

  const folderOf = view => state.folders.find(f => f.sessions?.includes(view.status.sessionId)) || null;
  const viewsIn = folder => [...S.panes.values()].filter(v => v.status.kind === 'claude' && folder.sessions?.includes(v.status.sessionId));
  const folderLabel = f => (f.rel === '.' ? shortPath(f.path) : f.rel || shortPath(f.path));

  function paneState(view) {
    if (view.syncOff) return { state: 'off' };
    const f = folderOf(view);
    if (state.checking) return { ...f, state: 'checking' };
    if (!f) return { state: state.busy ? 'saving' : 'empty' };
    return state.busy && !HOLDING.has(f.state) ? { ...f, state: 'saving' } : f;
  }

  function tip(s) {
    const detail = s.message || (state.error && s.state === 'offline' ? state.error.message : '') || (s.savedAt && s.state === 'synced' ? when(s.savedAt) : '');
    return `${LABEL[s.state]}${detail ? ` · ${detail}` : ''}`;
  }

  // ---------- Panes ----------

  function updatePane(view) {
    const b = view.bar.querySelector('.sync');
    if (!b) return;
    const show = state.on && view.status.kind === 'claude';
    b.classList.toggle('hidden', !show);
    const s = show ? paneState(view) : null;
    if (show) {
      b.textContent = s.state === 'saving' || s.state === 'checking' ? '☁…' : '☁';
      b.dataset.tone = TONE[s.state] || '';
      b.title = tip(s);
    }
    hold(view, s && (s.state === 'checking' || HOLDING.has(s.state)) ? s : null);
  }

  /** Covers the terminal until a version is chosen. Main drops the pane's input for as long. */
  function hold(view, s) {
    const key = s && JSON.stringify([s.state, s.remote?.oid, s.local, resolving]);
    if (view.holdKey === key) return;
    view.holdKey = key;
    view.el.querySelector('.pane-hold')?.remove();
    if (!s) return;
    const box = document.createElement('div');
    box.className = 'pane-hold';
    const card = document.createElement('div');
    card.className = 'sync-card';
    if (s.state === 'checking') card.innerHTML = '<b>Checking for newer work…</b>';
    else choice(card, s);
    box.append(card);
    view.el.append(box);
  }

  function side(title, v) {
    const what = [v.commits ? plural(v.commits, 'commit') : '', `${plural(v.files, 'file')} changed`].filter(Boolean).join(', ');
    return `<div class="sync-side"><b>${esc(title)}</b> <span class="muted">${esc([when(v.at), v.branch ? `⎇ ${v.branch}` : ''].filter(Boolean).join(' · '))}</span>
      <div>${esc(what)}</div>${v.prompt ? `<div class="muted" title="${esc(v.prompt)}">“${esc(oneLine(v.prompt, 90))}”</div>` : ''}</div>`;
  }

  /** Fills `el` with both versions of a folder and the buttons to pick one. */
  function choice(el, f) {
    const pc = f.remote.pc;
    const clash = f.state === 'conflict';
    const setUp = !f.local;
    el.innerHTML = `
      <b>${clash ? `This work changed here and on ${esc(pc)}` : `${esc(pc)} has ${setUp || !f.sessions.length ? 'work to continue' : 'newer work'}`}</b>
      ${clash ? side(`This PC (${state.pc})`, f.local) : ''}${side(pc, f.remote)}
      <div class="sync-actions">
        <button class="primary" data-choice="remote">${clash ? `Use ${esc(pc)}` : f.sessions.length ? 'Update' : 'Continue here'}</button>
        ${setUp ? '' : `<button data-choice="local">Use this PC</button><button data-choice="both" title="Opens ${esc(pc)}'s version in a new worktree, with its own pane">Keep both</button>`}
      </div>
      ${clash ? '<span class="muted">The version you don\'t pick stays in the sync history.</span>' : ''}`;
    for (const b of el.querySelectorAll('[data-choice]')) {
      b.disabled = resolving;
      b.onclick = () => resolve(f, b.dataset.choice);
    }
  }

  async function resolve(f, choice) {
    const busy = choice === 'remote' ? viewsIn(f).filter(v => BUSY.has(v.status.state)) : [];
    if (busy.length && !confirm(`${plural(busy.length, 'pane')} still busy here. Switching to ${f.remote.pc}'s version stops ${busy.length === 1 ? 'it' : 'them'}. Continue?`)) return;
    await openPanes(() => call('resolve', state.project, f.rel, choice, f.remote.oid));
  }

  /** Runs a change that stops and returns panes, then opens the ones it gives back. */
  async function openPanes(change) {
    if (resolving) return;
    resolving = true;
    flushSession();
    refresh();
    try {
      const res = await change();
      if (!res) return;
      for (const { replace, ...o } of res.value.open) await newPane({ ...o, ...(replace && S.panes.has(replace) ? { replace } : {}) });
      flushSession();
      if (res.value.open.length) call('now');
      if (res.value.error) toast(res.value.error);
      else if (res.value.folder) toast(`The other version is in ${shortPath(res.value.folder)}, on branch ${res.value.branch}`, { info: true });
    } finally {
      resolving = false;
      refresh();
    }
  }

  function panePopover(view) {
    const r = view.bar.querySelector('.sync').getBoundingClientRect();
    const f = folderOf(view);
    showPopover(r.right - 320, r.bottom + 6, pop => {
      pop.innerHTML = `
        <h3>Sync</h3>
        <span class="muted">${esc(tip(paneState(view)))}</span>
        <label class="check"><input type="checkbox" id="sy-on" ${view.syncOff ? '' : 'checked'}> Sync this pane</label>
        <span class="muted">Off keeps its conversation on this PC. Other synced panes in this folder still save the code.</span>
        <div class="actions"><button id="sy-history" ${f?.rel ? '' : 'disabled'}>History…</button><button id="sy-now" class="primary">Save now</button></div>`;
      pop.querySelector('#sy-on').onchange = e => { view.syncOff = !e.target.checked; updatePane(view); flushSession(); call('now'); };
      pop.querySelector('#sy-now').onclick = () => { hidePopover(); flushSession(); call('now'); };
      pop.querySelector('#sy-history').onclick = () => { hidePopover(); historyModal(f); };
    });
  }

  // ---------- Claude's memory ----------

  const notesToPick = () => state.memory.flatMap(m => m.asking.map(a => ({ ...a, repo: m.repo })));

  function memoryHtml() {
    const total = state.memory.reduce((n, m) => n + m.notes, 0);
    const bad = state.memory.find(m => m.message);
    if (!total && !bad) return '';
    const asks = notesToPick();
    const status = bad ? `Could not sync: ${bad.message}` : asks.length ? `${plural(asks.length, 'note')} changed on both PCs` : plural(total, 'note');
    return `<div class="done-row"><div class="done-head"><b>Claude's memory</b><span class="spacer"></span><span class="sync-state" data-tone="${bad ? 'bad' : asks.length ? 'warn' : 'good'}">${esc(status)}</span></div>
      ${asks.map((a, i) => `<div class="sync-choice"><b>${esc(a.note)}</b>
        <div class="sync-notes"><div class="sync-side"><b>This PC (${esc(state.pc)})</b><pre>${esc(a.mine)}</pre></div><div class="sync-side"><b>${esc(a.pc)}</b><pre>${esc(a.theirs)}</pre></div></div>
        <div class="sync-actions"><button data-note="${i}" data-pick="local">Use this PC</button><button data-note="${i}" data-pick="remote">Use ${esc(a.pc)}</button></div></div>`).join('')}</div>`;
  }

  // ---------- Windows ----------

  function openModal(draw) {
    $('#modal-backdrop').classList.remove('hidden');
    modalOpen = draw;
    return draw();
  }
  const closeModal = () => { modalOpen = null; $('#modal-backdrop').classList.add('hidden'); };
  const isOpen = () => !!modalOpen && !$('#modal-backdrop').classList.contains('hidden') && !!$('#modal .sync-modal');

  async function historyModal(f) {
    const project = state.project;
    const res = await call('history', project, f.rel);
    if (!res) return;
    const m = $('#modal');
    const list = res.value;
    modalOpen = null;
    m.innerHTML = `
      <h2>Sync history · ${esc(folderLabel(f))}</h2>
      <div class="completed">${list.length ? list.map((h, i) => `<div class="done-row"><div class="done-head"><b>${esc(h.pc)}</b>
        <span class="muted">${esc([h.branch ? `⎇ ${h.branch}` : '', h.prompt ? `“${oneLine(h.prompt, 60)}”` : ''].filter(Boolean).join(' · '))}</span><span class="spacer"></span>
        <span class="done-time">${h.kept ? 'not picked · ' : ''}${esc(when(h.at))}</span>
        <button data-i="${i}" ${h.current ? 'disabled' : ''}>${h.current ? 'Latest' : 'Restore'}</button></div></div>`).join('') : '<span class="muted">No save points yet.</span>'}</div>
      <span class="muted">Restoring puts that version's code and conversations back. What you have now is saved first.</span>
      <div class="actions"><button id="sy-close">Close</button></div>`;
    $('#modal-backdrop').classList.remove('hidden');
    m.querySelector('#sy-close').onclick = closeModal;
    m.querySelectorAll('[data-i]').forEach(b => {
      b.onclick = () => {
        if (viewsIn(f).some(v => BUSY.has(v.status.state)) && !confirm('Restoring stops the busy panes in this folder. Continue?')) return;
        closeModal();
        openPanes(() => call('restore', project, f.rel, list[b.dataset.i].oid));
      };
    });
  }

  function modal() {
    let editing = !state.server;
    let machines = null;
    let pcName = '';
    let projects = null;
    let problem = null;

    const loadMachines = async () => {
      const r = await api.sync.machines();
      machines = r.value?.machines || [];
      pcName = r.value?.pcName || '';
      problem = r.error || null;
      if (isOpen()) draw();
    };
    const loadProjects = async () => {
      const r = await api.sync.projects();
      projects = r.value || [];
      problem = r.error || null;
      if (isOpen()) draw();
    };

    const serverHtml = () => {
      if (!editing) return `<div class="row"><span>Server: <b>${esc(state.server.name)}</b></span><span class="spacer"></span><button id="sy-edit">Change…</button></div>`;
      if (!machines) return '<span class="muted">Looking for Asterism Server on your tailnet…</span>';
      const ready = machines.filter(x => x.serving);
      return `${ready.length ? `
        <label>Server</label>
        <select id="sy-node">${ready.map(x => `<option value="${esc(x.id)}" ${x.id === state.server?.nodeId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
        <label>This PC's name, shown on your other PCs</label>
        <input id="sy-pc" maxlength="40" spellcheck="false" value="${esc(pcName)}">` : problem ? '' : `<span class="muted">No machine on your tailnet is running Asterism Server. Open it on the machine that should keep your save points, then look again.${machines.length ? ` Checked: ${esc(machines.map(x => `${x.name}${x.online ? '' : ' (offline)'}`).join(', '))}.` : ''}</span>`}
        <div class="actions">${state.server ? '<button id="sy-keep">Cancel</button>' : ''}<button id="sy-rescan">Look again</button>${ready.length ? '<button id="sy-connect" class="primary">Connect</button>' : ''}</div>`;
    };

    const projectHtml = () => {
      const p = S.projects[S.project];
      if (!p) return '<span class="muted">Open a project to sync it.</span>';
      if (!p.sync) {
        const same = (projects || []).find(x => x.name === p.name);
        return `<div class="row"><select id="sy-target" style="flex:1"><option value="">New on the server</option>${(projects || []).map(x => `<option value="${esc(x.id)}" ${x === same ? 'selected' : ''}>Join “${esc(x.name)}” (${esc(x.id)})</option>`).join('')}</select><button id="sy-enable" class="primary" ${projects ? '' : 'disabled'}>Sync ${esc(p.name)}</button></div>
          <span class="muted">Saves this project's Claude conversations, Claude's memory of it and its code, including changes you haven't committed. Files git ignores are left out.</span>`;
      }
      const rows = state.folders.map((f, i) => `<div class="done-row"><div class="done-head"><b>${esc(folderLabel(f))}</b><span class="spacer"></span><span class="sync-state" data-tone="${TONE[f.state] || ''}">${esc(tip(f))}</span>${f.rel ? `<button data-history="${i}">History…</button>` : ''}</div>${HOLDING.has(f.state) ? `<div class="sync-choice" data-f="${i}"></div>` : ''}</div>`).join('');
      return `<div class="completed">${rows || `<span class="muted">${state.busy ? 'Checking…' : 'Nothing saved yet. Panes are saved after their first message.'}</span>`}${memoryHtml()}</div>
        <div class="actions"><button id="sy-off">Stop syncing ${esc(p.name)}</button><button id="sy-now" class="primary" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Saving…' : 'Save now'}</button></div>`;
    };

    const othersHtml = () => {
      const here = new Set(Object.values(S.projects).map(p => p.sync?.id));
      const others = (projects || []).filter(x => !here.has(x.id));
      return others.length ? `<h2 style="margin-top:8px">On the server, not on this PC</h2>${others.map(x => `<div class="row"><b>${esc(x.name)}</b><span class="spacer"></span><button data-add="${esc(x.id)}">Add to this PC…</button></div>`).join('')}` : '';
    };

    function draw() {
      const m = $('#modal');
      const typed = Object.fromEntries(['sy-node', 'sy-pc', 'sy-target'].map(id => [id, m.querySelector(`#${id}`)?.value]));
      const err = problem || state.error?.message;
      m.innerHTML = `<div class="sync-modal">
        <h2>Continue on another PC</h2>
        ${err ? `<div class="sync-problem">${esc(err)}</div>` : ''}
        ${serverHtml()}
        ${state.server && !editing ? `<h2 style="margin-top:8px">This project</h2>${projectHtml()}${othersHtml()}` : ''}
        <div class="actions"><button id="sy-close">Close</button></div></div>`;
      const q = s => m.querySelector(s);
      const on = (s, fn) => { if (q(s)) q(s).onclick = fn; };
      for (const [id, v] of Object.entries(typed)) if (v && q(`#${id}`)) q(`#${id}`).value = v;
      on('#sy-close', closeModal);
      on('#sy-edit', () => { editing = true; draw(); loadMachines(); });
      on('#sy-keep', () => { editing = false; problem = null; draw(); });
      on('#sy-rescan', () => { machines = null; problem = null; draw(); loadMachines(); });
      on('#sy-connect', async () => {
        const server = { nodeId: q('#sy-node').value, name: machines.find(x => x.id === q('#sy-node').value)?.name, pcName: q('#sy-pc').value };
        q('#sy-connect').disabled = true;
        q('#sy-connect').textContent = 'Connecting…';
        const r = await api.sync.connect(server);
        problem = r.error || null;
        if (!r.error) { state = { ...state, server: r.value }; editing = false; loadProjects(); }
        if (isOpen()) draw();
      });
      on('#sy-enable', async () => {
        q('#sy-enable').disabled = true;
        flushSession();
        await call('enable', S.project, q('#sy-target').value || null);
        loadProjects();
      });
      on('#sy-now', () => { flushSession(); call('now'); });
      on('#sy-off', async () => {
        if (!confirm('Stop syncing this project on this PC? Its save points stay on the server.')) return;
        await call('disable', S.project);
        loadProjects();
      });
      m.querySelectorAll('[data-history]').forEach(b => { b.onclick = () => historyModal(state.folders[b.dataset.history]); });
      m.querySelectorAll('[data-f]').forEach(el => {
        choice(el, state.folders[el.dataset.f]);
        el.addEventListener('click', e => { if (e.target.dataset.choice) closeModal(); });
      });
      const asks = notesToPick();
      m.querySelectorAll('[data-note]').forEach(b => {
        b.onclick = () => {
          const a = asks[b.dataset.note];
          m.querySelectorAll('[data-note]').forEach(x => { x.disabled = true; });
          call('resolveNote', state.project, a.repo, a.note, b.dataset.pick, a.blob).then(r => { if (!r && isOpen()) draw(); });
        };
      });
      m.querySelectorAll('[data-add]').forEach(b => { b.onclick = () => addProject(projects.find(x => x.id === b.dataset.add)); });
    }

    openModal(draw);
    if (editing) loadMachines(); else loadProjects();
  }

  /** Brings a project from the server to this PC, in a folder the user picks. */
  function addProject(p) {
    const m = $('#modal');
    modalOpen = null;
    m.innerHTML = `
      <h2>Add ${esc(p.name)} to this PC</h2>
      <label>Project folder. Pick your clone if you have one, or an empty or new folder.</label>
      <div class="row"><input id="sy-dir" spellcheck="false" value="${esc(S.recentDirs[0] || S.home)}"><button id="sy-browse">Browse…</button></div>
      <div class="actions"><button id="sy-cancel">Cancel</button><button id="sy-add" class="primary">Add</button></div>`;
    const dir = m.querySelector('#sy-dir');
    m.querySelector('#sy-browse').onclick = async () => { const d = await api.pickDir(dir.value); if (d) dir.value = d; };
    m.querySelector('#sy-cancel').onclick = closeModal;
    m.querySelector('#sy-add').onclick = async () => {
      if (!dir.value.trim()) return;
      closeModal();
      await createProject({ name: p.name, dir: dir.value, adopt: false, beforeOpen: id => call('enable', id, p.id) });
    };
    dir.select();
  }

  // ---------- State ----------

  function refresh() {
    const b = $('#btn-sync');
    const waiting = state.on && state.folders.some(f => HOLDING.has(f.state));
    const notes = state.on ? notesToPick().length : 0;
    const bad = state.on && (state.error || state.memory.some(x => x.message) || state.folders.some(f => f.state === 'error' || f.state === 'blocked'));
    b.dataset.tone = !state.on ? '' : waiting || notes ? 'warn' : bad ? 'bad' : 'good';
    b.textContent = waiting ? '☁ Newer work' : '☁';
    b.title = !state.on ? 'Continue on another PC' : waiting ? 'Another PC has newer work' : notes ? `Claude's memory: ${plural(notes, 'note')} changed on both PCs. Click to choose.` : state.error ? state.error.message : 'Synced with your other PCs';
    for (const v of S.panes.values()) updatePane(v);
    // A field being typed in keeps its focus; the next change redraws.
    if (isOpen() && !$('#modal').contains(document.activeElement?.closest('input, select'))) modalOpen();
  }

  function onState(next) {
    state = next;
    // Work with no pane here to show it on would go unnoticed.
    const loose = state.on && !state.busy ? state.folders.filter(f => HOLDING.has(f.state) && !viewsIn(f).length) : [];
    for (const f of loose) if (!announced.has(f.remote.oid)) toast(`${f.remote.pc} has work to continue in ${folderLabel(f)}. Click ☁ to open it.`, { info: true });
    const asks = state.on ? notesToPick() : [];
    if (asks.some(a => !announced.has(a.blob))) toast(`Claude's memory: ${plural(asks.length, 'note')} changed on both PCs. Click ☁ to choose.`, { info: true });
    announced = new Set([...announced, ...loose.map(f => f.remote.oid), ...asks.map(a => a.blob)]);
    refresh();
  }

  return {
    start() { api.sync.onState(onState); api.sync.state().then(r => { if (r.value) onState(r.value); }); },
    updatePane, panePopover, modal, resolving: () => resolving,
  };
}
