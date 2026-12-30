// A few weeks in random order, with the real background worker in a pretend Chrome: the
// browser opens and closes, SCeLE logs you out, deadlines come, move and go, you tick things
// off, and the worker is stopped in the middle of its work. Whatever the order, a deadline
// Sceleton knew about in time gets its reminder, and never one too many.
//
//   node dev/reminders_random.mjs                 60 stories
//   SEED=7 STORIES=500 node dev/reminders_random.mjs

import { registerHooks } from 'node:module';

const SEED = Number(process.env.SEED ?? 1);
const STORIES = Number(process.env.STORIES ?? 60);
const HOUR = 3600;

// Every start of the worker gets its own copy of the code, with its own `chrome` and clock.
const workers = (globalThis.sceletonWorkers = new Map());
registerHooks({
  resolve(name, context, next) {
    const found = next(name, context);
    const w = /[?]w=(\d+)$/.exec(context.parentURL ?? '')?.[1];
    return w && found.url.startsWith('file:') ? { ...found, url: `${found.url}?w=${w}` } : found;
  },
  load(url, context, next) {
    const w = /[?]w=(\d+)$/.exec(url)?.[1];
    if (!w) return next(url, context);
    const head = `const { chrome, Date, navigator, fetch, askScele } = globalThis.sceletonWorkers.get(${w});`;
    if (url.includes('/lib/scele.js')) {
      return { format: 'module', shortCircuit: true, source: `${head}
        export class NotLoggedIn extends Error {}
        export class Unavailable extends Error {}
        export const SCELE_URL = 'https://scele.example';
        const ask = (what) => async (...args) => {
          const answer = await askScele(what, args);
          if (answer === 'loggedout') throw new NotLoggedIn('logged out');
          return answer;
        };
        export const getSession = ask('session'), getEvents = ask('events'), getCourses = ask('courses'),
          getNotifications = ask('notifications'), getContents = ask('contents'), getGradeOverview = ask('grades'),
          getCourseGrades = ask('grades'), getAnnouncements = ask('news'), getAnnouncementsFromPages = ask('news'),
          getActivityText = ask('text');
        export const setHtmlParser = () => {}, PARSERS = {}, urls = {};` };
    }
    const file = next(url.replace(/[?]w=\d+$/, ''), { ...context, format: 'module' });
    return { ...file, format: 'module', shortCircuit: true, source: `${head}\n${file.source}` };
  },
});

/** mulberry32: the same seed is the same story. */
function createDice(seed) {
  let state = seed;
  const roll = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { upTo: (n) => Math.floor(roll() * n), chance: (p) => roll() < p, pick: (of) => of[Math.floor(roll() * of.length)] };
}

