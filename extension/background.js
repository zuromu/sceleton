// The part of Sceleton that runs in the background.
//
// Every 30 minutes it checks SCeLE, updates the number on the toolbar icon,
// sets up deadline reminders and tells you when something new shows up.

import { syncCore, syncContents, markCourseSeen } from './lib/data.js';
import { setHtmlParser } from './lib/scele.js';
import * as store from './lib/store.js';
import { now, rel, safeName, HOUR, DAY, stripHtml } from './lib/util.js';
import { writeVault, writeVaultFile, vaultNames, withoutDate } from './lib/vault.js';
import { renderSemester } from './lib/export.js';
import { checkForUpdate } from './lib/update.js';

const REFRESH = 'refresh';
const DASHBOARD = chrome.runtime.getURL('app/index.html');

// ------------------------------------------------------------ HTML parsing helper

let offscreenReady = null;

function ensureOffscreen() {
  // Only one offscreen page may exist, so everyone shares one "create" call.
  offscreenReady ||= (async () => {
    const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (existing.length) return;
    try {
      await chrome.offscreen.createDocument({
        url: 'offscreen/offscreen.html',
        reasons: ['DOM_PARSER'],
        justification: 'Read SCeLE course pages to spot newly uploaded material',
      });
    } catch (e) {
      if (!/single offscreen/i.test(String(e))) throw e;
    }
  })().catch((e) => { offscreenReady = null; throw e; });
  return offscreenReady;
}

setHtmlParser(async (kind, html) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    await ensureOffscreen();
    try {
      const res = await chrome.runtime.sendMessage({ target: 'offscreen', kind, html });
      if (res?.ok) return res.data;
      throw new Error(res?.error || 'Could not read the page');
    } catch (e) {
      // The page may have been closed by Chrome, or not be listening yet.
      if (!/Receiving end|message port closed/i.test(String(e)) || attempt === 2) throw e;
      offscreenReady = null;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  return null;
});

// Runs jobs one at a time, in order.
function line() {
  let queue = Promise.resolve();
  return (job) => {
    const run = queue.then(job, job);
    queue = run.catch(() => {});
    return run;
  };
}
const serial = line(); // everything that writes course pages
const reminding = line(); // everything that plans or sends a reminder

// ------------------------------------------------------------ refreshing

let running = null;

function refresh({ force = false } = {}) {
  if (running) return running;
  running = (async () => {
    const settings = await store.getSettings();
    const res = await syncCore();
    if (res.ok) {
      // First, because reading every course page can take minutes on a slow day.
      await scheduleReminders(res.events, settings);
      if (settings.notifyInbox) {
        for (const n of res.newInbox.slice(0, 3)) {
          notify(`inbox|${n.id}`, {
            title: n.subject,
            message: stripHtml(n.text).slice(0, 180),
            url: n.url,
          });
        }
      }
      try {
        const tracked = store.trackedCourses(res.courses, settings);
        const { added } = await serial(() => syncContents(tracked, { force, maxAge: force ? 0 : 2 * HOUR }));
        if (settings.notifyMaterials && added.length) notifyMaterials(added);
      } catch (e) {
        console.warn('Sceleton: course pages', e);
      }
      await syncVault(settings);
    } else {
      // Logged out or offline: the deadlines we know are still coming.
      await scheduleReminders((await store.get('events', {})).list || [], settings);
    }
    await updateBadge();
    return res;
  })().finally(() => { running = null; });
  return running;
}

// The markdown files for a notes app (see lib/vault.js). Never throws.
async function syncVault(settings) {
  if (!settings.vaultExport) return;
  try {
    const db = await store.getMany(['events', 'done', 'courses', 'grades']);
    const visible = store.visibleEvents(db.events?.list, db.done || {}, settings);
    await writeVault(visible, settings, store);
    const courses = store.trackedCourses(db.courses?.list, settings);
    const semester = renderSemester({ courses, db, settings });
    // "in 3 hours" style wording changes by itself, so only the day counts here.
    await writeVaultFile('semester.md', semester, settings, store,
      `${Math.floor(now() / DAY)}|${visible.map((e) => `${e.id}@${e.time}`).join(',')}|${JSON.stringify(db.grades?.list || [])}`);
  } catch (e) {
    console.warn('Sceleton: vault files', e);
  }
}

function ensureAlarm() {
  chrome.alarms.get(REFRESH, (a) => {
    if (!a) chrome.alarms.create(REFRESH, { periodInMinutes: 30 });
  });
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  ensureAlarm();
  if (reason === 'install') chrome.tabs.create({ url: DASHBOARD });
  if (reason === 'update') store.set('updatedTo', chrome.runtime.getManifest().version);
  refresh();
  checkForUpdate({ force: reason === 'update' });
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  refresh();
  checkForUpdate();
});

// ------------------------------------------------------------ reminders

