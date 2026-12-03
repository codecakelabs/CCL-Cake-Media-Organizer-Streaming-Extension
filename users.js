'use strict';
// Accounts, passwords and which folders and playlists each user may see.
const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);
const MIN_PASSWORD = 8;
const ROLES = ['admin', 'user'];

/** An error whose message is safe to show in the browser. */
const invalid = (message) => Object.assign(new Error(message), { status: 400 });

async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: (await scrypt(password, salt, 32)).toString('hex') };
}

const publicUser = ({ id, name, role, folders, playlists = [] }) => ({ id, name, role, folders, playlists });

/** `list` is kept in the extension's config; `save` persists it. */
function createUsers(list, save) {
  const byId = (id) => list.find((u) => u.id === id);
  const byName = (name) => list.find((u) => u.name.toLowerCase() === String(name).trim().toLowerCase());
  const admins = () => list.filter((u) => u.role === 'admin');
  let dummy;

  async function verify(name, password) {
    const user = byName(name);
    // Hash even for unknown names so timing does not reveal which names exist.
    const stored = user || (dummy ||= await hashPassword(crypto.randomBytes(16).toString('hex')));
    const { hash } = await hashPassword(String(password), stored.salt);
    const ok = crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(stored.hash, 'hex'));
    return ok && user && byId(user.id) ? user : null;
  }

  /** Creates a user, or updates the one with `input.id`. A blank password keeps the old one. */
  async function put(input) {
    const name = String(input.name || '').trim();
    const password = String(input.password || '');
    const { role } = input;
    if (!name || name.length > 40) throw invalid('Enter a name of up to 40 characters.');
    if (!ROLES.includes(role)) throw invalid('Choose Admin or User.');
    if (!list.length && role !== 'admin') throw invalid('The first account must be an admin.');
    if ((!input.id || password) && password.length < MIN_PASSWORD) throw invalid(`Use a password of at least ${MIN_PASSWORD} characters.`);
    const secret = password ? await hashPassword(password) : {};

    // Checked after hashing, so two requests at once cannot both pass.
    const existing = input.id ? byId(input.id) : null;
    if (input.id && !existing) throw invalid('That user no longer exists.');
    if (byName(name) && byName(name) !== existing) throw invalid('That name is already used.');
    if (existing?.role === 'admin' && role !== 'admin' && admins().length === 1) throw invalid('Keep at least one admin.');

    // Admins see everything, so only users carry folder and playlist lists.
    const folders = role === 'admin' || !Array.isArray(input.folders) ? [] : input.folders
      .filter((f) => f && Number.isInteger(f.locationId) && typeof f.path === 'string')
      .map(({ locationId, path }) => ({ locationId, path }));
    const playlists = role === 'admin' || !Array.isArray(input.playlists) ? [] : input.playlists.filter(Number.isInteger);
    const user = existing || { id: crypto.randomUUID() };
    Object.assign(user, { name, role, folders, playlists }, secret);
    if (!existing) list.push(user);
    save();
    return user;
  }

  function remove(id) {
    const user = byId(id);
    if (!user) throw invalid('That user no longer exists.');
    if (user.role === 'admin' && admins().length === 1) throw invalid('Keep at least one admin.');
    list.splice(list.indexOf(user), 1);
    save();
  }

  return { byId, verify, put, remove, count: () => list.length, all: () => list.map(publicUser) };
}

/** `folder` is relative to its location. A grant covers its subfolders. */
const canSee = (user, locationId, folder) => user.role === 'admin' || user.folders.some((f) =>
  f.locationId === locationId && (!f.path || folder === f.path || folder.startsWith(`${f.path}/`)));

module.exports = { createUsers, canSee, publicUser };