let lastWorker = 0;
const never = new Promise(() => {});
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function play(seed) {
  const dice = createDice(seed);
  const story = [];
  let clock = 1_800_000_000; // seconds
  const when = (t) => `${((t - 1_800_000_000) / HOUR).toFixed(1)}h`;
  const say = (line) => story.push(`${when(clock)}  ${line}`);

  // SCeLE.
  let lastId = 0;
  const deadlines = new Map();
  let loggedOut = false;
  let trouble = false;
  const add = () => {
    const id = (lastId += 1);
    deadlines.set(id, clock + 2 * HOUR + dice.upTo(120 * HOUR));
    say(`new deadline ${id} at ${when(deadlines.get(id))}`);
  };

  // Chrome. Local storage and (mostly) alarms outlive the browser.
  let local = {};
  let session = {};
  let alarms = new Map();
  let worker = null;
  let open = false;
  let asked = 0; // everything the worker asked for, so a story knows when all is quiet
  const sent = [];
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  const locks = new Map();
  function createWorker() {
    const id = (lastWorker += 1);
    const me = { id, stopped: false, listeners: {} };
    const guard = (work) => async (...args) => {
      if (me.stopped) return never;
      asked += 1;
      const answer = await work(...args);
      if (dice.chance(0.3)) await tick();
      return me.stopped ? never : answer;
    };
    const event = (name) => ({ addListener: (fn) => (me.listeners[name] = fn) });
    const area = (which, name) => ({
      get: guard((keys) => {
        const all = which();
        if (keys == null) return clone(all);
        const list = Array.isArray(keys) ? keys : [keys];
        return clone(Object.fromEntries(list.filter((k) => k in all).map((k) => [k, all[k]])));
      }),
      set: guard((items) => {
        Object.assign(which(), clone(items));
        const changes = Object.fromEntries(Object.keys(items).map((k) => [k, {}]));
        if (name === 'local') void fire('changed', changes, 'local');
      }),
      remove: guard((key) => { delete which()[key]; }),
      clear: guard(() => { local = {}; }),
    });
    const quiet = guard(() => undefined);
    const chrome = {
      runtime: {
        id: 'sceleton', getURL: (p) => `chrome-extension://sceleton/${p}`, getManifest: () => ({ version: '0.4.0' }),
        onInstalled: event('installed'), onStartup: event('startup'), onMessage: event('message'),
        getContexts: guard(() => []), sendMessage: quiet, reload: quiet,
      },
      offscreen: { createDocument: quiet },
      storage: { local: area(() => local, 'local'), session: area(() => session, 'session'), onChanged: event('changed') },
      alarms: {
        get: (name, reply) => reply(alarms.get(name)),
        getAll: guard(() => [...alarms].map(([name, a]) => ({ name, ...a }))),
        clear: guard((name) => alarms.delete(name)),
        create: (name, { when: at, periodInMinutes: every }) => {
          if (!me.stopped) alarms.set(name, { at: at ? at / 1000 : clock + every * 60, every });
        },
        onAlarm: event('alarm'),
      },
      notifications: {
        create: (name) => {
          if (me.stopped || !name.startsWith('event|')) return;
          const [, event, hours] = name.split('|').map(Number);
          const known = local.events?.list.find((e) => e.id === event);
          say(`  reminder ${event} (${hours}h)`);
          sent.push({ event, hours, at: clock, time: known?.time, done: !!local.done?.[event] });
        },
        clear: quiet, onClicked: event('clicked'), onButtonClicked: event('button'),
      },
      action: { setBadgeText: quiet, setBadgeBackgroundColor: quiet, setBadgeTextColor: quiet, setTitle: quiet },
      downloads: { onDeterminingFilename: event('filename'), onChanged: event('download'), download: quiet, search: guard(() => []) },
      tabs: { create: quiet },
      commands: { onCommand: event('command') },
    };
    const request = (name, task) => {
      const run = (locks.get(name) ?? Promise.resolve()).then(() => (me.stopped ? undefined : Promise.race([task(), me.death])));
      locks.set(name, run.catch(() => undefined));
      return run.then((value) => (me.stopped ? never : value));
    };
    me.death = new Promise((resolve) => (me.die = resolve));
    workers.set(id, {
      chrome,
      Date: class extends Date { static now() { return clock * 1000; } },
      navigator: { locks: { request } },
      fetch: guard(() => ({ ok: true, json: async () => ({ tag_name: 'v0.4.0', assets: [] }) })),
      askScele: guard(async (what) => {
        for (let i = dice.upTo(3); i > 0; i -= 1) await tick();
        if (loggedOut) return 'loggedout';
        if (trouble && dice.chance(0.5)) throw new Error('SCeLE is slow today');
        if (what === 'session') return { name: 'Budi', userid: 7 };
        if (what === 'events') {
          return [...deadlines].filter(([, time]) => time > clock - 14 * 24 * HOUR)
            .map(([id, time]) => ({ id, name: `Task ${id}`, course: 'C', courseId: 1, modname: 'assign', time, url: 'u' }));
        }
        if (what === 'courses') return [{ id: 1, shortname: 'C', fullname: 'Course' }];
        if (what === 'notifications') return { items: [], unread: 0 };
        if (what === 'contents') return { sections: [], via: 'api' };
        return [];
      }),
    });
    me.ready = import(`../extension/background.js?w=${id}`);
    return me;
  }
  const awake = async () => {
    if (!worker || worker.stopped) worker = createWorker();
    await worker.ready;
    return worker;
  };
  const stop = () => {
    if (!worker) return;
    worker.stopped = true;
    worker.die();
    workers.delete(worker.id);
    worker = null;
  };
  /** An event wakes the worker when it sleeps. */
  async function fire(name, ...args) {
    if (!open) return;
    const { listeners } = await awake();
    await listeners[name]?.(...args);
  }
  const quietDown = async () => {
    // Work that was cut off never ends, so what counts is that nothing happens any more.
    for (let calm = 0, last = -1; calm < 6; calm = asked === last ? calm + 1 : 0) {
      last = asked;
      await worker?.ready;
      await tick();
    }
  };

  /** When Sceleton first had each deadline as it is now, planned and not ticked off. */
  const since = new Map();
  const note = () => {
    const now = new Set();
    for (const { id, time } of local.events?.list ?? []) {
      if (local.done?.[id]) continue;
      now.add(`${id}@${time}`);
      if (!since.has(`${id}@${time}`)) since.set(`${id}@${time}`, clock);
    }
    for (const key of [...since.keys()]) if (!now.has(key)) since.delete(key);
  };
  const wrong = [];
  const check = () => {
    note();
    for (const [key, from] of since) {
      const [id, time] = key.split('@').map(Number);
      if (time <= clock) continue;
      const passed = [3, 24].find((h) => time - h * HOUR <= clock);
      if (!passed || from > time - passed * HOUR) continue;
      if (!sent.some((r) => r.event === id && r.at >= time - passed * HOUR))
        wrong.push(`no reminder for ${id}, due ${when(time)}, known since ${when(from)}`);
    }
  };

  /** Time goes by, and Chrome sets off every alarm on its way. */
  const pass = async (seconds) => {
    const until = clock + seconds;
    for (;;) {
      const next = open ? [...alarms].filter(([, a]) => a.at <= until).sort((a, b) => a[1].at - b[1].at)[0] : null;
      if (!next) break;
      const [name, alarm] = next;
      clock = Math.max(clock, alarm.at);
      if (alarm.every) alarm.at = clock + alarm.every * 60;
      else alarms.delete(name);
      void fire('alarm', { name });
      if (dice.chance(0.8)) { await quietDown(); check(); }
    }
    clock = until;
  };

  const careful = seed % 2 === 0; // no stops in the middle: then not one reminder too many
  const start = async (event) => {
    open = true;
    say('the browser opens');
    session = {};
    if (dice.chance(0.4)) alarms = new Map();
    void fire(event, { reason: 'install' });
    // Alarms from while it was closed go off at once, at any moment of the first refresh.
    for (let i = dice.upTo(40); i > 0; i -= 1) await tick();
    await pass(0);
  };
  const close = async () => {
    if (careful) await quietDown();
    open = false;
    say('the browser closes');
    stop();
  };
  for (let i = 0; i < 4; i += 1) add();
  await start('installed');
  await quietDown();
  check();
  for (let step = 0; step < 70; step += 1) {
    switch (dice.upTo(9)) {
      case 0: add(); break;
      case 1: {
        const id = dice.pick([...deadlines.keys()]);
        deadlines.set(id, Math.max(clock + 60, deadlines.get(id) + (dice.upTo(48) - 20) * HOUR));
        say(`deadline ${id} moves to ${when(deadlines.get(id))}`);
        break;
      }
      case 2: {
        const id = dice.pick([...deadlines.keys()]);
        if (!open || !local.events) break;
        say(`tick off ${id}`);
        const done = { ...local.done };
        if (done[id]) delete done[id]; else done[id] = clock;
        local.done = done;
        void fire('changed', { done: {} }, 'local');
        break;
      }
      case 3:
        loggedOut = dice.chance(0.3);
        trouble = dice.chance(0.3);
        say(`${loggedOut ? 'logged out' : 'logged in'}${trouble ? ', SCeLE has trouble' : ''}`);
        break;
      case 4:
      case 5:
        if (open) await close(); else await start('startup');
        break;
      case 6:
        if (careful) await quietDown();
        else for (let i = dice.upTo(12); i > 0; i -= 1) await tick();
        say('the worker is stopped');
        stop();
        break;
      default:
    }
    if (dice.chance(0.7)) { await quietDown(); if (open) check(); }
    await pass(dice.pick([10 * 60, HOUR, 3 * HOUR, 9 * HOUR]));
    await quietDown();
    if (open) { await pass(60); await quietDown(); check(); }
    if (wrong.length) break;
  }
  stop();

  for (const r of sent) {
    if (r.done) wrong.push(`reminder for ${r.event}, which was ticked off`);
    if (r.time <= r.at) wrong.push(`reminder for ${r.event} after its deadline`);
  }
  if (careful) {
    const seen = new Set();
    for (const r of sent) {
      const key = `${r.event} (${r.hours}h) for ${when(r.time)}`;
      if (seen.has(key)) wrong.push(`twice: ${key}`);
      seen.add(key);
    }
  }
  return { wrong, story, sent: sent.length };
}

let failed = 0;
let sent = 0;
for (let seed = SEED; seed < SEED + STORIES; seed += 1) {
  const played = await play(seed);
  sent += played.sent;
  if (!played.wrong.length) continue;
  failed += 1;
  if (failed <= Number(process.env.SHOW ?? 2)) console.log(`story ${seed}: ${played.wrong[0]}\n  ${played.story.slice(-40).join('\n  ')}`);
}
console.log(`${STORIES - failed} of ${STORIES} stories right, ${sent} reminders sent`);
process.exit(failed || !sent ? 1 : 0);
