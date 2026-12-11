'use strict';
const $ = (s, el = document) => el.querySelector(s);

/** Tiny DOM builder. Only ever uses textContent, so config values can't inject markup. */
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : String(kid));
  return e;
}

const S = {
  tunnels: [], settings: {}, states: {}, types: {}, filter: '',
  collapsed: new Set(JSON.parse(localStorage.getItem('collapsed') || '[]')),
};

const stateOf = (id) => S.states[id] || { state: 'stopped' };
const isActive = (id) => ['starting', 'running', 'reconnecting', 'stopping'].includes(stateOf(id).state);

function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return hh ? `${hh}h ${mm}m` : mm ? `${mm}m ${ss}s` : `${ss}s`;
}

function subtitle(t, st) {
  switch (st.state) {
    case 'running': return `Connected → localhost:${st.localPort}`;
    case 'starting': return 'Connecting… (a browser sign-in may be required)';
    case 'stopping': return 'Stopping…';
    case 'reconnecting': case 'error': return st.message || (st.state === 'error' ? 'Failed' : 'Reconnecting…');
    default: {
      const to = t.mode === 'iap-direct' ? `${t.instance}:${t.remotePort}` : `${t.remoteHost}:${t.remotePort}`;
      return `localhost:${t.localPort || 'auto'} → ${to}`;
    }
  }
}

// ---- rendering -------------------------------------------------------------------
function render() {
  const list = $('#list');
  list.replaceChildren();
  const q = S.filter.trim().toLowerCase();
  const items = S.tunnels.filter((t) => !q || `${t.label} ${t.group} ${t.project} ${t.instance} ${t.remoteHost}`.toLowerCase().includes(q));

  if (!S.tunnels.length) {
    list.append(h('div', { class: 'empty' },
      h('div', {}, 'No tunnels yet.'),
      h('div', {}, 'Add one with “+ Add tunnel”, or import a config file in Settings.'),
      h('div', { class: 'muted' }, 'See examples/config.example.json in the repository.')));
  }

  const groups = new Map();
  items.forEach((t) => { if (!groups.has(t.group)) groups.set(t.group, []); groups.get(t.group).push(t); });
  for (const [g, ts] of groups) {
    const collapsed = S.collapsed.has(g) && !q;
    const anyActive = ts.some((t) => isActive(t.id));
    list.append(h('div', { class: 'ghead', onclick: () => toggleGroup(g) },
      h('span', { class: 'caret' }, collapsed ? '▸' : '▾'), g, h('span', { class: 'muted' }, `(${ts.length})`),
      h('span', { class: 'gbtns', onclick: (e) => e.stopPropagation() },
        h('button', { onclick: () => startGroup(g, ts) }, 'Start all'),
        anyActive && h('button', { onclick: () => api.stopGroup(g) }, 'Stop all'))));
    if (!collapsed) ts.forEach((t) => list.append(row(t)));
  }
  const dup = S.tunnels.filter((t) => t.localPort && S.tunnels.some((o) => o !== t && o.localPort === t.localPort));
  const banner = $('#banner');
  banner.hidden = !S.warnings?.length && !dup.length;
  banner.textContent = [...(S.warnings || []), dup.length ? 'Some tunnels share a local port; only one of them can run at a time.' : ''].filter(Boolean).join(' ');
  fillGroups();
  tickUptime();
}

const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const trafficTitle = (s) => `${s.connections} open, ${s.total} total. Received ${fmtBytes(s.bytesIn)}, sent ${fmtBytes(s.bytesOut)}`;

function healthBadge(hl) {
  if (hl.ok) return h('span', { class: 'badge ok', title: 'End-to-end health check passed' }, hl.ms != null ? `${hl.ms} ms` : 'healthy');
  return h('span', { class: 'badge warn', title: `Health check failed: ${hl.detail || ''}` }, `no response ${hl.fails}`);
}