// Chrome drops alarms when the extension updates, and may do so when the browser
// restarts. So what is planned is written down too, and a reminder whose time went by
// without an alarm is sent the next time we get here.
const scheduleReminders = (events, settings) => reminding(async () => {
  const [done, planned] = await Promise.all([store.get('done', {}), store.get('planned', {})]);
  const next = {};
  const alarms = await chrome.alarms.getAll();
  await Promise.all(alarms.filter((a) => a.name.startsWith('remind|')).map((a) => chrome.alarms.clear(a.name)));
  for (const e of store.visibleEvents(events, done, settings)) {
    const missed = [];
    for (const h of settings.reminders) {
      const name = `remind|${e.id}|${h}`;
      const when = (e.time - h * HOUR) * 1000;
      if (when > Date.now()) {
        chrome.alarms.create(name, { when });
        next[name] = true;
      } else if (planned[name]) missed.push(h);
    }
    // One is enough when the 24 hour and the 3 hour reminder were both missed.
    if (missed.length && e.time > now()) await remind(String(e.id), Math.min(...missed));
  }
  await store.set('planned', next);
});

async function remind(eventId, hours) {
  const [{ list = [] } = {}, done, settings] = await Promise.all([
    store.get('events', {}), store.get('done', {}), store.getSettings(),
  ]);
  const e = list.find((x) => String(x.id) === eventId);
  if (!e || done[e.id] || settings.hiddenTypes.includes(e.modname)) return;
  const left = e.time - now();
  if (left <= 0) return; // Chrome sets off old alarms when it opens, too late to be of use
  notify(`event|${e.id}|${hours}`, {
    title: left < HOUR ? `${e.name} is due ${rel(e.time)}` : `Due ${rel(e.time)}: ${e.name}`,
    message: e.course,
    url: e.url,
    urgent: left < 3 * HOUR,
  });
  updateBadge();
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === REFRESH) {
    refresh();
    checkForUpdate(); // at most once a day
  }
  else if (a.name.startsWith('remind|')) {
    const [, id, h] = a.name.split('|');
    reminding(async () => {
      if (!(await store.get('planned', {}))[a.name]) return; // already sent
      await remind(id, Number(h));
      await store.update('planned', (p) => { delete p[a.name]; return p; });
    });
  }
});

// ------------------------------------------------------------ notifications

async function notify(id, { title, message, url, urgent = false, buttons }) {
  await chrome.storage.session.set({ [`n:${id}`]: url || DASHBOARD });
  chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: 'icons/128.png',
    title: title || 'Sceleton',
    message: message || '',
    priority: urgent ? 2 : 0,
    requireInteraction: urgent,
    ...(buttons ? { buttons } : {}),
  });
}

function notifyMaterials(added) {
  const byCourse = {};
  for (const m of added) (byCourse[m.courseId] ||= []).push(m);
  for (const [courseId, items] of Object.entries(byCourse)) {
    const course = items[0].course;
    notify(`fresh|${courseId}|${now()}`, {
      title: items.length === 1 ? `New in ${course}` : `${items.length} new things in ${course}`,
      message: items.length === 1
        ? `${items[0].name} (${items[0].section})`
        : items.slice(0, 3).map((m) => m.name).join(', ') + (items.length > 3 ? ', ...' : ''),
      url: `${DASHBOARD}#/courses/${courseId}`,
      buttons: [{ title: 'Open course' }, { title: 'Mark as seen' }],
    });
  }
}

chrome.notifications.onButtonClicked.addListener(async (id, button) => {
  const [kind, courseId] = id.split('|');
  if (kind === 'fresh' && button === 1) {
    await markCourseSeen(Number(courseId));
    chrome.notifications.clear(id);
    chrome.storage.session.remove(`n:${id}`);
    return;
  }
  const key = `n:${id}`;
  chrome.tabs.create({ url: (await chrome.storage.session.get(key))[key] || DASHBOARD });
  chrome.notifications.clear(id);
  chrome.storage.session.remove(key);
});

chrome.notifications.onClicked.addListener(async (id) => {
  const key = `n:${id}`;
  const url = (await chrome.storage.session.get(key))[key] || DASHBOARD;
  chrome.tabs.create({ url });
  chrome.notifications.clear(id);
  chrome.storage.session.remove(key);
});

// ------------------------------------------------------------ toolbar badge

async function updateBadge() {
  const { events = {}, done = {}, auth = {} } = await store.getMany(['events', 'done', 'auth']);
  const settings = await store.getSettings();
  if (auth.status === 'loggedout') {
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.action.setBadgeBackgroundColor({ color: '#7A8296' });
    await chrome.action.setTitle({ title: 'Sceleton: log in to SCeLE to see your deadlines' });
    return;
  }
  const visible = store.visibleEvents(events.list, done, settings);
  const windowSecs = settings.badge === '3d' ? 3 * DAY : DAY;
  const soon = visible.filter((e) => e.time < now() + windowSecs);
  const urgent = soon.some((e) => e.time < now() + DAY);
  const text = settings.badge === 'off' || !soon.length ? '' : String(soon.length);
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color: urgent ? '#E0482C' : '#E8A530' });
  if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: urgent ? '#FFFFFF' : '#1B2235' });
  const span = settings.badge === '3d' ? 'the next 3 days' : 'the next 24 hours';
  await chrome.action.setTitle({
    title: soon.length ? `Sceleton: ${soon.length} due in ${span}` : 'Sceleton: nothing due soon',
  });
}

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.done || changes.settings) {
    updateBadge();
    const { events = {} } = await store.getMany(['events']);
    const settings = await store.getSettings();
    scheduleReminders(events.list || [], settings);
    syncVault(settings);
  }
});

