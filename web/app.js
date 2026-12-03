'use strict';
// Web client. Library text only ever reaches the page as text nodes.
const $ = (s) => document.querySelector(s);
const PAGE = 120;
let data;
let view = { title: 'All videos', criteria: [], text: '', folder: null, playlist: null };
let shown = [];
let limit = PAGE;
let queue = [];
let index = 0;
let converted = false; // current video is being transcoded
let offset = 0; // transcode start point, seconds
let setupMode = false; // no accounts yet

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v);
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

const time = (ms) => {
  const s = Math.round((ms || 0) / 1000);
  const mm = Math.floor(s / 60) % 60;
  const ss = String(s % 60).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
};

async function load() {
  const res = await fetch('/api/library');
  if (res.status === 401) return showLogin(await res.json());
  data = await res.json();
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#manage').hidden = data.user.role !== 'admin';
  $('#logout').title = `Signed in as ${data.user.name}`;
  renderSide();
  render();
}

function showLogin({ setup, local }) {
  setupMode = Boolean(setup);
  $('#login').hidden = false;
  $('#app').hidden = true;
  $('#login-help').textContent = !setupMode ? 'Sign in with the account your admin gave you.'
    : local ? 'Create the first admin account. Use a password of at least 8 characters.'
      : 'No accounts yet. On the computer running the app, click Open here under Extensions.';
  for (const el of [$('#name'), $('#password'), $('#login-button')]) el.hidden = setupMode && !local;
  $('#password').autocomplete = setupMode ? 'new-password' : 'current-password';
  $('#login-button').textContent = setupMode ? 'Create admin' : 'Sign in';
}

$('#login').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#login-error').textContent = '';
  const res = await fetch(setupMode ? '/api/setup' : '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: $('#name').value.trim(), password: $('#password').value }),
  });
  if (!res.ok) return ($('#login-error').textContent = (await res.json()).error);
  $('#password').value = '';
  load();
});

// Reloading drops everything the previous account had loaded.
$('#logout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  location.reload();
});

function show(next) {
  view = { criteria: [], text: $('#search').value, folder: null, playlist: null, ...next };
  limit = PAGE;
  $('#app').classList.remove('open');
  renderSide();
  render();
  scrollTo(0, 0);
}

function results() {
  const ctx = { tags: data.tags };
  let list = Query.filter(data.videos, { match: view.match, criteria: view.criteria, text: view.text }, ctx);
  if (view.folder) {
    const { location, path } = view.folder;
    list = list.filter((v) => v.locationId === location && (!path || v.folder === path || v.folder.startsWith(`${path}/`)));
  }
  if (view.playlist) {
    const allowed = new Map(list.map((v) => [v.id, v]));
    return view.playlist.items.filter((i) => allowed.has(i.videoId)).map((i) => ({ video: allowed.get(i.videoId), startMs: i.startMs, endMs: i.endMs }));
  }
  return Query.sort(list, 'name').map((video) => ({ video }));
}

function row(iconName, label, count, active, onclick, depth = 0, colour) {
  return h('button', { class: `row ${active ? 'on' : ''}`, style: { paddingLeft: `${10 + depth * 14}px` }, onclick },
    colour ? h('i', { style: { background: colour } }) : icon(iconName), h('span', {}, label), count != null && h('small', {}, String(count)));
}

function folderRows() {
  return data.locations.flatMap((l) => {
    const videos = data.videos.filter((v) => v.locationId === l.id);
    const folders = new Set();
    for (const v of videos) {
      const parts = v.folder ? v.folder.split('/') : [];
      parts.forEach((_, i) => folders.add(parts.slice(0, i + 1).join('/')));
    }
    const active = (p) => view.folder?.location === l.id && view.folder.path === p;
    return [
      row('hardDrive', l.name, videos.length, active(''), () => show({ title: l.name, folder: { location: l.id, path: '' } })),
      ...[...folders].sort().map((p) => row('folder', p.split('/').pop(),
        videos.filter((v) => v.folder === p || v.folder.startsWith(`${p}/`)).length, active(p),
        () => show({ title: p, folder: { location: l.id, path: p } }), p.split('/').length)),
    ];
  });
}

function tagRows(parent = null, depth = 0) {
  return data.tags.filter((t) => t.parentId === parent).flatMap((t) => {
    const set = Query.withDescendants(data.tags, [t.id]);
    return [
      row(null, t.name, data.videos.filter((v) => v.tags.some((x) => set.has(x))).length, view.tag === t.id,
        () => show({ title: `Tag: ${t.name}`, tag: t.id, criteria: [{ field: 'tag', op: 'contains', value: t.id }] }), depth, t.color),
      ...tagRows(t.id, depth + 1),
    ];
  });
}