function row(t) {
  const st = stateOf(t.id);
  const on = st.state === 'running';
  const busy = ['starting', 'reconnecting'].includes(st.state);
  const sub = subtitle(t, st);
  const el = h('div', { class: `row ${st.state}` },
    h('span', { class: 'dot' }),
    h('div', { class: 'info' },
      h('div', { class: 'name' }, t.label,
        h('span', { class: 'badge' }, (S.types[t.type] || {}).label || t.type),
        t.protected && h('span', { class: 'badge prod' }, 'PROD'),
        t.autoStart && h('span', { class: 'badge auto', title: 'Opens when the app starts' }, 'AUTO'),
        on && h('span', { class: 'badge uptime', 'data-since': st.since, 'data-stop': st.autoStopAt || '', 'data-idle': st.idleAt || '' }, ''),
        on && st.health && healthBadge(st.health),
        on && st.stats && st.stats.connections > 0 && h('span', { class: 'badge', title: trafficTitle(st.stats) }, `${st.stats.connections} conn`)),
      h('div', { class: 'sub', title: sub }, sub)),
    on && h('button', { onclick: () => copyStrings(t.id, 'url') }, 'Copy URL'),
    h('button', {
      class: on || busy ? 'danger' : 'primary', disabled: st.state === 'stopping',
      onclick: () => (on || busy ? api.stop(t.id) : start(t)),
    }, on ? 'Stop' : busy ? 'Cancel' : 'Open tunnel'),
    h('button', { class: 'icon', title: 'More', onclick: (e) => openMenu(e, t) }, '⋯'));
  return el;
}

function fillGroups() {
  const dl = $('#groups');
  dl.replaceChildren(...[...new Set(S.tunnels.map((t) => t.group))].map((g) => h('option', { value: g })));
}

function tickUptime() {
  document.querySelectorAll('.uptime').forEach((el) => {
    const since = Number(el.dataset.since), stop = Number(el.dataset.stop), idle = Number(el.dataset.idle);
    el.textContent = fmtDuration(Date.now() - since)
      + (stop ? ` · closes in ${fmtDuration(stop - Date.now())}` : '')
      + (idle ? ` · idle close in ${fmtDuration(idle - Date.now())}` : '');
  });
}

function toggleGroup(g) {
  S.collapsed.has(g) ? S.collapsed.delete(g) : S.collapsed.add(g);
  localStorage.setItem('collapsed', JSON.stringify([...S.collapsed]));
  render();
}

// ---- actions ---------------------------------------------------------------------
function askReason(names) {
  return new Promise((resolve) => {
    const dlg = $('#dlg-reason'), input = $('#reason-input'), err = $('#reason-err');
    $('#reason-names').textContent = names.join(', ');
    input.value = ''; err.textContent = '';
    let result = null;
    const form = $('#form-reason');
    const onSubmit = (e) => {
      const v = input.value.trim();
      if (S.settings.requireReason && v.length < 3) { e.preventDefault(); err.textContent = 'Please enter a short reason (at least 3 characters).'; return; }
      result = v;
    };
    form.addEventListener('submit', onSubmit);
    $('#reason-cancel').onclick = () => dlg.close();
    dlg.addEventListener('close', () => { form.removeEventListener('submit', onSubmit); resolve(result); }, { once: true });
    dlg.showModal(); input.focus();
  });
}
async function start(t) {
  let reason = '';
  if (t.protected) {
    reason = await askReason([t.label]);
    if (reason === null) return;
  }
  const r = await api.start(t.id, reason);
  if (r && !r.ok) alert(r.error);
}
async function startGroup(g, ts) {
  const todo = ts.filter((t) => !isActive(t.id));
  const prod = todo.filter((t) => t.protected);
  let reason = '';
  if (prod.length) {
    reason = await askReason(prod.map((t) => t.label));
    if (reason === null) return;
  }
  for (const t of todo) {
    const r = await api.start(t.id, t.protected ? reason : '');
    if (r && !r.ok) { alert(r.error); break; }
  }
}
async function copyStrings(id, kind) {
  const s = await api.strings(id);
  if (s) api.copy(kind === 'url' ? s.url : s.hostPort);
}
async function showLog(t) {
  $('#log-title').textContent = `Log: ${t.label}`;
  $('#log-body').textContent = (await api.log(t.id)) || 'No output yet.';
  $('#dlg-log').showModal();
  const body = $('#log-body'); body.scrollTop = body.scrollHeight;
}
async function remove(t) {
  if (!confirm(`Delete “${t.label}”?`)) return;
  const r = await api.deleteTunnel(t.id);
  S.tunnels = r.tunnels; render();
}

