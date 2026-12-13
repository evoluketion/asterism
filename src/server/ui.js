const $ = id => document.getElementById(id);
const api = window.server;
let typed = false;

const when = at => (at ? new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'nothing saved yet');

function show(s) {
  $('name').textContent = document.title = s.appName;
  $('status').dataset.state = s.state;
  $('headline').textContent = {
    setup: 'Choose a folder to start', waiting: s.problem ? 'Waiting…' : 'Starting…', running: `Ready for your PCs, as ${s.name}`,
  }[s.state];
  $('detail').textContent = {
    setup: 'Your PCs\' conversations and code are saved there.',
    waiting: s.problem?.replace(/, then try again\.$/, '. This starts by itself once it\'s connected.') || 'Checking Tailscale.',
    running: `In Asterism on your other PCs, click ☁ and pick ${s.name}. ${s.tray ? 'You can close this window; the server keeps running in the tray.' : 'Keep this window open; you can minimise it.'}`,
  }[s.state];
  if (!typed) $('root').value = s.root || s.defaultRoot;
  $('use').disabled = $('root').value === s.root;
  $('projects').replaceChildren(...(s.projects.length ? s.projects.map(p => {
    const row = document.createElement('div');
    row.className = 'project';
    const name = document.createElement('b');
    name.textContent = p.name;
    const last = document.createElement('span');
    last.className = 'muted';
    last.textContent = [when(p.savedAt), p.from].filter(Boolean).join(' · ');
    row.append(name, last);
    return row;
  }) : [Object.assign(document.createElement('span'), { className: 'muted', textContent: 'None yet. They appear here when a PC starts syncing one.' })]));
  $('clients').textContent = s.clients.length ? `Connected since opening: ${s.clients.map(c => c.name).join(', ')}` : '';
  $('tray').checked = s.tray;
  $('version').textContent = `v${s.version}`;
}

async function use(root) {
  const { error } = await api.setRoot(root);
  $('error').textContent = error || '';
  $('error').classList.toggle('hidden', !error);
  if (!error) typed = false;
  show(await api.state());
}

$('root').addEventListener('input', () => { typed = true; $('use').disabled = !$('root').value.trim(); });
$('root').addEventListener('keydown', e => { if (e.key === 'Enter' && !$('use').disabled) use($('root').value.trim()); });
$('use').onclick = () => use($('root').value.trim());
$('browse').onclick = async () => { const dir = await api.pick($('root').value); if (dir) use(dir); };
$('tray').onchange = () => api.setTray($('tray').checked);
$('quit').onclick = () => api.quit();
api.onChanged(show);
api.state().then(show);
