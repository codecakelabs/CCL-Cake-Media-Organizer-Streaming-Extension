'use strict';
// Admin dialog: accounts and the folders and playlists each user may see. Uses h() from app.js.
const dialog = $('#admin');

async function send(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error((await res.json()).error);
}

/** Every location and folder that holds videos, as grantable entries. */
function allFolders() {
  return data.locations.flatMap((l) => {
    const paths = new Set(['']);
    for (const v of data.videos.filter((x) => x.locationId === l.id)) {
      const parts = v.folder ? v.folder.split('/') : [];
      parts.forEach((_, i) => paths.add(parts.slice(0, i + 1).join('/')));
    }
    return [...paths].sort().map((path) => ({
      locationId: l.id, path, label: path ? path.split('/').pop() : l.name, depth: path ? path.split('/').length : 0,
    }));
  });
}

const button = (label, onclick, cls = '') => h('button', { type: 'button', class: cls, onclick }, label);

async function listUsers() {
  const res = await fetch('/api/users');
  if (!res.ok) return location.reload();
  const users = await res.json();
  dialog.replaceChildren(h('h2', {}, 'Users'),
    h('ul', {}, users.map((u) => h('li', {},
      h('span', {}, u.name, ' ', h('small', {}, u.role === 'admin' ? 'Admin' : u.folders.length ? 'User' : 'User, no folders yet')),
      button('Edit', () => editUser(u))))),
    h('p', { class: 'actions' }, button('Add user', () => editUser(), 'primary'), button('Close', () => dialog.close())));
}

function editUser(user) {
  const name = h('input', { placeholder: 'Name', maxlength: 40, required: '', autocomplete: 'off' });
  const password = h('input', { type: 'password', autocomplete: 'new-password', minlength: 8,
    placeholder: user ? 'New password (blank keeps the current one)' : 'Password, at least 8 characters' });
  const role = h('select', { 'aria-label': 'Role' }, h('option', { value: 'user' }, 'User'), h('option', { value: 'admin' }, 'Admin'));
  name.value = user?.name || '';
  role.value = user?.role || 'user';
  password.required = !user;

  const own = new Set(); // ticked by hand, as opposed to included by a parent
  const boxes = allFolders().map((folder) => {
    const box = h('input', { type: 'checkbox' });
    if (user?.folders.some((f) => f.locationId === folder.locationId && f.path === folder.path)) own.add(box);
    return { folder, box, label: h('label', { style: { paddingLeft: `${folder.depth * 18}px` } }, box, folder.label) };
  });
  const within = (child, parent) => child.locationId === parent.locationId && child.path !== parent.path
    && (!parent.path || child.path.startsWith(`${parent.path}/`));
  // A ticked folder includes its subfolders, so show them as ticked and fixed.
  const refresh = () => boxes.forEach(({ folder, box }) => {
    const inherited = boxes.some((p) => own.has(p.box) && within(folder, p.folder));
    box.disabled = inherited;
    box.checked = inherited || own.has(box);
  });
  boxes.forEach(({ box }) => box.addEventListener('change', () => { own[box.checked ? 'add' : 'delete'](box); refresh(); }));
  refresh();

  const folders = h('fieldset', {}, h('legend', {}, 'Folders this user can see'), boxes.map((b) => b.label));
  const lists = data.playlists.map((p) => {
    const box = h('input', { type: 'checkbox' });
    box.checked = Boolean(user?.playlists.includes(p.id));
    return { id: p.id, box, label: h('label', {}, box, p.name) };
  });
  const playlists = h('fieldset', {}, h('legend', {}, 'Playlists this user can see'),
    lists.length ? lists.map((l) => l.label) : h('small', {}, 'No playlists yet.'),
    h('div', {}, h('small', {}, 'Only videos in their folders are shown.')));
  const showFolders = () => { folders.hidden = playlists.hidden = role.value === 'admin'; };
  role.addEventListener('change', showFolders);
  showFolders();

  const error = h('p', { class: 'error', role: 'alert' });
  const run = async (action) => {
    error.textContent = '';
    try {
      await action();
      // Own role or name may have changed.
      if (user?.id === data.user.id) return location.reload();
      await listUsers();
    } catch (e) { error.textContent = e.message; }
  };
  const save = () => send('/api/users', {
    id: user?.id, name: name.value, password: password.value, role: role.value,
    folders: boxes.filter((b) => own.has(b.box) && !b.box.disabled).map(({ folder }) => ({ locationId: folder.locationId, path: folder.path })),
    playlists: lists.filter((l) => l.box.checked).map((l) => l.id),
  });

  dialog.replaceChildren(h('h2', {}, user ? `Edit ${user.name}` : 'Add user'),
    h('form', { onsubmit: (e) => { e.preventDefault(); run(save); } },
      name, password, role, folders, playlists, error,
      h('div', { class: 'actions' },
        h('button', { class: 'primary' }, 'Save'), button('Cancel', listUsers),
        user ? button('Delete', () => confirm(`Delete ${user.name}?`) && run(() => send('/api/users/delete', { id: user.id }))) : null)));
}

$('#manage').addEventListener('click', async () => {
  await load(); // pick up new folders
  await listUsers();
  dialog.showModal();
});