// ---- row menu --------------------------------------------------------------------
function openMenu(ev, t) {
  ev.stopPropagation();
  const m = $('#menu');
  const on = stateOf(t.id).state === 'running';
  const item = (label, fn, disabled) => h('button', { disabled, onclick: () => { closeMenu(); fn(); } }, label);
  m.replaceChildren(
    item('Copy host:port', () => copyStrings(t.id, 'hostPort'), !on),
    item('Copy connection URL', () => copyStrings(t.id, 'url'), !on),
    item('Open in default client', () => api.openClient(t.id), !on || t.type === 'other'),
    h('hr'),
    item('View log', () => showLog(t)),
    item('Edit…', () => openEdit(t)),
    item('Duplicate…', () => openEdit({ ...t, id: '', label: `${t.label} copy`, localPort: 0 })),
    h('hr'),
    item('Delete', () => remove(t), isActive(t.id)));
  m.hidden = false;
  const r = ev.currentTarget.getBoundingClientRect();
  m.style.top = `${Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8)}px`;
  m.style.left = `${Math.max(8, r.right - m.offsetWidth)}px`;
}
const closeMenu = () => { $('#menu').hidden = true; };
document.addEventListener('click', closeMenu);
addEventListener('blur', closeMenu);

// ---- edit dialog -----------------------------------------------------------------
const form = $('#form-edit');
let editingId = '';

function syncMode() {
  const direct = form.mode.value === 'iap-direct';
  form.querySelector('[data-for="ssh-forward"]').hidden = direct;
  form.instance.previousSibling.textContent = direct ? 'VM instance' : 'VM instance (bastion)';
}

function openEdit(t) {
  const isNew = !t;
  const v = t || { type: 'postgres', mode: 'ssh-forward', remotePort: 5432, localPort: 0, autoStopMinutes: 0, idleStopMinutes: 0, group: '' };
  discovered = [];
  $('#disc-status').textContent = '';
  editingId = v.id || '';
  $('#edit-title').textContent = isNew ? 'Add tunnel' : v.id ? 'Edit tunnel' : 'Duplicate tunnel';
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') el.checked = !!v[el.name];
    else el.value = el.name === 'localPort' && !v.localPort ? '' : v[el.name] ?? '';
  }
  form.querySelectorAll('[data-err]').forEach((e) => { e.textContent = ''; });
  syncMode();
  $('#dlg-edit').showModal();
  form.label.focus();
}

form.mode.addEventListener('change', syncMode);
form.type.addEventListener('change', () => {
  const p = (S.types[form.type.value] || {}).port;
  if (p) form.remotePort.value = p;
});
$('#edit-cancel').onclick = () => $('#dlg-edit').close();
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = {};
  for (const el of form.elements) if (el.name) data[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  data.id = editingId;
  const r = await api.saveTunnel(data);
  form.querySelectorAll('[data-err]').forEach((x) => { x.textContent = (r.errors || {})[x.dataset.err] || ''; });
  if (r.ok) { S.tunnels = r.tunnels; $('#dlg-edit').close(); render(); }
});

// ---- discovery -------------------------------------------------------------------
let discovered = [];
async function discover(btn, fn) {
  const status = $('#disc-status');
  btn.disabled = true; status.textContent = 'Asking gcloud…';
  try { await fn(status); } finally { btn.disabled = false; }
}
$('#disc-projects').onclick = (e) => discover(e.currentTarget, async (status) => {
  const r = await api.projects();
  if (!r.ok) return (status.textContent = r.error);
  $('#dl-projects').replaceChildren(...r.projects.map((p) => h('option', { value: p })));
  status.textContent = `${r.projects.length} project(s) found. Start typing in the project field.`;
});
$('#disc-vms').onclick = (e) => discover(e.currentTarget, async (status) => {
  const r = await api.instances(form.project.value.trim());
  if (!r.ok) return (status.textContent = r.error);
  discovered = r.instances;
  $('#dl-instances').replaceChildren(...r.instances.map((i) => h('option', { value: i.name }, `${i.zone} · ${i.status} · ${i.ip}`)));
  status.textContent = `${r.instances.length} VM(s) found. Pick one in the instance field; the zone is filled in for you.`;
});
form.instance.addEventListener('change', () => {
  const m = discovered.find((i) => i.name === form.instance.value.trim());
  if (m) { form.zone.value = m.zone; }
});

