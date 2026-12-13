'use strict';
// Automated end-to-end check, only loaded when ASTERISM_TEST is set.
//   ASTERISM_TEST=demo  fake claude panes driven through every state, screenshots, MCP round trip
//   ASTERISM_TEST=real  one real `claude` pane: send a tiny prompt, wait for the Stop hook
// Writes results to $ASTERISM_TEST_OUT/result.json and screenshots alongside, then quits.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function run({ app, win, manager, store }) {
  const out = process.env.ASTERISM_TEST_OUT || path.join(app.getPath('userData'), 'selftest');
  fs.mkdirSync(out, { recursive: true });
  const results = [];
  const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(`[check] ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' — ' + JSON.stringify(detail)}`); };
  const js = code => win.webContents.executeJavaScript(code);
  const shot = async file => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(out, file), img.toPNG());
  };
  const waitFor = async (fn, ms = 15000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(150); }
    return false;
  };
  /** Serves one HTML page on a local port, for browser panes to open. */
  const pageServer = async (html, pathname = '/') => {
    const srv = require('http').createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end(html); });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${srv.address().port}${pathname}`, close: () => srv.close() };
  };
  const { powerMonitor } = require('electron');
  const stateOf = id => manager.get(id) && manager.get(id).status.state;
  const type = (id, s) => manager.panes.get(id).proc.write(s); // bypasses input acknowledgement
  /** Runs fn with the file manager stubbed out, returning the folders it was asked to open. */
  const withOpenPathStub = async fn => {
    const { shell } = require('electron');
    const real = shell.openPath;
    const opened = [];
    shell.openPath = async dir => { opened.push(dir); return ''; };
    try { await fn(); } finally { shell.openPath = real; }
    return opened;
  };

  /** Runs fn with the window reporting itself unfocused, returning how many times it asked to flash. */
  const withFlashSpy = async fn => {
    let count = 0;
    win.isFocused = () => false;
    win.flashFrame = on => { if (on) count++; };
    try { await fn(); } finally { delete win.isFocused; delete win.flashFrame; }
    return count;
  };

  await new Promise(r => win.webContents.once('did-finish-load', r));
  await waitFor(() => js('!!window.__asterismTest'));
  if (process.env.ASTERISM_SIZE) {
    const [w, h] = process.env.ASTERISM_SIZE.split('x').map(Number);
    win.setContentSize(w, h);
  }

  try {
    if (process.env.ASTERISM_TEST === 'real') await realTest();
    else if (process.env.ASTERISM_TEST === 'shots') await shotsMode();
    else await demoTest();
  } catch (err) {
    check('no exception', false, String(err && err.stack || err));
  }
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(results, null, 2));
  const failed = results.filter(r => !r.ok);
  console.log(`SELFTEST ${failed.length ? 'FAIL' : 'PASS'} ${results.length - failed.length}/${results.length}`);
  for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.detail && !r.ok ? ' — ' + JSON.stringify(r.detail) : ''}`);
  app.exit(failed.length ? 1 : 0);

  async function demoTest() {
    const fake = path.join(__dirname, '..', '..', 'test', 'fake-claude.js');
    const node = process.env.ASTERISM_NODE || 'node';
    store.setSettings({ claudeCommand: `${node} ${fake}`, notifyDesktop: false, sound: false });
    // A stand-in for tailscale, first on the PATH before anything reads it.
    process.env.PATH = `${path.join(__dirname, '..', '..', 'test', 'fake-bin')}:${process.env.PATH}`;
    process.env.ASTERISM_MCP_OUT = path.join(out, 'mcp-out.json');
    const root = path.join(__dirname, '..', '..');
    // Claude only writes a transcript once a conversation has a message; resume checks for it.
    const claudeCfg = fs.mkdtempSync(path.join(app.getPath('temp'), 'asterism-claude-'));
    fs.mkdirSync(path.join(claudeCfg, 'projects', 'fake'), { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = claudeCfg;
    const saveTranscript = sid => sid && fs.writeFileSync(path.join(claudeCfg, 'projects', 'fake', `${sid}.jsonl`), '{}\n');
    const names = ['api-server', 'web-client', 'infra', 'docs'];
    const ids = [];
    // Regression: the first pane opened from the empty screen must sit below the toolbar.
    const probe = () => js(`(() => { const g = document.querySelector('#grid').getBoundingClientRect(); const p = document.querySelector('.pane'); return { grid: g.top, pane: p ? p.getBoundingClientRect().top : null, tb: document.querySelector('#toolbar').getBoundingClientRect().bottom, sc: [...document.querySelectorAll('*')].filter(e => e.scrollTop && !e.closest('.xterm-viewport, .xterm-scrollable-element')).map(e => e.id || e.className + ':' + e.scrollTop) }; })()`);
    for (let i = 0; i < 4; i++) {
      if (i === 0) {
        // Open the first pane the way a user does: the empty screen's button, then Enter in the picker.
        await js(`document.querySelector('#empty-new').click()`);
        await sleep(300);
        await js(`(() => { const d = document.querySelector('#np-dir'); d.value = ${JSON.stringify(root)}; document.querySelector('#np-name').value = ${JSON.stringify(names[0])}; d.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
        await sleep(300);
        ids.push(await js(`window.__asterismTest.state().order[0]`));
      } else ids.push(await js(`window.__asterismTest.newPane(${JSON.stringify({ kind: i === 3 ? 'shell' : 'claude', name: names[i], cwd: root })})`));
      if (i === 0) {
        await sleep(600);
        const pr = await probe();
        await shot('00-first-pane.png');
        check('first pane sits below the toolbar', pr.pane >= pr.tb && pr.sc.length === 0, pr);
        // Force the bad state (the pane frame scrolled under the toolbar) and check it snaps back.
        await js(`(() => { document.querySelector('.pane').scrollTop = 40; document.documentElement.scrollTop = 40; })()`);
        await sleep(200);
        const pr2 = await probe();
        check('a stray scroll of the pane frame snaps back', pr2.pane >= pr2.tb && pr2.sc.length === 0, pr2);
      }
    }
    check('4 panes created', ids.length === 4 && ids.every(Boolean), ids);

    // Regression: opening the new-pane popover repeatedly must not stack Enter handlers.
    const before = (await js('window.__asterismTest.state()')).order.length;
    const pressEnter = `document.querySelector('#popover #np-dir').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`;
    for (let i = 0; i < 3; i++) { await js(`window.__asterismTest.newPanePopover('shell')`); await js(`document.querySelector('#popover #np-cancel').click()`); }
    await js(`window.__asterismTest.newPanePopover('shell')`);
    await js(pressEnter);
    await js(pressEnter);
    await sleep(800);
    const afterIds = (await js('window.__asterismTest.state()')).order;
    check('popover opened 4x + Enter twice opens exactly 1 pane', afterIds.length === before + 1, { before, after: afterIds.length });
    await js(`window.__asterismTest.closePane(${JSON.stringify(afterIds[afterIds.length - 1])}, { force: true })`);
    await sleep(300);
    const st = await js('window.__asterismTest.state()');
    check('grid layout of 4', st.preset === 'grid' && st.order.length === 4, st.order);
    check('terminals sized', st.panes.every(p => p.cols > 20 && p.rows > 5), st.panes.map(p => [p.cols, p.rows]));
    const fill = await js(`[...document.querySelectorAll('.pane-term')].map(t => { const s = t.querySelector('.xterm-screen'); return s ? [s.offsetWidth, t.clientWidth] : null; })`);
    check('terminals are fitted to their panes', fill.length === 4 && fill.every(f => f && f[0] > f[1] * 0.9 && f[0] <= f[1]), fill);

    check('SessionStart (exec-form curl hook) → idle', await waitFor(() => [0, 1, 2].every(i => stateOf(ids[i]) === 'idle')), ids.map(stateOf));
    check('shell pane is shell', stateOf(ids[3]) === 'shell');

    type(ids[0], 'work\r');
    check('UserPromptSubmit → working', await waitFor(() => stateOf(ids[0]) === 'working'), stateOf(ids[0]));
    check('current tool recorded', manager.get(ids[0]).status.currentTool === 'Bash');

    type(ids[1], 'work Fix the flaky login test\r');
    await waitFor(() => stateOf(ids[1]) === 'working');
    type(ids[1], 'perm\r');
    check('PermissionRequest → permission', await waitFor(() => stateOf(ids[1]) === 'permission'), stateOf(ids[1]));

    type(ids[2], 'work Update the terraform module\r');
    await waitFor(() => stateOf(ids[2]) === 'working');
    await sleep(500);
    const flashes = await withFlashSpy(async () => {
      type(ids[2], 'done\r');
      check('Stop → ready', await waitFor(() => stateOf(ids[2]) === 'ready'), stateOf(ids[2]));
      await sleep(6000); // past the 5s refresh
    });
    check('taskbar flashes once for a pane that becomes ready', flashes === 1, flashes);
    check('last reply from Stop payload', /42 tests/.test(manager.get(ids[2]).status.lastReply || ''));

    type(ids[3], 'echo "hello from the shell pane"; git --version\r');
    await sleep(800);
    await js(`window.__asterismTest.focusPane(${JSON.stringify(ids[0])})`);
    await sleep(500);
    await shot('01-grid-states.png');

    const order = await js('(() => { const t = window.__asterismTest; t.jumpToWaiting(); return t.state().focused; })()');
    check('jump goes to permission pane before ready pane', order === ids[1], order);
    const order2 = await js('(() => { const t = window.__asterismTest; t.jumpToWaiting(); return t.state().focused; })()');
    check('jump again cycles to ready pane', order2 === ids[2], order2);

    // Typing into a ready pane acknowledges it.
    manager.write(ids[2], ' ');
    check('keystroke acknowledges ready → idle', await waitFor(() => stateOf(ids[2]) === 'idle'), stateOf(ids[2]));
    manager.write(ids[2], '\x7f');

    type(ids[2], 'ask\r');
    check('AskUserQuestion → question', await waitFor(() => stateOf(ids[2]) === 'question'));
    type(ids[2], 'fail\r');
    check('StopFailure → error', await waitFor(() => stateOf(ids[2]) === 'error'));

    // MCP round trip from inside pane 1.
    type(ids[0], 'mcp\r');
    const mcpFile = path.join(out, 'mcp-out.json');
    const gotMcp = await waitFor(() => fs.existsSync(mcpFile));
    check('MCP round trip', gotMcp);
    if (gotMcp) {
      const m = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
      check('MCP protocol negotiated', m.protocol === '2025-11-25', m.protocol);
      check('MCP tools listed', ['list_panes', 'get_pane_transcript', 'read_pane_screen'].every(t => m.tools.includes(t)), m.tools);
      check('list_panes shows 4 panes, caller marked', m.panes.length === 4 && m.panes[0].you === true && m.panes[1].state === 'permission', m.panes);
      check('read_pane_screen returns text', /Fake Claude Code/.test(m.screen), m.screen.slice(0, 200));
    }

    // Interrupt fallback: Esc while working, then silence.
    type(ids[0], 'work\r');
    await waitFor(() => stateOf(ids[0]) === 'working');
    await sleep(300);
    manager.write(ids[0], '\x1b');
    check('Esc + quiet → idle (interrupted)', await waitFor(() => stateOf(ids[0]) === 'idle', 4000), [stateOf(ids[0]), manager.get(ids[0]).status.inferred]);

    // Layout presets.
    for (const p of ['columns', 'rows', 'main-left', 'main-top', 'grid']) {
      await js(`window.__asterismTest.setPreset('${p}')`);
      await sleep(250);
      const s = await js('window.__asterismTest.state()');
      check(`preset ${p} keeps panes sized`, s.panes.every(x => x.cols > 10 && x.rows > 3), s.panes.map(x => [x.cols, x.rows]));
      if (p === 'main-left') await shot('02-main-left.png');
    }
    type(ids[1], 'done Fixed: the login test was racing the session cookie.\r');
    await waitFor(() => stateOf(ids[1]) === 'ready');
    await js(`window.__asterismTest.toggleZoom(${JSON.stringify(ids[1])})`);
    await sleep(400);
    await shot('03-zoom.png');
    await js('window.__asterismTest.toggleZoom()');

    // Ctrl+Tab / Ctrl+Shift+Tab cycle panes in number order and wrap.
    {
      const tab = shift => js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Tab', key: 'Tab', ctrlKey: true, shiftKey: ${shift}, bubbles: true }))`);
      const focused = () => js('window.__asterismTest.state().focused');
      const order = await js('window.__asterismTest.state().order');
      await js(`window.__asterismTest.focusPane(${JSON.stringify(order[order.length - 1])})`);
      await tab(false);
      const a = await focused();
      await tab(false);
      const b = await focused();
      await tab(true); await tab(true);
      const c = await focused();
      check('Ctrl+Tab goes to the next pane and wraps; Ctrl+Shift+Tab goes back', a === order[0] && b === order[1] && c === order[order.length - 1], { order, a, b, c });
    }

    // Ctrl+Shift+H hides the toolbar; panes grow; hovering the top edge slides it back down.
    const hk = code => js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: '${code}', ctrlKey: true, shiftKey: true, bubbles: true }))`);
    const gridTop = () => js(`document.querySelector('#grid').getBoundingClientRect().top`);
    const toolbarBottom = () => js(`document.querySelector('#toolbar').getBoundingClientRect().bottom`);
    const topBefore = await gridTop();
    await hk('KeyH');
    await sleep(500);
    check('Ctrl+Shift+H hides toolbar and panes take the space', (await gridTop()) < topBefore && (await toolbarBottom()) <= 1, { topBefore, top: await gridTop(), tb: await toolbarBottom() });
    check('hidden toolbar is remembered', store.settings.toolbarHidden === true);
    await shot('05-toolbar-hidden.png');
    await js(`document.querySelector('#toolbar-reveal').dispatchEvent(new MouseEvent('mouseenter'))`);
    await sleep(400);
    check('hovering the top edge slides the toolbar down', (await toolbarBottom()) > 30, await toolbarBottom());
    await shot('06-toolbar-peek.png');
    await js(`document.querySelector('#toolbar').dispatchEvent(new MouseEvent('mouseleave'))`);
    await sleep(700);
    check('…and it slides away again', (await toolbarBottom()) <= 1, await toolbarBottom());
    await hk('KeyH');
    await sleep(400);
    check('Ctrl+Shift+H brings the toolbar back', (await gridTop()) === topBefore && store.settings.toolbarHidden === false, await gridTop());

    // F11 toggles fullscreen (handled in the main process).
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F11' });
    const fs1 = await waitFor(() => win.isFullScreen(), 3000);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F11' });
    const fs2 = await waitFor(() => !win.isFullScreen(), 3000);
    check('F11 enters and leaves fullscreen', fs1 && fs2, { fs1, fs2 });
    await sleep(500);

    // Session serialization + SessionEnd.
    const ws = await js('window.__asterismTest.serializeLayout()');
    check('workspace serializes session ids', ws.panes.length === 4 && /^fake-/.test(ws.panes[0].sessionId || ''), ws.panes);
    type(ids[2], 'quit\r');
    check('SessionEnd → shell', await waitFor(() => stateOf(ids[2]) === 'shell'));
    const sid2 = manager.get(ids[2]).status.sessionId;
    saveTranscript(sid2);
    manager.relaunchClaude(ids[2]);
    check('↻ Claude relaunches in the same shell and resumes the session',
      await waitFor(() => stateOf(ids[2]) === 'idle' && manager.get(ids[2]).status.sessionId === sid2), [stateOf(ids[2]), manager.get(ids[2]).status.sessionId, sid2]);

    // Typing `claude` by hand in a shell pane (after a cd) goes through the shim and gets hooks.
    const tmp = app.getPath('temp');
    type(ids[3], `cd ${JSON.stringify(tmp)} && claude\r`);
    check('hand-typed claude in a shell pane is hooked', await waitFor(() => stateOf(ids[3]) === 'idle' && manager.get(ids[3]).status.kind === 'claude'), [stateOf(ids[3]), manager.get(ids[3]).status.kind]);
    check('…and records the folder it started in', manager.get(ids[3]).status.startCwd === tmp, manager.get(ids[3]).status.startCwd);
    type(ids[3], 'quit\r');
    await waitFor(() => stateOf(ids[3]) === 'shell');

    const keyN = () => js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyN', key: 'N', ctrlKey: true, shiftKey: true, bubbles: true }))`);
    const popOpen = (sel = '#np-dir') => js(`!document.querySelector('#popover').classList.contains('hidden') && !!document.querySelector('#popover ${sel}')`);

    // Outside a project, Ctrl+Shift+N asks for a folder (same picker as Ctrl+Shift+O).
    const n0 = (await js('window.__asterismTest.state()')).order.length;
    await keyN();
    await sleep(300);
    check('no project: Ctrl+Shift+N opens the folder picker, no pane yet', (await popOpen()) && (await js('window.__asterismTest.state()')).order.length === n0);
    await js(`document.querySelector('#popover #np-cancel').click()`);
    await sleep(200);

    // Create a project that keeps the open panes.
    await js(`window.__asterismTest.createProject({ name: 'asterism-test', dir: ${JSON.stringify(tmp)}, adopt: true })`);
    await sleep(600);
    const projA = Object.values(store.data.projects).find(p => p.name === 'asterism-test');
    check('new project keeps the open panes and saves them', projA && projA.dir === tmp && projA.layout && projA.layout.panes.length === n0, projA);
    check('…and is now the active project', (await js('window.__asterismTest.state()')).project === (projA && projA.id));
    check('toolbar shows the project', await js(`document.querySelector('#btn-project').textContent.includes('asterism-test')`));

    // In a project, Ctrl+Shift+N opens Claude in the project folder straight away.
    await keyN();
    await sleep(800);
    const sN = await js('window.__asterismTest.state()');
    const newId = sN.order[sN.order.length - 1];
    check('in a project: Ctrl+Shift+N opens one pane, no picker', sN.order.length === n0 + 1 && !(await popOpen()), { n0, n: sN.order.length });
    check('…a Claude pane in the project folder', manager.get(newId).kind === 'claude' && manager.get(newId).cwd === tmp, [manager.get(newId).kind, manager.get(newId).cwd]);
    check('…which reaches idle via hooks', await waitFor(() => stateOf(newId) === 'idle'), stateOf(newId));
    await sleep(500);
    check('…and the project saved it', store.data.projects[projA.id].layout.panes.length === n0 + 1, store.data.projects[projA.id].layout.panes.length);
    check('…with its name marked as the default', store.data.projects[projA.id].layout.panes[n0].name === null, store.data.projects[projA.id].layout.panes[n0]);
    // /exit, cd elsewhere, run claude by hand: still hooked, and the pane renames to the new folder.
    type(newId, 'quit\r');
    await waitFor(() => stateOf(newId) === 'shell');
    type(newId, `cd ${JSON.stringify(root)} && claude\r`);
    check('/exit + cd + claude: hooked and renamed after the new folder', await waitFor(() => stateOf(newId) === 'idle' && manager.get(newId).name === path.basename(root)), [stateOf(newId), manager.get(newId).name]);
    // Rename through the popover, then clear it: the pane goes back to its folder name.
    const renameTo = async value => {
      await hk('KeyR');
      await waitFor(() => popOpen('#rn'), 2000);
      await js(`(() => { const i = document.querySelector('#popover #rn'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    };
    await renameTo('picked');
    check('rename popover sets a chosen name', await waitFor(() => manager.get(newId).name === 'picked' && !manager.get(newId).autoName, 2000), manager.get(newId).name);
    await renameTo('');
    check('…and clearing it restores the folder name', await waitFor(() => manager.get(newId).name === path.basename(root) && manager.get(newId).autoName, 2000), manager.get(newId).name);
    await js(`document.querySelector('.pane[data-id=${JSON.stringify(newId)}] .pane-bar').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    check('right-click on the title bar opens the rename popover', await waitFor(() => popOpen('#rn'), 2000));
    await js(`document.querySelector('#popover #rn-ok').click()`);
    await waitFor(async () => !(await popOpen('#rn')), 2000);
    check('…and confirming the unchanged name keeps it following the folder', manager.get(newId).autoName === true, manager.get(newId).name);
    const opened = await withOpenPathStub(async () => {
      const meta = `document.querySelector('.pane[data-id=${JSON.stringify(newId)}] .pane-meta')`;
      await js(`${meta}.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
      await js(`${meta}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      await sleep(300);
    });
    check('clicking the folder in the title bar opens it', opened[0] === root, opened);
    const openedByKey = await withOpenPathStub(async () => {
      await js(`window.__asterismTest.focusPane(${JSON.stringify(newId)})`);
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', key: 'E', ctrlKey: true, shiftKey: true, bubbles: true }))`);
      await sleep(300);
    });
    check('Ctrl+Shift+E opens the focused pane\'s folder', openedByKey.length === 1 && openedByKey[0] === root, openedByKey);
    check('…without renaming or zooming the pane', !(await popOpen('#rn')) && !(await js('window.__asterismTest.state()')).zoomed, await js('window.__asterismTest.state()'));
    type(newId, 'quit\r');
    await waitFor(() => stateOf(newId) === 'shell');
    await js(`window.__asterismTest.closePane(${JSON.stringify(newId)}, { force: true })`);
    await sleep(300);

    // Ctrl+Shift+O opens the folder-picker popover.
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyO', key: 'O', ctrlKey: true, shiftKey: true, bubbles: true }))`);
    await sleep(300);
    check('Ctrl+Shift+O opens the folder picker', await js(`!document.querySelector('#popover').classList.contains('hidden') && !!document.querySelector('#popover #np-dir')`));
    await js(`document.querySelector('#popover #np-cancel').click()`);
    await sleep(200);

    // A browser pane tiles beside the terminals, refuses local files and hands Asterism's keys back.
    {
      const { webContents } = require('electron');
      const page = await pageServer('<!doctype html><title>Hello</title><p>hi</p>');
      const url = page.url;
      const bId = await js(`window.__asterismTest.newBrowserPane({ url: ${JSON.stringify(url)} })`);
      const sel = `.pane[data-id=${JSON.stringify(bId)}]`;
      const bPane = async () => (await js('window.__asterismTest.state()')).panes.find(p => p.id === bId);
      const sB = await js('window.__asterismTest.state()');
      check('browser pane joins the order and the grid', sB.order.length === 5 && sB.order[4] === bId && await js(`!!document.querySelector('#grid ${sel}')`), sB.order);
      check('…is grey and never waiting', sB.panes.find(p => p.id === bId).state === 'browser' && !(await js(`document.querySelector('${sel} .pane-chip').offsetParent`)));
      check('…and takes the page title as its name', await waitFor(async () => (await bPane()).name === 'Hello', 10000), await bPane());
      const geometry = () => js(`(() => { const r = e => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; }; return { ph: r(document.querySelector('${sel} .pane-web')), wv: r(document.querySelector('#browser-layer webview')) }; })()`);
      const laidOver = g => g.ph[2] > 50 && g.ph.every((v, i) => Math.abs(v - g.wv[i]) < 1);
      check('…with the page laid over the pane', await waitFor(async () => laidOver(await geometry()), 3000), await geometry());
      await shot('07-browser-pane.png');
      const guest = webContents.fromId(await js(`document.querySelector('#browser-layer webview').getWebContentsId()`));

      // A page that redirects by script before it finishes loading cancels the first navigation.
      const hop = require('http').createServer((q, r) => {
        r.setHeader('content-type', 'text/html');
        if (q.url.startsWith('/slow')) { setTimeout(() => r.end(''), 1500); return; }
        if (q.url.startsWith('/two')) { r.end('<title>Two</title>'); return; }
        r.end('<img src="/slow"><script>setTimeout(() => location.replace("/two"), 100)</script>');
      });
      await new Promise(r => hop.listen(0, '127.0.0.1', r));
      const logged = [];
      const realError = console.error;
      console.error = (...a) => { logged.push(a.map(String).join(' ')); realError(...a); };
      try {
        await js(`(() => { const a = document.querySelector('${sel} .ub-addr'); a.value = ${JSON.stringify(`127.0.0.1:${hop.address().port}/`)}; a.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
        const hopped = await waitFor(() => /\/two$/.test(guest.getURL()), 5000);
        await sleep(300);
        check('a page that redirects as it loads logs no error', hopped && !logged.some(l => /ERR_ABORTED/.test(l)), { url: guest.getURL(), logged });
      } finally {
        console.error = realError;
        hop.close();
      }
      await guest.loadURL(url).catch(() => {});
      await waitFor(async () => (await bPane()).url === url, 3000);

      await js(`(() => { const a = document.querySelector('${sel} .ub-addr'); a.value = 'file:///etc/'; a.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
      await sleep(300);
      check('the address field refuses file:///', (await bPane()).url === url && guest.getURL() === url && await js(`[...document.querySelectorAll('.toast')].some(t => /only open http/.test(t.textContent))`), [(await bPane()).url, guest.getURL()]);
      await guest.loadURL('file:///etc/').catch(() => {});
      await sleep(300);
      const listing = await guest.executeJavaScript('document.body ? document.body.innerText : ""').catch(() => '');
      check('…and so does the browser session', !/passwd|hostname/.test(listing), listing.slice(0, 200));
      await guest.loadURL(url).catch(() => {});

      await js(`window.__asterismTest.focusPane(${JSON.stringify(bId)})`);
      guest.focus();
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'Tab', modifiers: ['control', 'shift'] });
      check('Ctrl+Shift+Tab inside the page still moves to the previous pane', await waitFor(async () => (await js('window.__asterismTest.state().focused')) === sB.order[3], 3000), await js('window.__asterismTest.state().focused'));

      await js(`window.__asterismTest.closePane(${JSON.stringify(bId)}, { force: true })`);
      check('closing the browser pane destroys its page', await waitFor(() => guest.isDestroyed(), 5000) && !(await js(`!!document.querySelector('#browser-layer webview')`)));
      page.close();
      await sleep(300);
    }

    await js(`window.__asterismTest.closePane(${JSON.stringify(ids[3])}, { force: true })`);
    await sleep(300);
    const s3 = await js('window.__asterismTest.state()');
    check('close pane re-tiles', s3.order.length === 3, s3.order);
    await shot('04-three-panes.png');

    // Restore the 4-pane layout with resume: claude panes must get --resume <their session id>.
    // Pane 2 never had a message, so it has no transcript and must start a new session instead.
    saveTranscript(ws.panes[0].sessionId);
    for (const id of s3.order) await js(`window.__asterismTest.closePane(${JSON.stringify(id)}, { force: true })`);
    await js(`window.__asterismTest.openLayout(${JSON.stringify(ws)}, { resume: true })`);
    const s4 = await js('window.__asterismTest.state()');
    check('layout restore recreates 4 panes', s4.order.length === 4, s4.order);
    const resumed = await waitFor(() => s4.order.slice(0, 3).every(id => manager.get(id) && manager.get(id).status.sessionId), 10000);
    const got = s4.order.slice(0, 3).map(id => manager.get(id).status.sessionId);
    const want = ws.panes.slice(0, 3).map(p => p.sessionId);
    check('restore resumes each saved Claude session', resumed && got[0] === want[0] && got[2] === want[2], { got, want });
    check('…and a blank session with no transcript starts fresh', resumed && got[1] && got[1] !== want[1], { got, want });
    const restoredNames = s4.order.map(id => [manager.get(id).name, manager.get(id).autoName]);
    check('restore keeps each pane\'s chosen name', restoredNames.every(([n, auto], i) => n === ws.panes[i].name && auto === false), restoredNames);

    // Switching projects: the current one keeps its panes, the new one starts empty.
    await waitFor(() => s4.order.every(id => ['idle', 'shell'].includes(stateOf(id))));
    await sleep(500);
    const savedA = store.data.projects[projA.id].layout.panes.map(p => p.sessionId);
    savedA.forEach(saveTranscript);
    await js(`window.__asterismTest.createProject({ name: 'other', dir: ${JSON.stringify(root)}, adopt: false })`);
    await sleep(600);
    const projB = Object.values(store.data.projects).find(p => p.name === 'other');
    const sB = await js('window.__asterismTest.state()');
    check('creating a second project switches to it, empty', projB && sB.project === projB.id && sB.order.length === 0, sB);
    check('…and the first project kept its panes', store.data.projects[projA.id].layout.panes.length === 4, store.data.projects[projA.id].layout.panes.length);
    check('empty screen names the project', await js(`document.querySelector('#empty h1').textContent === 'other'`));
    await shot('07-project-empty.png');
    await js('window.__asterismTest.projectsPopover()');
    await sleep(300);
    await shot('08-projects-menu.png');
    await js(`document.querySelector('#btn-project').click()`);
    await sleep(200);
    await keyN();
    await sleep(800);
    const bId = (await js('window.__asterismTest.state()')).order[0];
    check('Ctrl+Shift+N in the second project uses its folder', bId && manager.get(bId).cwd === root, bId && manager.get(bId).cwd);
    await waitFor(() => stateOf(bId) === 'idle');
    // A browser pane in this project is saved with it and should come back at the same address.
    const savedPage = await pageServer('<!doctype html><title>Saved page</title>', '/saved?x=1');
    const pageUrl = savedPage.url;
    await js(`window.__asterismTest.newBrowserPane({ url: ${JSON.stringify(pageUrl)}, name: 'docs page' })`);
    await sleep(800);

    // Back to the first project: its panes return with their conversations resumed.
    await js(`window.__asterismTest.openProject(${JSON.stringify(projA.id)})`);
    await sleep(600);
    const sA = await js('window.__asterismTest.state()');
    check('switching back restores the first project\'s panes', sA.project === projA.id && sA.order.length === 4, sA.order);
    const resumedA = await waitFor(() => sA.order.slice(0, 3).every(id => manager.get(id) && manager.get(id).status.sessionId), 10000);
    const gotA = sA.order.slice(0, 3).map(id => manager.get(id).status.sessionId);
    check('…resuming their conversations', resumedA && gotA.every((sid, i) => sid === savedA[i]), { gotA, savedA });
    const savedB = store.data.projects[projB.id].layout.panes;
    check('the second project kept its panes, the browser pane with its address', savedB.length === 2 && savedB[1].kind === 'browser' && savedB[1].url === pageUrl && savedB[1].name === 'docs page', savedB);
    await waitFor(() => sA.order.every(id => ['idle', 'shell'].includes(stateOf(id))));
    await js(`window.__asterismTest.openProject(${JSON.stringify(projB.id)})`);
    await sleep(800);
    const sB2 = await js('window.__asterismTest.state()');
    const reopened = sB2.panes.find(p => p.kind === 'browser');
    check('…and reopening it brings the browser pane back at that address', sB2.order.length === 2 && reopened && reopened.url === pageUrl && reopened.name === 'docs page', sB2.panes);
    await js(`window.__asterismTest.openProject(${JSON.stringify(projA.id)})`);
    await sleep(600);
    savedPage.close();
    const sA2 = await js('window.__asterismTest.state()');
    await waitFor(() => sA2.order.every(id => ['idle', 'shell'].includes(stateOf(id))));

    // Themes: clicking a card previews it on the chrome and every terminal; Cancel reverts; Save keeps it.
    {
      const bgVar = () => js(`getComputedStyle(document.documentElement).getPropertyValue('--panel').trim()`);
      const before = await bgVar();
      await js('window.__asterismTest.settingsModal()');
      await sleep(200);
      const cards = await js(`document.querySelectorAll('#modal .theme-card').length`);
      check('settings lists the themes', cards >= 10, cards);
      await js(`document.querySelector('#modal .theme-card[data-theme="github-light"]').click()`);
      await sleep(300);
      check('clicking a theme previews it', (await bgVar()) === '#ffffff', await bgVar());
      await js(`document.querySelector('#set-cancel').click()`);
      await sleep(200);
      check('Cancel puts the saved theme back', (await bgVar()) === before, await bgVar());
      for (const id of ['catppuccin-latte', 'tokyo-night']) {
        await js('window.__asterismTest.settingsModal()');
        await sleep(150);
        await js(`document.querySelector('#modal .theme-card[data-theme="${id}"]').click()`);
        await sleep(200);
        await shot(`10-picker-${id}.png`);
        await js(`document.querySelector('#set-save').click()`);
        await sleep(500);
        await shot(`09-theme-${id}.png`);
      }
      check('Save keeps the theme', store.settings.theme === 'tokyo-night' && (await bgVar()) === '#1a1b26', [store.settings.theme, await bgVar()]);
      const tbg = (await js('window.__asterismTest.state()')).panes.map(p => p.termBg);
      check('terminals follow the theme', tbg.length && tbg.every(b => b === '#1a1b26'), tbg);
    }

    // A pane's diff comes from the repo it is working in.
    {
      const repo = fs.mkdtempSync(path.join(app.getPath('temp'), 'asterism-diff-'));
      const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', repo, ...a], { stdio: 'ignore' });
      g('init', '-q');
      fs.writeFileSync(path.join(repo, 'tracked.txt'), 'before\n');
      g('add', '.');
      g('commit', '-q', '-m', 'init');
      fs.writeFileSync(path.join(repo, 'tracked.txt'), 'after\n');
      const dId = await js(`window.__asterismTest.newPane(${JSON.stringify({ kind: 'shell', name: 'diff', cwd: repo })})`);
      const d = await manager.diff(dId);
      check('pane diff lists the changed file', d && d.files.length === 1 && d.files[0].path === 'tracked.txt' && /^\+after$/m.test(d.patch), d);
      const box = `document.querySelector('.pane[data-id=${JSON.stringify(dId)}] .pane-diff')`;
      await js(`window.__asterismTest.toggleDiff(${JSON.stringify(dId)})`);
      const shown = await waitFor(() => js(`!${box}.classList.contains('hidden') && !!${box}.querySelector('.diff-patch') && ${box}.textContent.includes('tracked.txt')`), 5000);
      check('± overlay shows the pane\'s diff', shown, await js(`${box}.textContent.slice(0, 300)`));
      const width = () => js(`[${box}.getBoundingClientRect().width, window.innerWidth]`);
      const [w1, win1] = await width();
      check('the diff opens inside its pane', w1 < win1 / 2, [w1, win1]);
      await js(`${box}.querySelector('.ov-expand').click()`);
      await sleep(200);
      const [w2, win2] = await width();
      check('⛶ expands it over the whole window', w2 > win2 - 80, [w2, win2]);
      await shot('11-diff-expanded.png');
      await js(`${box}.querySelector('.ov-expand').click()`);
      await sleep(200);
      const [w3, win3] = await width();
      check('⛶ again puts it back into the pane', w3 < win3 / 2, [w3, win3]);
      const folded = () => js(`getComputedStyle(${box}.querySelector('.diff-sec-body')).display === 'none'`);
      await js(`${box}.querySelector('.diff-patch .file').click()`);
      const fold1 = await folded();
      await js(`${box}.querySelector('.diff-file').click()`);
      check('clicking a file header folds it; the file list unfolds it', fold1 && !(await folded()), fold1);
      await shot('12-diff-in-pane.png');
      await js(`${box}.querySelector('.ov-expand').click()`);
      await js(`${box}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await sleep(150);
      check('Esc closes the diff', await js(`${box}.classList.contains('hidden')`));
      await js(`window.__asterismTest.toggleDiff(${JSON.stringify(dId)})`);
      check('reopening an expanded diff opens it in the pane again', await js(`!${box}.classList.contains('expanded')`));
      await js(`window.__asterismTest.toggleDiff(${JSON.stringify(dId)})`);

      // The PR panel, on the same repo. It has no remote, so this needs neither gh nor the network.
      const prs = `document.querySelector('.pane[data-id=${JSON.stringify(dId)}] .pane-prs')`;
      await js(`window.__asterismTest.togglePrs(${JSON.stringify(dId)})`);
      check('⇄ shows that a repo with no remote has no pull requests', await waitFor(() => js(`!${prs}.classList.contains('hidden') && !!${prs}.querySelector('.ov-note[data-kind="no-remote"]')`), 5000), await js(`${prs}.textContent.slice(0, 300)`));
      check('…and opening it closes the diff in that pane', await js(`${box}.classList.contains('hidden')`));
      check('…on All open, the whole repo, first', await js(`${prs}.querySelector('.pr-scope-btn.active').dataset.scope === 'all'`));
      await js(`${prs}.querySelector('.pr-scope-btn[data-scope="branch"]').click()`);
      check('This branch switches the scope', await waitFor(() => js(`${prs}.querySelector('.pr-scope-btn.active').dataset.scope === 'branch' && !!${prs}.querySelector('.ov-note[data-kind="no-remote"]')`), 5000));
      await js(`${prs}.querySelector('.pr-scope-btn[data-scope="all"]').click()`);
      check('…and All open switches it back', await waitFor(() => js(`${prs}.querySelector('.pr-scope-btn.active').dataset.scope === 'all' && !!${prs}.querySelector('.ov-note[data-kind="no-remote"]')`), 5000));

      // A canned list stands in for gh, to check the rows and the merge flow.
      const realPrs = manager.prs, realLand = manager.landPr, realPrDiff = manager.prDiff;
      const pr = (n, over) => ({
        number: n, title: `Pull request ${n}`, url: `https://github.com/o/r/pull/${n}`, draft: false, author: 'someone',
        headRef: `feat/${n}-thing`, headOid: `oid${n}`, baseRef: 'main', review: null, additions: 12, deletions: 3,
        updatedAt: new Date(Date.now() - 3600e3).toISOString(), mergeable: 'MERGEABLE', mergeState: 'CLEAN',
        checks: { state: 'success', passed: 3, failed: 0, pending: 0 },
        plan: [{ step: 'approve' }, { step: 'merge' }], ...over,
      });
      let listed = [
        pr(21, { draft: true, review: 'REVIEW_REQUIRED', checks: { state: 'pending', passed: 1, failed: 0, pending: 2 }, plan: [{ step: 'ready' }, { step: 'approve' }, { step: 'merge' }] }),
        pr(22, { author: 'me', mergeable: 'CONFLICTING', checks: { state: 'failure', passed: 2, failed: 1, pending: 0 }, plan: [{ step: 'approve', skip: 'Your own.' }, { step: 'merge' }] }),
      ];
      manager.prs = async (_id, scope) => ({ cwd: repo, root: repo, branch: 'feat/21-thing', scope, viewer: 'me', repo: { name: 'o/r', host: 'github.com', slug: 'github.com/o/r', url: 'https://github.com/o/r' }, prs: listed });
      let landed = null;
      manager.landPr = async (_id, number, headOid) => {
        landed = { number, headOid };
        listed = listed.filter(p => p.number !== number);
        return { ok: true, steps: [{ step: 'ready', ok: true, skipped: false, message: '' }, { step: 'approve', ok: true, skipped: false, message: '' }, { step: 'merge', ok: true, skipped: false, message: '' }] };
      };
      await js(`${prs}.querySelector('.ov-refresh').click()`);
      check('the panel lists each pull request', await waitFor(() => js(`${prs}.querySelectorAll('.pr-row').length === 2`), 5000), await js(`${prs}.textContent.slice(0, 300)`));
      check('…with draft, review, checks and conflict badges', await js(`(() => { const t = ${prs}.textContent; return ['Draft', 'Review required', '2 pending', '1 failing', 'Conflicts', 'feat/21-thing → main'].every(s => t.includes(s)); })()`));
      check('…and no Merge on a PR with conflicts', await js(`${prs}.querySelector('.pr-row[data-number="22"] .pr-merge').disabled && !${prs}.querySelector('.pr-row[data-number="21"] .pr-merge').disabled`));
      let diffAsked = null;
      manager.prDiff = async (_id, number) => {
        diffAsked = number;
        return { files: [{ path: 'src/thing.js', status: 'M', added: 1, removed: 1 }], untracked: [], truncated: false,
          patch: 'diff --git a/src/thing.js b/src/thing.js\n--- a/src/thing.js\n+++ b/src/thing.js\n@@ -1 +1 @@\n-old line\n+new line\n' };
      };
      await js(`${prs}.querySelector('.pr-row[data-number="21"] .pr-diff-btn').click()`);
      const inline = `${prs}.querySelector('.pr-row[data-number="21"] .pr-diff')`;
      check('Diff shows the PR\'s changes under its row', await waitFor(() => js(`!!${inline} && !!${inline}.querySelector('.diff-patch .add') && ${inline}.textContent.includes('src/thing.js')`), 5000) && diffAsked === 21, diffAsked);
      await shot('13-prs-in-pane.png');
      await js(`${prs}.querySelector('.ov-refresh').click()`);
      check('…and stays open across a refresh without fetching again', await waitFor(() => js(`!!${inline} && ${inline}.textContent.includes('new line')`), 5000) && (diffAsked = null, true));
      await js(`${prs}.querySelector('.pr-row[data-number="21"] .pr-diff-btn').click()`);
      check('Diff again hides it', await js(`!${inline}`));
      await js(`window.__asterismConfirm = window.confirm; window.__asked = ''; window.confirm = q => { window.__asked = q; return true; }; true`);
      await js(`${prs}.querySelector('.pr-row[data-number="21"] .pr-merge').click()`);
      const merged = await waitFor(() => js(`!!${prs}.querySelector('.pr-result.ok') && ${prs}.querySelectorAll('.pr-row').length === 1`), 5000);
      check('Merge… confirms the steps, then lands the PR at the head it showed', merged && landed && landed.number === 21 && landed.headOid === 'oid21', landed);
      check('…the confirm lists ready, approve and merge', await js(`['Mark ready for review', 'Approve on GitHub', 'Merge method: merge commit'].every(s => window.__asked.includes(s))`), await js('window.__asked'));
      await shot('14-prs-merged.png');
      await js(`window.confirm = window.__asterismConfirm; true`);
      manager.prs = realPrs;
      manager.landPr = realLand;
      manager.prDiff = realPrDiff;
      await js(`${prs}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await sleep(150);
      check('Esc closes the PR panel', await js(`${prs}.classList.contains('hidden')`));

      await js(`window.__asterismTest.closePane(${JSON.stringify(dId)}, { force: true })`);
      await sleep(300);
      fs.rmSync(repo, { recursive: true, force: true });
    }

    // Leaving the project closes its panes (kept in the project) and Ctrl+Shift+N asks again.
    await js('window.__asterismTest.leaveProject()');
    await sleep(400);
    const sL = await js('window.__asterismTest.state()');
    check('leave project: no panes, no project', sL.project === null && sL.order.length === 0, sL);
    check('…the project still has its panes', store.data.projects[projA.id].layout.panes.length === 4);
    check('…and the empty screen offers to reopen it', await js(`!document.querySelector('#empty-restore').classList.contains('hidden') && document.querySelector('#empty-restore').textContent.includes('asterism-test')`));
    await keyN();
    await sleep(300);
    check('…and Ctrl+Shift+N asks for a folder again', await popOpen());
    await js(`document.querySelector('#popover #np-cancel').click()`);

    // Completed panes: ✓ records the pane in the history; with the setting on, Claude summarises it.
    {
      const archived = () => store.data.archive.filter(e => e.project === null);
      const doneBtn = id => `document.querySelector('.pane[data-id=${JSON.stringify(id)}] .pane-btn.done')`;
      const openClaude = async () => {
        const id = await js(`window.__asterismTest.newPane(${JSON.stringify({ kind: 'claude', name: 'finished', cwd: root })})`);
        await waitFor(() => stateOf(id) === 'idle');
        type(id, 'work Ship the feature\r');
        await waitFor(() => stateOf(id) === 'working');
        type(id, 'done Shipped it.\r');
        await waitFor(() => stateOf(id) === 'ready');
        return id;
      };
      const complete = async id => {
        const n = archived().length;
        await js(`${doneBtn(id)}.click()`);
        await waitFor(() => archived().length === n + 1 && !manager.get(id), 3000);
        return archived()[0];
      };

      const shellId = await js(`window.__asterismTest.newPane(${JSON.stringify({ kind: 'shell', cwd: root })})`);
      await sleep(300);
      check('✓ is hidden on shell panes', await js(`${doneBtn(shellId)}.classList.contains('hidden')`));
      await js(`window.__asterismTest.closePane(${JSON.stringify(shellId)}, { force: true })`);

      store.setSettings({ archiveCompleted: true });
      const c1 = await openClaude();
      check('✓ is shown on Claude panes', !(await js(`${doneBtn(c1)}.classList.contains('hidden')`)));
      const sid1 = manager.get(c1).status.sessionId;
      saveTranscript(sid1);
      const e1 = await complete(c1);
      check('✓ closes the pane and records it as summarising', e1 && !manager.get(c1) && ['pending', 'done'].includes(e1.summaryState) && e1.sessionId === sid1, e1);
      check('…then Claude\'s summary fills it in', await waitFor(() => archived()[0].summaryState === 'done'), archived()[0]);
      const done1 = archived()[0];
      check('…from a fork of the pane\'s session', new RegExp(`^Fake summary of ${sid1}`).test(done1.summary || ''), done1.summary);

      await js('window.__asterismTest.completedModal()');
      await sleep(200);
      check('the completed history lists it with Reopen', await js(`!!document.querySelector('#modal .cm-open:not([disabled])') && document.querySelector('#modal .done-summary').textContent.includes('Fake summary')`));
      check('…with its summary collapsed and a completed timestamp', await js(`!document.querySelector('#modal details.done-summary').open && !!document.querySelector('#modal .done-time').textContent.trim()`));
      await js(`document.querySelector('#modal details.done-summary summary').click()`);
      await sleep(100);
      await shot('11-completed.png');
      await js(`document.querySelector('#modal .cm-open').click()`);
      await sleep(500);
      const reopened = (await js('window.__asterismTest.state()')).order.slice(-1)[0];
      const rp = manager.get(reopened);
      check('Reopen starts a new Claude pane in the same folder with the summary', rp && rp.kind === 'claude' && rp.cwd === done1.cwd && (rp.appendSystemPrompt || '').includes(done1.summary) && !rp.resume, rp && { cwd: rp.cwd, prompt: rp.appendSystemPrompt, resume: rp.resume });
      check('…as a fresh session', await waitFor(() => stateOf(reopened) === 'idle' && rp.status.sessionId && rp.status.sessionId !== sid1), rp.status.sessionId);
      const ctxFile = path.join(manager.runtimeDir, reopened, 'system-prompt.md');
      check('…given the summary as a system prompt file', fs.existsSync(ctxFile) && fs.readFileSync(ctxFile, 'utf8').includes(done1.summary));
      check('…and the entry stays in the history', archived().some(e => e.id === done1.id));

      // A failed summary falls back to a draft from the conversation.
      process.env.ASTERISM_FAKE_SUMMARY_FAIL = '1';
      const c2 = await openClaude();
      saveTranscript(manager.get(c2).status.sessionId);
      await complete(c2);
      check('a failed summary falls back to a draft', await waitFor(() => archived()[0].summaryState === 'fallback'), archived()[0]);
      check('…built from the last reply', /Shipped it\./.test(archived()[0].summary || ''), archived()[0].summary);
      delete process.env.ASTERISM_FAKE_SUMMARY_FAIL;

      // A session that was never saved has nothing to summarise.
      const c3 = await js(`window.__asterismTest.newPane(${JSON.stringify({ kind: 'claude', cwd: root })})`);
      await waitFor(() => stateOf(c3) === 'idle');
      const e3 = await complete(c3);
      check('an unsaved session is recorded with only its name and folder', e3 && e3.summaryState === 'none' && !('summary' in e3), e3);

      // With the setting off, ✓ keeps only the name and folder.
      store.setSettings({ archiveCompleted: false });
      type(reopened, 'work More\r');
      await waitFor(() => stateOf(reopened) === 'working');
      type(reopened, 'done Ok.\r');
      await waitFor(() => stateOf(reopened) === 'ready');
      const e4 = await complete(reopened);
      const keys = e4 ? Object.keys(e4).sort().join(',') : '';
      check('setting off: ✓ records only the name and folder', keys === 'completedAt,cwd,id,name,project,summaryState' && e4.summaryState === 'none' && e4.name === 'finished', e4);
      await js('window.__asterismTest.completedModal()');
      await sleep(200);
      const rows = await js(`[...document.querySelectorAll('#modal .done-row')].map(r => ({ open: !!r.querySelector('.cm-open'), text: r.textContent }))`);
      check('…and the history shows it without Reopen', rows.length === archived().length && rows[0].open === false && rows[0].text.includes('finished'), rows);
      await js(`document.querySelector('#modal .cm-del').click()`);
      await sleep(300);
      check('✕ removes an entry from the history', !archived().some(e => e.id === e4.id), archived().map(e => e.id));
      await js(`document.querySelector('#modal #cm-close').click()`);
      check('the empty screen offers the completed history', await js(`!document.querySelector('#empty-completed').classList.contains('hidden') && document.querySelector('#empty-completed').textContent.includes('(${archived().length})')`));

      // Parking: like ✓, but only with summaries on, and resumed from its own list.
      const parkedList = () => archived().filter(e => e.parked);
      const parkBtn = id => `document.querySelector('.pane[data-id=${JSON.stringify(id)}] .pane-btn.park')`;
      const setSummaries = async on => {
        await js('window.__asterismTest.settingsModal()');
        await sleep(150);
        await js(`document.querySelector('#set-archive').checked = ${on}; document.querySelector('#set-save').click()`);
        await waitFor(() => !!store.settings.archiveCompleted === on);
        await sleep(150);
      };
      const shell2 = await js(`window.__asterismTest.newPane(${JSON.stringify({ kind: 'shell', cwd: root })})`);
      await sleep(300);
      check('⏸ is hidden on shell panes', await js(`${parkBtn(shell2)}.classList.contains('hidden')`));
      await js(`window.__asterismTest.closePane(${JSON.stringify(shell2)}, { force: true })`);
      const p1 = await openClaude();
      saveTranscript(manager.get(p1).status.sessionId);
      check('⏸ is dimmed with an explanation while summaries are off', await js(`(b => !b.classList.contains('hidden') && b.classList.contains('off') && /Summarise/.test(b.title))(${parkBtn(p1)})`));
      const nBefore = store.data.archive.length;
      await js(`${parkBtn(p1)}.click()`);
      await sleep(400);
      check('…and parking then keeps the pane open and records nothing', !!manager.get(p1) && store.data.archive.length === nBefore);
      check('…and says why', await js(`[...document.querySelectorAll('.toast')].some(t => /Parking needs/.test(t.textContent))`));

      await setSummaries(true);
      check('turning summaries on lights ⏸ up', !(await js(`${parkBtn(p1)}.classList.contains('off')`)));
      const sidP = manager.get(p1).status.sessionId;
      await js(`${parkBtn(p1)}.click()`);
      await waitFor(() => parkedList().length === 1 && !manager.get(p1), 3000);
      const pe = parkedList()[0];
      check('⏸ closes the pane and records it as parked', pe && !manager.get(p1) && pe.sessionId === sidP && pe.parkedAt && !('completedAt' in pe), pe);
      check('…summarised like a completed pane', await waitFor(() => parkedList()[0].summaryState === 'done' && /^Fake summary/.test(parkedList()[0].summary)), parkedList()[0]);

      const u1 = await js(`window.__asterismTest.newPane(${JSON.stringify({ kind: 'claude', cwd: root })})`);
      await waitFor(() => stateOf(u1) === 'idle');
      await js(`${parkBtn(u1)}.click()`);
      await sleep(400);
      check('an unsaved session can\'t be parked', !!manager.get(u1) && parkedList().length === 1);
      await js(`window.__asterismTest.closePane(${JSON.stringify(u1)}, { force: true })`);
      await sleep(200);

      check('the empty screen offers the parked list', await js(`!document.querySelector('#empty-parked').classList.contains('hidden') && document.querySelector('#empty-parked').textContent.includes('(1)')`));
      await js('window.__asterismTest.completedModal()');
      await sleep(200);
      check('the completed history leaves parked panes out', await js(`document.querySelectorAll('#modal .done-row').length`) === archived().filter(e => !e.parked).length);
      await js('window.__asterismTest.parkedModal()');
      await sleep(200);
      check('the parked list shows it with Resume', await js(`document.querySelector('#modal h2').textContent.startsWith('Parked') && document.querySelectorAll('#modal .done-row').length === 1 && document.querySelector('#modal .cm-open').textContent === 'Resume'`));
      const peSummary = parkedList()[0].summary;
      await shot('12-parked.png');
      await js(`document.querySelector('#modal .cm-open').click()`);
      await sleep(500);
      const resumed = (await js('window.__asterismTest.state()')).order.slice(-1)[0];
      const rr = manager.get(resumed);
      check('Resume starts a new Claude pane with the summary', rr && rr.kind === 'claude' && rr.cwd === pe.cwd && (rr.appendSystemPrompt || '').includes(peSummary) && !rr.resume, rr && { cwd: rr.cwd, resume: rr.resume });
      check('…and takes it off the parked list', await waitFor(() => parkedList().length === 0));
      await js(`window.__asterismTest.closePane(${JSON.stringify(resumed)}, { force: true })`);
      await setSummaries(false);
    }
    if (process.platform !== 'win32') await syncTest(claudeCfg);
  }

  /** Syncs a project through a stand-in tailnet, with this code playing the part of a second PC. */
  async function syncTest(claudeCfg) {
    const { SaveStore } = require('./savepoint');
    const { SyncManager } = require('./sync');
    const { SyncServer } = require('../server/sync-server');
    const { memoryDir } = require('./memory');
    const base = fs.realpathSync(fs.mkdtempSync(path.join(app.getPath('temp'), 'asterism-sync-')));
    const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', cwd, ...a], { encoding: 'utf8' }).trim();
    const repo = path.join(base, 'shop');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'cart.js'), 'one\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'init');
    const net = path.join(base, 'status.json');
    fs.writeFileSync(net, JSON.stringify({ BackendState: 'Running', Self: { ID: 'n0', UserID: 1, DNSName: 'laptop.tail.ts.net.', TailscaleIPs: ['127.0.0.1'] }, Peer: { a: { ID: 'n1', UserID: 1, DNSName: 'homeserver.tail.ts.net.', Online: true, TailscaleIPs: ['127.0.0.1'] } } }));
    process.env.ASTERISM_FAKE_TAILSCALE = net;
    process.env.ASTERISM_SYNC_PORT = '47399';
    const syncServer = new SyncServer({ root: path.join(base, 'server root') });
    fs.mkdirSync(syncServer.root);

    const click = sel => js(`document.querySelector(${JSON.stringify(sel)}).click()`);
    const textOf = sel => js(`document.querySelector(${JSON.stringify(sel)})?.textContent || ''`);
    const transcript = sid => path.join(claudeCfg, 'projects', 'fake', `${sid}.jsonl`);
    const say = (sid, uuid, text) => fs.appendFileSync(transcript(sid), JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: text } }) + '\n');
    const tone = id => js(`document.querySelector('.pane[data-id="${id}"] .pane-btn.sync').dataset.tone`);

    await js(`window.__asterismTest.createProject({ name: 'shop', dir: ${JSON.stringify(repo)}, adopt: false })`);
    const id = await js(`window.__asterismTest.newPane(${JSON.stringify({ kind: 'claude', name: 'cart', cwd: repo })})`);
    await waitFor(() => stateOf(id) === 'idle');
    const sid = manager.get(id).status.sessionId;
    say(sid, 'u1', 'fix the cart total');
    fs.writeFileSync(path.join(repo, 'cart.js'), 'one\nuncommitted\n');

    await click('#btn-sync');
    check('with no server running, the sync window says to open it', await waitFor(() => js(`/No machine on your tailnet is running Asterism Server/.test(document.querySelector('#modal').textContent)`)), await textOf('#modal'));
    await syncServer.start();
    await click('#sy-rescan');
    check('a running server is found on the tailnet', await waitFor(() => js(`document.querySelector('#sy-node')?.textContent === 'homeserver'`)), await textOf('#modal'));
    check('…and names this PC after its Tailscale name', await js(`document.querySelector('#sy-pc').value === 'laptop'`));
    await shot('13-sync-setup.png');
    await click('#sy-connect');
    check('connecting offers to sync the project', await waitFor(() => js(`!!document.querySelector('#sy-enable:not(:disabled)')`)), await textOf('#modal'));
    await click('#sy-enable');
    check('turning sync on saves the pane\'s folder', await waitFor(() => js(`document.querySelector('#modal .sync-state')?.dataset.tone === 'good'`)), await textOf('#modal'));
    await shot('14-sync-on.png');
    await click('#sy-close');
    check('…and the pane shows it', await waitFor(async () => await tone(id) === 'good'), await tone(id));

    const project = Object.values(store.data.projects).find(p => p.name === 'shop');
    const remote = new SyncManager({ store, manager, dir: path.join(base, 'pc2'), getEnv: async () => process.env }).server().repo(project.sync.id);
    const pc2 = new SaveStore(path.join(base, 'pc2', 'store.git'));
    await pc2.init();
    const desktop = path.join(base, 'desktop');
    git(base, 'clone', '-q', repo, desktop);
    /** The second PC takes the latest save point, adds a message and an edit, and saves. */
    const desktopSaves = async (uuid, prompt, code) => {
      await pc2.fetch(remote);
      const [{ oid }] = await pc2.refs('refs/asterism/server/');
      const prev = await pc2.read(oid);
      fs.writeFileSync(path.join(desktop, 'cart.js'), code);
      const cap = await pc2.capture(desktop);
      const body = Buffer.concat([(await pc2.session(oid, sid)).body, Buffer.from(JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: prompt } }) + '\n')]);
      const panes = prev.meta.panes.map(p => ({ ...p, lastUuid: uuid, lastPrompt: prompt }));
      const next = await pc2.commit(cap, { parents: [oid], meta: { ...prev.meta, path: desktop, pc: { id: 'pc2', name: 'desktop' }, at: Date.now(), panes }, sessions: [{ id: sid, body, files: [] }] });
      cap.discard();
      await pc2.push(remote, next, `folders/${(await pc2.refs('refs/asterism/server/'))[0].name.split('/').pop()}`);
    };
    const hold = () => textOf('.pane-hold .sync-card');

    await desktopSaves('u2', 'add cart tests', 'one\ndesktop\n');
    powerMonitor.emit('suspend');
    powerMonitor.emit('resume');
    check('waking covers the pane with the newer work', await waitFor(async () => /desktop has newer work/.test(await hold())), await hold());
    check('…showing what the other PC did', /add cart tests/.test(await hold()) && /1 file changed/.test(await hold()), await hold());
    await shot('15-sync-newer.png');
    await js(`window.asterism.write(${JSON.stringify(id)}, 'work typed while held\\r')`);
    await sleep(400);
    check('…and the pane takes no input', stateOf(id) === 'idle', stateOf(id));
    await click('.pane-hold [data-choice="remote"]');
    const paneNow = async () => (await js('window.__asterismTest.state()')).order[0];
    check('Update restarts the pane on the same conversation', await waitFor(async () => { const n = await paneNow(); return n !== id && stateOf(n) === 'idle' && manager.get(n).status.sessionId === sid; }), await paneNow());
    const id2 = await paneNow();
    check('…with the other PC\'s code and messages', fs.readFileSync(path.join(repo, 'cart.js'), 'utf8') === 'one\ndesktop\n' && /add cart tests/.test(fs.readFileSync(transcript(sid), 'utf8')));
    check('…in the same place, still named and no longer covered', await waitFor(async () => !(await hold())) && manager.get(id2).name === 'cart' && (await js('window.__asterismTest.state()')).order.length === 1);
    check('…and Claude is told the folder moved', (manager.get(id2).appendSystemPrompt || '').includes(desktop), manager.get(id2).appendSystemPrompt);

    await waitFor(async () => await tone(id2) === 'good');
    await desktopSaves('u3', 'ship it', 'one\ndesktop again\n');
    say(sid, 'u4', 'laptop idea');
    fs.writeFileSync(path.join(repo, 'cart.js'), 'one\nlaptop\n');
    type(id2, 'done\r');
    check('a finished turn finds work on both PCs', await waitFor(async () => /changed here and on desktop/.test(await hold())), await hold());
    check('…and shows both versions', /laptop idea/.test(await hold()) && /ship it/.test(await hold()), await hold());
    await shot('16-sync-conflict.png');
    await click('.pane-hold [data-choice="both"]');
    check('Keep both opens the other version beside this one', await waitFor(async () => (await js('window.__asterismTest.state()')).order.length === 2), (await js('window.__asterismTest.state()')).order);
    const other = (await js('window.__asterismTest.state()')).order.find(x => x !== id2);
    check('…in its own worktree', manager.get(other)?.cwd === `${repo}-desktop` && fs.readFileSync(path.join(`${repo}-desktop`, 'cart.js'), 'utf8') === 'one\ndesktop again\n' && fs.readFileSync(path.join(repo, 'cart.js'), 'utf8') === 'one\nlaptop\n', manager.get(other)?.cwd);
    check('…and both end up saved', await waitFor(async () => await tone(id2) === 'good' && await tone(other) === 'good'), [await tone(id2), await tone(other)]);
    await shot('17-sync-both.png');

    await click(`.pane[data-id="${id2}"] .pane-btn.sync`);
    await waitFor(() => js(`!!document.querySelector('#sy-history')`));
    await click('#sy-history');
    check('the history lists save points from both PCs', await waitFor(() => js(`(() => { const t = document.querySelector('#modal .completed')?.textContent || ''; return /desktop/.test(t) && /Latest/.test(t); })()`)), await textOf('#modal'));
    await shot('18-sync-history.png');
    await click('#sy-close');

    const memory = memoryDir(repo);
    const note = path.join(memory, 'testing.md');
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(note, 'Run npm test.\n');
    await click('#btn-sync');
    await waitFor(() => js(`!!document.querySelector('#sy-now:not(:disabled)')`));
    await click('#sy-now');
    check('Claude\'s memory is saved too', await waitFor(async () => /Claude's memory1 note/.test(await textOf('#modal .completed'))), await textOf('#modal'));
    await pc2.fetch(remote);
    const [shared] = await pc2.refs('refs/asterism/server-memory/');
    const theirs = new Map([['testing.md', await pc2.putBlob(Buffer.from('Run npm test and the self-test.\n'))]]);
    await pc2.push(remote, await pc2.commitNotes(theirs, { parents: [shared.oid], meta: { pc: { name: 'desktop' } } }), `memory/${shared.name.split('/').pop()}`);
    fs.writeFileSync(note, 'Run npm test twice.\n');
    await waitFor(() => js(`!!document.querySelector('#sy-now:not(:disabled)')`));
    await click('#sy-now');
    check('a note edited on both PCs shows both versions', await waitFor(async () => /twice/.test(await textOf('.sync-notes')) && /and the self-test/.test(await textOf('.sync-notes'))), await textOf('#modal'));
    check('…and leaves this PC\'s alone until one is picked', fs.readFileSync(note, 'utf8') === 'Run npm test twice.\n');
    check('…and turns the toolbar ☁ amber', await js(`document.querySelector('#btn-sync').dataset.tone === 'warn'`));
    await sleep(300);
    await shot('19-sync-memory.png');
    await click('[data-note][data-pick="remote"]');
    check('…and picking the other PC\'s puts it in place', await waitFor(async () => fs.readFileSync(note, 'utf8') === 'Run npm test and the self-test.\n' && !await js(`!!document.querySelector('[data-note]')`)), await textOf('#modal'));
    await click('#sy-close');

    await syncServer.stop();
    await click('#btn-sync');
    await waitFor(() => js(`!!document.querySelector('#sy-now:not(:disabled)')`));
    await click('#sy-now');
    check('a server that has been closed is named', await waitFor(() => js(`/isn't answering on homeserver/.test(document.querySelector('.sync-problem')?.textContent || '')`)), await textOf('#modal'));
    await shot('20-sync-problem.png');
    await click('#sy-close');
    for (const p of [id2, other]) await js(`window.__asterismTest.closePane(${JSON.stringify(p)}, { force: true })`);
    fs.rmSync(base, { recursive: true, force: true });
  }

  // README screenshots: four fake Claude panes in different states, inside a project. No shell
  // panes, so no user prompt (username, hostname) ends up in the images.
  async function shotsMode() {
    const fake = path.join(__dirname, '..', '..', 'test', 'fake-claude.js');
    store.setSettings({ claudeCommand: `${process.env.ASTERISM_NODE || 'node'} ${fake}`, notifyDesktop: false, sound: false, theme: 'asterism' });
    const base = path.join(app.getPath('temp'), 'asterism-shots');
    const names = ['api-server', 'web-client', 'infra', 'docs'];
    for (const n of names) fs.mkdirSync(path.join(base, n), { recursive: true });
    await js(`window.__asterismTest.applyTheme('asterism')`);
    await js(`window.__asterismTest.createProject({ name: 'acme', dir: ${JSON.stringify(base)}, adopt: false })`);
    await sleep(400);
    const ids = [];
    for (const n of names) ids.push(await js(`window.__asterismTest.newPane(${JSON.stringify({ kind: 'claude', name: n, cwd: path.join(base, n) })})`));
    check('four panes', await waitFor(() => ids.every(id => stateOf(id) === 'idle')), ids.map(stateOf));
    type(ids[0], 'work Refactor the auth middleware and add tests\r');
    type(ids[1], 'work Fix the flaky login test\r');
    await waitFor(() => stateOf(ids[1]) === 'working');
    type(ids[1], 'perm\r');
    type(ids[2], 'work Update the terraform module\r');
    await waitFor(() => stateOf(ids[2]) === 'working');
    type(ids[2], 'done\r');
    check('states set', await waitFor(() => stateOf(ids[0]) === 'working' && stateOf(ids[1]) === 'permission' && stateOf(ids[2]) === 'ready'), ids.map(stateOf));
    await js(`window.__asterismTest.focusPane(${JSON.stringify(ids[3])})`);
    await sleep(1500);
    await shot('screenshot.png');
    await js('window.__asterismTest.settingsModal()');
    await sleep(300);
    await js(`document.querySelector('#modal .theme-card[data-theme="tokyo-night"]').click()`);
    await sleep(500);
    await shot('themes.png');
    await js(`document.querySelector('#set-cancel').click()`);
  }

  async function realTest() {
    store.setSettings({ claudeCommand: 'claude', notifyDesktop: false, sound: false });
    const cwd = process.env.ASTERISM_REAL_CWD || app.getPath('temp');
    const id = await js(`window.__asterismTest.newPane(${JSON.stringify({ kind: 'claude', name: 'real', cwd, args: (process.env.ASTERISM_REAL_ARGS || '').split(' ').filter(Boolean) })})`);
    const started = await waitFor(() => manager.get(id).status.hooksSeen, 45000);
    check('real claude fires SessionStart', started, stateOf(id));
    await sleep(2500);
    await shot('real-01-started.png');
    // Accept the folder-trust dialog if it is showing.
    const screen = await js('window.__asterismTest.state().panes[0].screen');
    if (/trust/i.test(screen)) { manager.write(id, '\r'); await sleep(2000); }
    // Newline test: Shift+Enter equivalent (ESC CR) should not submit.
    manager.write(id, 'Reply with exactly the word PONG');
    await sleep(300);
    manager.write(id, '\r');
    const working = await waitFor(() => stateOf(id) === 'working', 15000);
    check('real UserPromptSubmit → working', working, stateOf(id));
    // Measure output cadence while working (validates the 30s stall heuristic).
    const gaps = [];
    let last = manager.get(id).status.lastOutputAt;
    const t0 = Date.now();
    while (stateOf(id) === 'working' && Date.now() - t0 < 60000) {
      await sleep(100);
      const now = manager.get(id).status.lastOutputAt;
      if (now !== last) { gaps.push(now - last); last = now; }
    }
    check('real Stop → ready', stateOf(id) === 'ready', { state: stateOf(id), reply: manager.get(id).status.lastReply });
    check('real last reply captured', /PONG/.test(manager.get(id).status.lastReply || ''), manager.get(id).status.lastReply);
    check('output cadence while working', true, { maxGapMs: Math.max(0, ...gaps), samples: gaps.length });
    results[results.length - 1].detail = { maxGapMs: Math.max(0, ...gaps), samples: gaps.length };
    await sleep(500);
    await shot('real-02-ready.png');
    manager.write(id, 'abc\x1b\rdef');
    await sleep(600);
    const scr = await js('window.__asterismTest.state().panes[0].screen');
    check('ESC CR inserts newline without submitting', stateOf(id) !== 'working' && /abc/.test(scr) && /def/.test(scr), scr.split('\n').slice(-12).join('\n'));
    await shot('real-03-newline.png');
    manager.write(id, '\x15\x15'); // clear input
  }
}

module.exports = { run };