function renderSide() {
  const builtIn = [
    ['video', 'All videos', []],
    ['clock', 'Recent', [{ field: 'added', value: 7 }]],
    ['visibility', 'Unwatched', [{ field: 'watched', value: false }]],
    ['heart2', 'Favourites', [{ field: 'favourite', value: true }]],
    ['tag', 'Untagged', [{ field: 'tag', op: 'untagged' }]],
  ];
  const head = (name, text) => h('h3', {}, icon(name), text);
  $('#side').replaceChildren(
    ...builtIn.map(([i, name, criteria]) => row(i, name, null, view.title === name, () => show({ title: name, criteria }))),
    head('folder', 'Folders'), ...folderRows(),
    head('tag', 'Tags'), ...tagRows(),
    data.searches.length ? head('bookmark', 'Saved searches') : '',
    ...data.searches.map((s) => row('bookmark', s.name, null, view.title === s.name,
      () => show({ ...s.query, title: s.name, text: s.query.text || '' }))),
    data.playlists.length ? head('list', 'Playlists') : '',
    ...data.playlists.map((p) => row('list', p.name, p.items.length, view.playlist?.id === p.id,
      () => show({ title: p.name, playlist: p }))),
  );
}

function card(entry, i) {
  const v = entry.video;
  const tags = v.tags.map((id) => data.tags.find((t) => t.id === id)).filter(Boolean);
  return h('button', { class: 'card', onclick: () => play(shown, i) },
    h('span', { class: 'thumb' },
      v.poster ? h('img', { src: `/poster/${v.id}?v=${v.poster}`, loading: 'lazy', alt: '' }) : icon('film'),
      Query.resolutionLabel(v) && h('b', {}, Query.resolutionLabel(v)),
      h('em', {}, entry.startMs != null ? `from ${time(entry.startMs)}` : time(v.durationMs))),
    h('span', { class: 'name' }, v.name),
    h('span', { class: 'pills' }, tags.map((t) => h('i', { style: { borderColor: t.color } }, t.name))));
}

function render() {
  shown = results();
  $('#heading').textContent = `${view.title} (${shown.length})`;
  $('#grid').replaceChildren(...(shown.length ? shown.slice(0, limit).map(card) : [h('p', {}, 'No videos here.')]));
  $('#more').hidden = shown.length <= limit;
}

// ---- player -----------------------------------------------------------------

const video = $('#video');
const current = () => queue[index];

function play(entries, at) {
  if (!entries.length) return;
  queue = entries.slice();
  index = at;
  $('#player').hidden = false;
  start();
}

function start() {
  const { video: v, startMs } = current();
  converted = false;
  offset = 0;
  $('#title').textContent = v.name;
  video.src = `/video/${v.id}`;
  if (startMs) video.addEventListener('loadedmetadata', () => { video.currentTime = startMs / 1000; }, { once: true });
  video.play().catch(() => {});
  renderInfo();
}

/** Falls back to server-side conversion when the browser cannot decode the file. */
function convert(from) {
  converted = true;
  offset = from;
  video.src = `/transcode/${current().video.id}?start=${from.toFixed(1)}`;
  video.play().catch(() => {});
  renderInfo();
}

function renderInfo() {
  const v = current().video;
  const jump = (seconds) => (converted ? convert(seconds) : (video.currentTime = seconds));
  $('#info').replaceChildren(
    h('p', {}, `${index + 1} / ${queue.length}`,
      ...v.tags.map((id) => data.tags.find((t) => t.id === id)).filter(Boolean).map((t) => h('i', { style: { borderColor: t.color } }, t.name))),
    // A converted stream has no seek bar of its own, so offer one.
    converted ? h('label', {}, `Converting. Jump to ${time(offset * 1000)}`,
      h('input', { type: 'range', min: 0, max: Math.floor((v.durationMs || 0) / 1000), value: Math.floor(offset), onchange: (e) => convert(Number(e.target.value)) })) : '',
    ...v.markers.map((m) => h('button', { onclick: () => jump(m.timeMs / 1000) }, icon('mapPin'), `${time(m.timeMs)} ${m.label}`)),
    v.notes ? h('p', {}, v.notes) : '');
}

function step(by) {
  const next = index + by;
  if (next < 0 || next >= queue.length) return;
  index = next;
  start();
}

function stop() {
  video.pause();
  video.removeAttribute('src');
  video.load();
  $('#player').hidden = true;
}

video.addEventListener('error', () => { if (video.getAttribute('src') && !converted) convert((current().startMs || 0) / 1000); });
video.addEventListener('loadedmetadata', () => { if (!converted && !video.videoWidth) convert(0); });
video.addEventListener('ended', () => step(1));
video.addEventListener('timeupdate', () => {
  const end = current()?.endMs;
  if (end != null && (video.currentTime + offset) * 1000 >= end) {
    if (index + 1 < queue.length) step(1);
    else video.pause();
  }
});

$('#back').onclick = stop;
$('#prev').onclick = () => step(-1);
$('#next').onclick = () => step(1);
$('#play-all').onclick = () => play(shown, 0);
$('#shuffle').onclick = () => play(Query.shuffle(shown), 0);
$('#menu').onclick = () => $('#app').classList.toggle('open');
$('#more').onclick = () => { limit += PAGE; render(); };
$('#search').oninput = (e) => { view.text = e.target.value; limit = PAGE; render(); };
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#player').hidden) stop(); });

load();