// ---- activity log ----------------------------------------------------------------
async function loadActivity() {
  const q = $('#act-filter').value.trim().toLowerCase();
  const rows = (await api.audit()).filter((e) => !q || `${e.label} ${e.event} ${e.project} ${e.detail}`.toLowerCase().includes(q));
  const body = $('#act-body');
  if (!rows.length) return body.replaceChildren(h('p', { class: 'muted' }, 'No activity yet.'));
  body.replaceChildren(h('table', {},
    h('thead', {}, h('tr', {}, ['Time', 'Tunnel', 'Event', 'Details'].map((c) => h('th', {}, c)))),
    h('tbody', {}, rows.map((e) => h('tr', {},
      h('td', {}, new Date(e.ts).toLocaleString()),
      h('td', {}, e.label || e.id, e.prod ? ' (PROD)' : ''),
      h('td', { class: `ev-${e.event}` }, e.event),
      h('td', {}, [e.port ? `:${e.port}` : '', e.reason ? `Reason: ${e.reason}` : '', e.detail || ''].filter(Boolean).join(' · ')))))));
}
$('#btn-activity').onclick = () => { $('#dlg-activity').showModal(); loadActivity(); };
$('#act-refresh').onclick = loadActivity;
$('#act-filter').addEventListener('input', loadActivity);
$('#act-close').onclick = () => $('#dlg-activity').close();
$('#act-folder').onclick = () => api.openAudit();
$('#act-csv').onclick = () => api.exportAudit();

document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) { e.preventDefault(); $('#search').focus(); }
});

// ---- settings --------------------------------------------------------------------
const sform = $('#form-settings');
function openSettings() {
  for (const el of sform.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') el.checked = !!S.settings[el.name]; else el.value = S.settings[el.name] ?? '';
  }
  $('#dlg-settings').showModal();
}
sform.addEventListener('submit', async () => {
  const data = {};
  for (const el of sform.elements) if (el.name) data[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  data.maxReconnectAttempts = Number(data.maxReconnectAttempts);
  S.settings = await api.saveSettings(data);
});
$('#set-cancel').onclick = () => $('#dlg-settings').close();
$('#set-logs').onclick = () => api.openLogs();
$('#set-export').onclick = () => api.exportConfig();
$('#set-import').onclick = async () => {
  const r = await api.importConfig();
  if (r.canceled) return;
  if (!r.ok) return alert(r.error || 'Import failed');
  S.tunnels = r.tunnels; render();
  alert(`Imported ${r.added} tunnel(s).${r.warnings?.length ? '\n\n' + r.warnings.join('\n') : ''}`);
};

// ---- header ----------------------------------------------------------------------
async function refreshPreflight() {
  const el = $('#acct');
  const p = await api.preflight();
  el.classList.toggle('bad', !p.installed || !p.account);
  if (p.error) { el.classList.add('bad'); el.textContent = 'gcloud error. Click to retry'; el.title = p.error; el.style.cursor = 'pointer'; el.onclick = refreshPreflight; }
  else if (!p.installed) { el.textContent = 'gcloud not found'; el.title = 'Install the Google Cloud SDK, or set its path in Settings'; }
  else if (!p.account) { el.textContent = 'Not logged in. Click to login'; el.style.cursor = 'pointer'; el.onclick = login; }
  else { el.textContent = p.account; el.title = p.version; el.onclick = null; el.style.cursor = ''; }
}
async function login() {
  $('#acct').textContent = 'Waiting for browser login…';
  await api.login();
  refreshPreflight();
}

$('#btn-add').onclick = () => openEdit(null);
$('#btn-stopall').onclick = () => api.stopAll();
$('#btn-settings').onclick = openSettings;
$('#search').addEventListener('input', (e) => { S.filter = e.target.value; render(); });
$('#log-close').onclick = () => $('#dlg-log').close();
$('#log-copy').onclick = () => api.copy($('#log-body').textContent);

api.onState((st) => { S.states[st.id] = st; render(); });

(async () => {
  const init = await api.init();
  Object.assign(S, { tunnels: init.tunnels, settings: init.settings, states: init.states, types: init.types, warnings: init.warnings });
  form.type.replaceChildren(...Object.entries(S.types).map(([k, v]) => h('option', { value: k }, v.label)));
  $('#about').textContent = `IAP Tunnel v${init.version}`;
  render();
  refreshPreflight();
  setInterval(tickUptime, 1000);
  setInterval(refreshPreflight, 5 * 60 * 1000);
})();