// ------------------------------------------------------------ downloads

// When we don't know a file's name in advance (it comes from SCeLE when the
// download starts), we remember which folder it should go into here.
const pendingFolders = new Map();

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  // Our own markdown files. Matched by address, or failing that (some browsers
  // shorten long data: addresses) the one that has been waiting longest.
  let vaultKey = vaultNames.has(item.url) ? item.url : null;
  if (!vaultKey && item.byExtensionId === chrome.runtime.id && item.url.startsWith('data:text/markdown')) {
    vaultKey = vaultNames.keys().next().value ?? null;
  }
  if (vaultKey) {
    const filename = vaultNames.get(vaultKey);
    vaultNames.delete(vaultKey);
    return suggest({ filename, conflictAction: 'overwrite' });
  }
  const folder = pendingFolders.get(item.url);
  if (!folder) return suggest();
  pendingFolders.delete(item.url);
  suggest({ filename: `${folder}/${safeName(item.filename)}`, conflictAction: 'uniquify' });
});

// Which file key goes with which download, so it can be remembered once the
// file has really arrived (see onChanged below).
const downloadKeys = new Map();

async function downloadFiles(files) {
  const settings = await store.getSettings();
  const root = safeName(settings.downloadFolder || 'SCeLE');
  let started = 0;
  for (const f of files) {
    const folder = [root, ...f.folder.map(safeName)].join('/');
    const opts = { url: f.url, conflictAction: 'uniquify', saveAs: false };
    if (f.name) opts.filename = `${folder}/${safeName(f.name)}`;
    else pendingFolders.set(f.url, folder);
    try {
      const id = await chrome.downloads.download(opts);
      downloadKeys.set(id, f.key);
      chrome.storage.session.set({ [`dl:${id}`]: f.key });
      started++;
    } catch (e) {
      console.warn('Sceleton: download failed', f, e);
    }
  }
  return started;
}

// A file counts as downloaded only when it arrived whole and is not SCeLE's
// login page (which comes back as "200 OK" when the session has ended).
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state || delta.state.current === 'in_progress') return;
  const sessionKey = `dl:${delta.id}`;
  const key = downloadKeys.get(delta.id) ?? (await chrome.storage.session.get(sessionKey))[sessionKey];
  if (!key) return;
  downloadKeys.delete(delta.id);
  chrome.storage.session.remove(sessionKey);
  if (delta.state.current !== 'complete') return;
  const [item] = await chrome.downloads.search({ id: delta.id });
  if (item && /^text\/html/i.test(item.mime || '') && !/\.html?$/i.test(item.filename)) {
    await chrome.downloads.removeFile(delta.id).catch(() => {});
    await chrome.downloads.erase({ id: delta.id });
    return;
  }
  await serial(() => store.update('downloaded', (d) => { d[key] = now(); return d; }));
});

// ------------------------------------------------------------ messages from pages

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.target === 'offscreen') return;
  if (msg.type === 'refresh') {
    refresh({ force: !!msg.force }).then(reply);
    return true;
  }
  if (msg.type === 'sync-course') {
    store.get('courses', { list: [] })
      .then(({ list }) => {
        const c = list.find((x) => x.id === msg.id);
        if (!c) throw new Error('Course not found');
        return serial(() => syncContents([c], { force: true }));
      })
      .then(() => reply({ ok: true }))
      .catch((e) => reply({ ok: false, error: e.name === 'NotLoggedIn' ? 'You are logged out of SCeLE.' : e.message }));
    return true;
  }
  if (msg.type === 'page-logged-in') {
    store.get('auth', {}).then((a) => {
      if (a.status !== 'ok' || a.at < now() - 15 * 60) refresh();
    });
  }
  if (msg.type === 'download') {
    downloadFiles(msg.files).then((n) => reply({ started: n }));
    return true;
  }
  if (msg.type === 'vault-file') {
    store.getSettings()
      .then((settings) => settings.vaultExport && writeVaultFile(msg.path, msg.text, settings, store, withoutDate(msg.text)))
      .then((how) => reply({ ok: true, how: how || 'unchanged' }))
      .catch((e) => reply({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'check-update') {
    checkForUpdate({ force: true }).then(reply);
    return true;
  }
  if (msg.type === 'reload-extension') {
    chrome.runtime.reload();
    return;
  }
  if (msg.type === 'open-dashboard') {
    chrome.tabs.create({ url: `${DASHBOARD}${msg.hash || ''}` });
  }
});

chrome.commands.onCommand.addListener((cmd) => {
  if (cmd === 'open-dashboard') chrome.tabs.create({ url: DASHBOARD });
});
