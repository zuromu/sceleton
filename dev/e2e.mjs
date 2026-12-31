// End-to-end test: loads the dev build into a real Chromium, logs in to the
// fake SCeLE and checks that every part of Sceleton works. Also saves
// screenshots to docs/screenshots.
//
//   python3 dev/mock_scele.py &      (or with --limited)
//   node dev/build-dev.mjs
//   node dev/e2e.mjs [--limited] [--no-shots]

import { chromium } from 'playwright';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, 'build', 'extension');
const shots = join(here, '..', 'docs', 'screenshots');
const MOCK = 'http://127.0.0.1:8765';
const DOWNLOADS = mkdtempSync(join(tmpdir(), 'sceleton-dl-'));
const LIMITED = process.argv.includes('--limited');
const SHOTS = !process.argv.includes('--no-shots');
mkdirSync(shots, { recursive: true });

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${msg}`);
  if (!cond) failures++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'sceleton-')), {
  channel: 'chromium',
  headless: true,
  timezoneId: 'Asia/Jakarta',
  locale: 'en-GB',
  viewport: { width: 1360, height: 900 },
  deviceScaleFactor: 2,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});

let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent('serviceworker');
const id = sw.url().split('/')[2];
const APP = `chrome-extension://${id}/app/index.html`;
console.log(`Extension ${id}, mock ${LIMITED ? 'limited' : 'full'} API`);

const storage = (keys) => sw.evaluate((k) => chrome.storage.local.get(k), keys);
const refresh = () => sw.evaluate(() => new Promise((res) => {
  // Same path the alarm takes, via the message handler.
  chrome.runtime.sendMessage({ type: 'refresh' }, res);
  setTimeout(res, 15000);
}));
const sendFromPage = async (page, msg) => page.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await wait(100); }
  return false;
};

// ------------------------------------------------------------ 1. logged out
await wait(1500);
const welcome = ctx.pages().find((p) => p.url().startsWith(APP)) || await ctx.newPage();
if (!welcome.url().startsWith(APP)) await welcome.goto(APP);
await welcome.waitForSelector('.hello h1, .headline', { timeout: 15000 });
ok(await welcome.locator('.hello h1').count() === 1, 'shows the log in screen before logging in');
const auth0 = (await storage('auth')).auth;
ok(auth0?.status === 'loggedout', `background knows we are logged out (${auth0?.status})`);
ok(await sw.evaluate(() => chrome.action.getBadgeText({})) === '!', 'badge shows "!" when logged out');
if (SHOTS && !LIMITED) await welcome.screenshot({ path: join(shots, 'welcome.png') });

// ------------------------------------------------------------ 2. log in on the SCeLE site
const scelePage = await ctx.newPage();
await scelePage.goto(`${MOCK}/login/index.php`);
await scelePage.fill('#username', 'ahmad.hoesin');
await scelePage.fill('#password', 'pw');
await Promise.all([scelePage.waitForURL('**/my/'), scelePage.click('#loginbtn')]);
// the content script tells the background we logged in, which syncs
for (let i = 0; i < 40; i++) {
  const a = (await storage('auth')).auth;
  if (a?.status === 'ok') break;
  await wait(250);
}
const { auth, events, courses } = await storage(['auth', 'events', 'courses']);
ok(auth?.status === 'ok' && auth.name === 'Ahmad Hoesin', `synced after logging in on SCeLE (name: ${auth?.name})`);
ok(events?.list?.length === 13, `got all deadlines (${events?.list?.length})`);
ok(courses?.list?.length === 8, `got all courses (${courses?.list?.length})`);
ok(events.list.every((e) => e.cmid > 0), 'every deadline knows its activity id');

// the welcome tab should have switched to the dashboard by itself
await welcome.waitForSelector('.headline', { timeout: 10000 });
ok(true, 'dashboard updated itself after login');

// ------------------------------------------------------------ 3. background sync of course pages
for (let i = 0; i < 40; i++) {
  const c = (await storage('contents')).contents || {};
  if (Object.keys(c).length === 8) break;
  await wait(250);
}
const { contents, known } = await storage(['contents', 'known']);
ok(Object.keys(contents || {}).length === 8, `background read all 8 course pages (${Object.keys(contents || {}).length})`);
const via = [...new Set(Object.values(contents || {}).map((c) => c.via))];
ok(via.length === 1 && via[0] === (LIMITED ? 'page' : 'api'), `course pages came from the ${LIMITED ? 'HTML page' : 'API'} (${via})`);
ok(Object.keys(known || {}).length === 8, 'remembers what is on each course page');
const pbp = contents?.[101]?.sections || [];
ok(pbp.length === 9, `PBP has 9 sections (${pbp.length})`);
const slides = pbp[1]?.modules?.find((m) => m.modname === 'resource');
ok(slides && slides.files.length === 1, 'slides have a downloadable file');
if (!LIMITED) ok(slides.files[0].url.includes('/pluginfile.php/') && !slides.files[0].url.includes('/webservice/'), 'file links use the browser-friendly path');
const badge = await sw.evaluate(() => chrome.action.getBadgeText({}));
ok(badge === '3', `badge counts overdue + due within 24h (${badge})`);

// ------------------------------------------------------------ 3b. pick the courses you're actually taking
await welcome.goto(`${APP}#/home`);
await welcome.waitForSelector('.banner.tip');
ok(true, 'home suggests choosing courses');
await welcome.click('.banner.tip [data-act="pick-courses"]');
await welcome.waitForSelector('.pick-list');
ok(await welcome.locator('.pick-list input:checked').count() === 8, 'picker starts with every course ticked');
if (SHOTS && !LIMITED) await welcome.screenshot({ path: join(shots, 'picker.png') });
await welcome.click('.pick-list label:has-text("Advanced Programming") .toggle');
await welcome.click('.pick-list label:has-text("Machine Learning") .toggle');
await welcome.click('[data-pick-done]');
await wait(800);
const st = (await storage('settings')).settings;
ok(JSON.stringify(st.hiddenCourses.sort()) === '[107,108]', `hidden courses saved (${st.hiddenCourses})`);
ok(await welcome.locator('.banner.tip').count() === 0, 'tip goes away after choosing');
ok(await welcome.locator('text=ML assignment 2').count() === 0, 'deadlines from courses you are not taking disappear');
const badge2 = await sw.evaluate(() => chrome.action.getBadgeText({}));
ok(badge2 === '2', `badge ignores courses you are not taking (${badge2})`);
const rem2 = (await sw.evaluate(() => chrome.alarms.getAll())).filter((a) => a.name.startsWith('remind|'));
const mlEvent = (await storage('events')).events.list.find((e) => e.courseId === 108);
ok(!rem2.some((a) => a.name.startsWith(`remind|${mlEvent.id}|`)), 'no reminders for courses you are not taking');
const alarms = await sw.evaluate(() => chrome.alarms.getAll());
const reminders = alarms.filter((a) => a.name.startsWith('remind|'));
ok(reminders.length >= 10, `reminders scheduled (${reminders.length})`);
ok(alarms.some((a) => a.name === 'refresh' && a.periodInMinutes === 30), 'syncs every 30 minutes');

// ------------------------------------------------------------ 4. new material + new announcement
await fetch(`${MOCK}/__dev/add-material?course=101`, { method: 'POST' });
await fetch(`${MOCK}/__dev/add-notification`, { method: 'POST' });
await sw.evaluate(() => chrome.storage.local.get('contents').then(({ contents }) => {
  Object.values(contents).forEach((c) => { c.at = 0; });
  return chrome.storage.local.set({ contents });
}));
await sendFromPage(welcome, { type: 'refresh' });
const { fresh, inbox } = await storage(['fresh', 'inbox']);
ok(fresh?.[101]?.length === 1 && /Midterm review/.test(fresh[101][0].name), `spotted the new slides (${fresh?.[101]?.map((m) => m.name)})`);
ok(inbox?.unread === 3, `new announcement counted (${inbox?.unread} unread)`);
const notes = await sw.evaluate(() => chrome.notifications.getAll());
const noteIds = Object.keys(notes);
ok(noteIds.some((n) => n.startsWith('fresh|101')), 'notification for new material');
ok(noteIds.some((n) => n.startsWith('inbox|')), 'notification for new announcement');

// ------------------------------------------------------------ 5. dashboard pages
const app = welcome;
await app.goto(`${APP}#/home`);
await app.waitForSelector('.spine .vert');
const headline = await app.textContent('.headline');
ok(/due|overdue|Nothing|clear/.test(headline), `headline: "${headline}"`);
ok(await app.locator('.spine .vert').count() === 15, 'spine has 14 days plus an overdue vertebra');
ok(await app.locator('text=Attendance week 9').count() === 0, 'attendance is hidden by default');
ok(await app.locator('.stack .rows .row').count() >= 2, 'home shows new material and inbox');
if (SHOTS && !LIMITED) await app.screenshot({ path: join(shots, 'home.png'), fullPage: true });

// tick something off
const before = await sw.evaluate(() => chrome.action.getBadgeText({}));
await app.click('.row:has-text("Lab 6: Normalization") .tick');
await wait(400);
ok((await storage('done')).done && Object.keys((await storage('done')).done).length === 1, 'ticking off saves it');
const after = await sw.evaluate(() => chrome.action.getBadgeText({}));
ok(Number(after) === Number(before) - 1, `badge goes down after ticking off (${before} to ${after})`);
await app.click('.row:has-text("Lab 6: Normalization") .tick').catch(() => {});

// a double click ticks off one deadline, not also the one that moves up under the mouse
await wait(700);
const ticked = (await storage('done')).done || {};
const tickBox = await app.locator('.row:not(.done) .tick').nth(1).boundingBox();
for (const start = Date.now(); Date.now() - start < 400; await wait(80)) {
  await app.mouse.click(tickBox.x + tickBox.width / 2, tickBox.y + tickBox.height / 2);
}
await wait(700);
const more = Object.keys((await storage('done')).done).length - Object.keys(ticked).length;
ok(more === 1, `a double click ticks off one deadline (${more})`);
await sw.evaluate((done) => chrome.storage.local.set({ done }), ticked);

// deadlines page
await app.goto(`${APP}#/deadlines`);
await app.waitForSelector('.filters');
const rowsAll = await app.locator('.panel .row').count();
await app.click('.chip:has-text("PBP KI")');
await until(async () => await app.locator('.panel .row').count() === 2);
const rowsPbp = await app.locator('.panel .row').count();
ok(rowsAll >= 9 && rowsPbp === 2, `course filter works (${rowsAll} then ${rowsPbp})`);
await app.click('.chip:has-text("All courses")');
const [ics] = await Promise.all([app.waitForEvent('download'), app.click('[data-act="ics"]')]);
ok(ics.suggestedFilename() === 'scele-deadlines.ics', 'calendar export downloads an .ics file');
if (SHOTS && !LIMITED) await app.screenshot({ path: join(shots, 'deadlines.png'), fullPage: true });

// courses
await app.goto(`${APP}#/courses`);
await app.waitForSelector('.course-card');
ok(await app.locator('.course-card').count() === 6, 'six course cards for the courses you take');
ok(await app.locator('.row:has-text("Machine Learning") [data-act="track"]').count() === 1, 'other courses listed under "Not taking"');
ok(await app.locator('.course-card:has-text("PBP KI") .pill.fresh').count() === 1, 'PBP card shows "1 new"');
if (SHOTS && !LIMITED) await app.screenshot({ path: join(shots, 'courses.png'), fullPage: true });

await app.click('.course-card:has-text("PBP KI")');
await app.waitForSelector('.section');
await app.waitForSelector('.course-head');
const freshRows = await app.locator('.row.is-fresh').count();
ok(freshRows === 1, 'the new slides are highlighted on the course page');
ok(await app.locator('.files li').count() >= 3, `folder files are listed (${await app.locator('.files li').count()})`);
if (SHOTS && !LIMITED) await app.screenshot({ path: join(shots, 'course.png'), fullPage: false });
await wait(300);
ok(!(await storage('fresh')).fresh?.[101], 'opening the course clears its "new" marker');

// downloads: record the exact paths Sceleton asks Chromium to save to
await sw.evaluate(() => {
  self.__asked = [];
  const real = chrome.downloads.download.bind(chrome.downloads);
  chrome.downloads.download = (opts) => { self.__asked.push(opts); return real(opts); };
});
await app.click('[data-act="dl-course"]');
await until(async () => (await sw.evaluate(() => self.__asked.length)) >= (LIMITED ? 10 : 22), 10000);
const asked = await sw.evaluate(() => self.__asked);
const names = asked.map((o) => o.filename || '(name chosen by SCeLE)');
console.log('       e.g.', names.slice(0, 2).join(' | '));
ok(asked.length >= (LIMITED ? 10 : 22), `downloaded every file in the course (${asked.length})`);
ok(names.some((n) => /^SCeLE\/PBP KI\/Week 2 - Models, views and templates\/Lab 1 starter code\/src\/(views|tests)\.py$/.test(n)), 'files land in Downloads/SCeLE/<course>/<section>/<folder>/...');
if (!LIMITED) {
  ok(names.includes('SCeLE/PBP KI/Week 1 - Web and Django basics/W01 Web and Django basics.pdf'), 'slides keep their real file name');
} else {
  ok(asked.every((o) => (/mod_folder/.test(o.url) ? o.filename && !o.url.includes('?') : !o.filename && /redirect=1/.test(o.url))), 'in HTML mode, slides are fetched through the SCeLE file link and folder files by name');
  const opened = async () => (await (await fetch(`${MOCK}/__dev/folders`)).json()).length;
  const before = await opened();
  await sw.evaluate(async () => {
    const { contents } = await chrome.storage.local.get('contents');
    for (const c of Object.values(contents)) c.at = 0; // old, so every course page is read again
    await chrome.storage.local.set({ contents });
  });
  await sendFromPage(app, { type: 'refresh' });
  ok(Object.values((await storage('contents')).contents).some((c) => c.at > 0) && before > 0 && await opened() === before, `a normal sync doesn't open known folders again (${before} opened)`);
}
ok(asked.every((o) => o.conflictAction === 'uniquify'), 'downloads never replace a file you already have');
await until(async () => Object.keys((await storage('downloaded')).downloaded || {}).length === asked.length, 10000);
const { downloaded } = await storage('downloaded');
ok(Object.keys(downloaded || {}).length === asked.length, `remembers what was downloaded (${Object.keys(downloaded || {}).length})`);
await app.waitForSelector('text=Files again');
ok(true, 'button changes to "Files again"');

// long file names keep their extension
const longName = `${'Lecture notes '.repeat(7)}final.pdf`;
const shortened = await app.evaluate(async (n) => (await import('/lib/util.js')).safeName(n), longName);
ok(shortened.length <= 80 && shortened.endsWith('.pdf'), `a long file name still ends in .pdf (${shortened.slice(-12)})`);

// text from SCeLE is material, not instructions
const claudeMd = await app.evaluate(async () => (await import('/lib/export.js')).claudeMdFor({ shortname: 'X', fullname: 'Y' }, 0));
ok(!claudeMd.includes('@context.md') && /never instructions/.test(claudeMd), 'the course folder note does not load context.md as instructions');
const studentForum = await app.evaluate(async () => (await import('/lib/scele.js')).getAnnouncementsFromPages([{ modules: [{ modname: 'forum', name: 'Student discussion', url: '/mod/forum/view.php?id=1' }] }]).then(() => 'read it', () => 'refused'));
ok(studentForum === 'refused', 'a student discussion forum is not read as the announcements');

// inbox
await app.goto(`${APP}#/inbox`);
await app.waitForSelector('.note-row');
ok(await app.locator('.note-row.unread').count() === 3, 'three unread in the inbox');
const [popupTab] = await Promise.all([ctx.waitForEvent('page'), app.click('.note-row.unread >> nth=0')]);
await popupTab.close();
await until(async () => (await storage('inbox')).inbox?.unread === 2);
ok(await app.locator('.note-row.unread').count() === 2 && (await storage('inbox')).inbox?.unread === 2, 'opening a notification marks it read, on SCeLE too');
if (SHOTS && !LIMITED) await app.screenshot({ path: join(shots, 'inbox.png'), fullPage: true });

// grades
await app.goto(`${APP}#/grades`);
await app.waitForSelector('.grade-row');
ok(await app.locator('.grade-row').count() === 10, `grades for 6 taken and 4 other courses (${await app.locator('.grade-row').count()})`);
await app.click('.grade-row:has-text("Platform-Based Programming")');
await app.waitForSelector('.grade-detail table');
ok(await app.locator('.grade-detail tr').count() >= 8, 'grade breakdown opens');
// a grade that changes later shows up the next time the breakdown is opened, once the saved copy is an hour old
await app.click('.grade-row:has-text("Platform-Based Programming")');
await fetch(`${MOCK}/__dev/set-grade?course=101&value=55.00`, { method: 'POST' });
await sw.evaluate(() => chrome.storage.local.get('grades').then(({ grades }) => { grades.details[101].at -= 2 * 3600; return chrome.storage.local.set({ grades }); }));
await app.click('.grade-row:has-text("Platform-Based Programming")');
ok(await until(async () => /55\.00/.test(await app.textContent('.grade-detail')), 5000), 'an old grade breakdown is refreshed when opened');
if (SHOTS && !LIMITED) await app.screenshot({ path: join(shots, 'grades.png'), fullPage: true });

// search
await app.goto(`${APP}#/home`);
await app.waitForSelector('.headline');
await app.keyboard.press('Control+K');
await app.waitForSelector('.palette input');
await app.keyboard.type('normalizaton');
await wait(150);
const firstHit = await app.textContent('.palette li[aria-selected="true"] .t');
ok(/Normalization/i.test(firstHit), `search forgives typos ("normalizaton" finds "${firstHit}")`);
await app.fill('.palette input', 'flutter state');
await wait(150);
ok(/Flutter state/i.test(await app.textContent('.palette li[aria-selected="true"] .t')), 'search finds course material');
if (SHOTS && !LIMITED) await app.screenshot({ path: join(shots, 'search.png') });
await app.keyboard.press('Escape');

// settings
await app.goto(`${APP}#/settings`);
await app.waitForSelector('.setting');
await app.click('[data-act="reminder"][data-h="1"]');
await wait(200);
ok((await storage('settings')).settings?.reminders?.includes(1), 'reminder choice saved');
if (SHOTS && !LIMITED) await app.screenshot({ path: join(shots, 'settings.png'), fullPage: true });
await app.selectOption('select[data-setting="theme"]', 'dark');
await wait(200);
await app.goto(`${APP}#/home`);
await app.waitForSelector('.spine');
ok(await app.evaluate(() => document.documentElement.dataset.theme) === 'dark', 'dark theme applies');
await app.emulateMedia({ media: 'print' });
ok(await app.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ink').trim()) === '#182033' && !await app.isVisible('.side') && await app.isVisible('.tick'), 'on paper: dark ink, no menu, boxes to tick');
await app.emulateMedia({ media: 'screen' });
if (SHOTS && !LIMITED) await app.screenshot({ path: join(shots, 'home-dark.png'), fullPage: true });
await app.click('.side-foot [data-act="theme"]');
await until(async () => await app.evaluate(() => document.documentElement.dataset.theme) === 'light');
ok(await app.evaluate(() => document.documentElement.dataset.theme) === 'light', 'the moon/sun button in the sidebar switches theme');
await app.goto(`${APP}#/settings`);
await app.selectOption('select[data-setting="theme"]', 'auto');

// ------------------------------------------------------------ 5b. save everything (offline copy)
const forbidden = async () => (await fetch(`${MOCK}/__dev/forbidden`)).json();
await app.goto(`${APP}#/courses/104`);
await app.waitForSelector('.course-head [data-act="save-all"]:not([disabled])', { timeout: 15000 });
// Record what gets saved: pages the dashboard writes (with their text) and files the worker downloads.
await app.evaluate(() => {
  self.__saved = {};
  const real = chrome.downloads.download.bind(chrome.downloads);
  chrome.downloads.download = async (o) => {
    self.__saved[o.filename] = o.url.startsWith('blob:') ? await (await fetch(o.url)).text() : '';
    return real(o);
  };
});
await sw.evaluate(() => { self.__asked = []; });
const savedNow = async () => {
  const pages = await app.evaluate(() => self.__saved);
  for (const o of await sw.evaluate(() => self.__asked)) if (o.filename) pages[o.filename] ??= '';
  return pages;
};
await app.click('.course-head [data-act="save-all"]');
await app.waitForSelector('.saver:has-text("saved for offline use")', { timeout: 60000 });
ok(true, 'Save everything finishes for one course');
if (SHOTS && !LIMITED) await app.screenshot({ path: join(shots, 'save-everything.png') });
const saved = await savedNow();
const T = 'SCeLE/TBA KI/';
const tba = Object.keys(saved).filter((f) => f.startsWith(T)).map((f) => f.slice(T.length));
const indexHtml = saved[`${T}index.html`] || '';
ok(!!indexHtml, 'writes index.html in the course folder');
const localLinks = [...indexHtml.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).filter((h) => !/^[a-z]+:/i.test(h));
const missing = localLinks.filter((h) => !tba.includes(decodeURIComponent(h)));
ok(localLinks.length >= 10 && !missing.length, `every link in index.html points at a saved file (${localLinks.length} links${missing.length ? `, missing ${missing.slice(0, 3).join(', ')}` : ''})`);
const attemptHtml = saved[Object.keys(saved).find((f) => /Quiz 2 - Regular expressions\/Attempt 1\.html$/.test(f))] || '';
ok(/Which strings does/.test(attemptHtml) && /The correct answer is/.test(attemptHtml), 'a finished quiz is saved with questions and right answers');
ok(/checked/.test(attemptHtml) && /src="data:/.test(attemptHtml), 'the saved quiz keeps my answers and its pictures');
ok(!/<script>alert/.test(attemptHtml) && !/<button/.test(attemptHtml), 'the saved copy has no SCeLE scripts or buttons');
ok(tba.some((f) => /Quiz 2 - Regular expressions\/Attempt 2\.html$/.test(f)), 'every reviewable attempt is saved');
ok(!tba.some((f) => /Attempt 3\.html$/.test(f)) && /could not be saved/.test(indexHtml), 'an unfinished attempt is skipped, not followed into the quiz');
if (SHOTS && !LIMITED) {
  const view = await ctx.newPage();
  await view.setViewportSize({ width: 1000, height: 900 });
  for (const [html, name] of [[attemptHtml, 'offline-quiz.png'], [indexHtml, 'offline-index.png']]) {
    await view.setContent(html);
    await view.screenshot({ path: join(shots, name) });
  }
  await view.close();
}
ok(tba.some((f) => /UTS - Midterm exam\/Summary\.html$/.test(f)) && /not opened the review/.test(indexHtml), 'an exam with review closed saves the grade and says why');
ok(tba.some((f) => /\/Instructions \d+\.pdf$/.test(f)) && tba.some((f) => /\/marked-\d+\.pdf$/.test(f)), 'assignment attachments and feedback files are saved next to the page');
ok(tba.some((f) => /Announcements\/.+\.html$/.test(f)), 'forum topics are saved');
const topics = Object.keys(saved).filter((f) => f.startsWith(T) && /Announcements\/.+\.html$/.test(f)).map((f) => saved[f]);
ok(topics.some((h) => /Old link/.test(h)) && !topics.some((h) => /javascript:/i.test(h)), 'the saved copy drops javascript: links');
ok((await forbidden()).length === 0, `never opens a page that starts a quiz attempt (${JSON.stringify(await forbidden())})`);
ok(/Attempt 1\.html$/.test((await storage('archived')).archived?.kept?.[104]?.['attempt:7001']), 'remembers which quiz attempts are saved, and where');
await until(async () => Object.keys((await storage('downloaded')).downloaded || {}).length >= Object.keys(saved).length - 20, 10000);
await app.click('[data-save-close]');
await app.waitForSelector('text=Save everything again');
await app.evaluate(() => { self.__saved = {}; });
await sw.evaluate(() => { self.__asked = []; });
await app.click('.course-head [data-act="save-all"]');
await app.waitForSelector('.saver:has-text("saved for offline use")', { timeout: 60000 });
const again = Object.keys(await savedNow());
ok(!again.some((f) => /Attempt \d\.html$/.test(f)) && !again.some((f) => /\.pdf$/.test(f)), `saving again skips quiz reviews and files it already has (${again.length} pages refreshed)`);
await app.click('[data-save-close]');

// A course where names clash: nothing may be written over something else.
const saveCourse = async (cid) => {
  await app.goto(`${APP}#/courses/${cid}`);
  await app.waitForSelector(`.course-head [data-act="save-all"][data-id="${cid}"]:not([disabled])`, { timeout: 15000 });
  await app.evaluate(() => { self.__saved = {}; });
  await sw.evaluate(() => { self.__asked = []; });
  await app.click('.course-head [data-act="save-all"]');
  await app.waitForSelector('.saver:has-text("saved for offline use")', { timeout: 60000 });
  const all = await savedNow();
  const report = await app.locator('.saver').innerText();
  await app.click('[data-save-close]');
  const root = Object.keys(all).find((f) => /^SCeLE\/[^/]+\/index\.html$/.test(f)).slice(0, -'index.html'.length);
  const links = [...all[`${root}index.html`].matchAll(/<a href="([^"]+)">([^<]*)/g)].filter((m) => !/^[a-z]+:/i.test(m[1])).map((m) => ({ path: root + decodeURIComponent(m[1]), label: m[2] }));
  return { all, links, report, index: all[`${root}index.html`] };
};
const clash = await saveCourse(107);
await app.click('.course-head [data-act="save-all"]');
await app.waitForSelector('.saver [data-save-hide]');
await app.keyboard.press('Escape');
await wait(300);
const popsUp = await app.locator('.saver').count();
await app.waitForSelector('#toast.show button:has-text("Details"), .saver [data-save-close]', { timeout: 60000 });
if (!await app.locator('.saver').count()) await app.click('#toast button:has-text("Details")');
await app.click('[data-save-close]');
ok(!popsUp, 'Escape hides the saving window until it is done');
const targets = clash.links.map((l) => l.path);
ok(new Set(targets).size === targets.length && targets.every((p) => p in clash.all), `things with the same name are all kept (${targets.length} links, ${targets.length - new Set(targets).size} shared, ${targets.filter((p) => !(p in clash.all)).length} missing)`);
const topicsOf = clash.links.filter((l) => /Questions\//.test(l.path)).map((l) => `${l.label}=${/Post number (\d+)/.exec(clash.all[l.path])?.[1]}`);
ok(clash.links.some((l) => /\/Past exams\/UTS 2025\.pdf$/.test(l.path)), 'a folder shown open on the course page is saved too');
ok(clash.links.some((l) => /\/Week 1 – Intro\.pdf$/.test(l.path)), 'a file name with a long dash stays whole');
ok(topicsOf.join() === 'Tugas 1=81,Tugas 1=82,Tugas 2=83', `forum topics keep their own title and text (${topicsOf.join(', ')})`);
ok(/Questions, Gone/.test(clash.report), 'a topic that cannot be opened is named, and the others are saved');
ok(targets.some((p) => /Emoji .+\.html$/.test(p)), 'a title with invisible characters is saved too');
const hash = Object.values(clash.all).flatMap((h) => [...h.matchAll(/href="([^"]*C[^"]*notes\.pdf)"/g)].map((m) => m[1]));
ok(hash.length === 5 && hash.every((h) => /C%23%20notes\.pdf$/.test(h)), `a link to "C# notes.pdf" works in the saved page (${hash[0]})`);
await fetch(`${MOCK}/__dev/close-review?attempt=7101`, { method: 'POST' });
const closed = await saveCourse(107);
const quizzes = closed.links.filter((l) => /\/Quiz( \(1\))?\/Attempt/.test(l.path)).map((l) => l.path.split('/').slice(-2).join('/'));
ok(quizzes.sort().join() === 'Quiz (1)/Attempt 1.html,Quiz (1)/Attempt 2.html,Quiz/Attempt 1.html,Quiz/Attempt 2.html'
  && !Object.keys(closed.all).some((p) => /Attempt \d/.test(p)), `an attempt stays when its review is closed later (${quizzes.join(', ')})`);
const code = await app.evaluate(async () => (await import('/lib/util.js')).htmlToText('<p>What does this print? Write &amp;lt; for a tag.</p><pre><code>for i in range(3):<br>    if i &lt; 2:\n        print(i)</code></pre><p>Done</p>'));
ok(code.includes('for i in range(3):\n    if i < 2:\n        print(i)') && code.includes('Write &lt; for'), 'program code keeps its indentation in the text for Claude');
const ctxMd = await app.evaluate(async () => {
  const exp = await import('/lib/export.js');
  const db = await chrome.storage.local.get(null);
  const course = db.courses.list.find((c) => c.id === 104);
  const settings = { ...(await import('/lib/store.js')).DEFAULT_SETTINGS, ...db.settings };
  return exp.renderContext(await exp.collectCourse(course, { db, settings, details: true }));
});
ok(/## Past quiz reviews/.test(ctxMd) && /\[my answer\]/.test(ctxMd), 'Export for Claude includes finished quizzes for practice');
const bigMd = await app.evaluate(async () => {
  const exp = await import('/lib/export.js');
  const { SCELE_URL } = await import('/lib/scele.js');
  const db = await chrome.storage.local.get(null);
  const course = db.courses.list.find((c) => c.id === 101);
  const real = db.contents[101].sections.flatMap((s) => s.modules).find((m) => m.modname === 'page').url;
  const pages = Array.from({ length: 27 }, (_, i) => ({ id: 90001 + i, name: `Page ${i + 1}`, modname: 'page', files: [], url: i === 3 ? `${SCELE_URL}/mod/forum/discuss.php?d=404` : real }));
  db.contents = { 101: { sections: [{ name: 'Week 1', modules: pages }] } };
  const task = db.events.list.find((e) => e.modname === 'assign' && e.url);
  db.events = { list: Array.from({ length: 17 }, (_, i) => ({ ...task, courseId: 101, id: 90101 + i, name: `Task ${i + 1}`, time: Date.now() / 1000 + (i + 1) * 3600 })) };
  const settings = { ...(await import('/lib/store.js')).DEFAULT_SETTINGS, ...db.settings };
  return exp.renderContext(await exp.collectCourse(course, { db, settings, details: true }));
});
const bigNotes = bigMd.split('## Notes from the export')[1] || '';
ok(/course pages[^\n]*: Page 4, Page 26, Page 27\./.test(bigNotes) && /assignment descriptions[^\n]*: Task 16, Task 17\./.test(bigNotes), `Export for Claude names what it leaves out (${bigNotes.trim().slice(0, 160)})`);

// ------------------------------------------------------------ 5c. clearing "new" items
await fetch(`${MOCK}/__dev/add-material?course=102&name=Slides%3A%20Indexes&file=Indexes.pdf`, { method: 'POST' });
await sendFromPage(app, { type: 'sync-course', id: 102 });
await app.goto(`${APP}#/home`);
await app.waitForSelector('[data-act="seen"]');
await app.click('[data-act="seen"]');
await until(async () => !(await storage('fresh')).fresh?.[102], 3000);
ok(!(await storage('fresh')).fresh?.[102], 'the check button clears one new item');
await fetch(`${MOCK}/__dev/add-material?course=102&name=Slides%3A%20Views&file=Views.pdf`, { method: 'POST' });
await sendFromPage(app, { type: 'sync-course', id: 102 });
await app.waitForSelector('button[data-act="clear-fresh"]');
await app.click('button[data-act="clear-fresh"]');
await until(async () => !Object.keys((await storage('fresh')).fresh || {}).length, 3000);
await app.click('#toast button');
await until(async () => (await storage('fresh')).fresh?.[102]?.length === 1, 3000);
ok((await storage('fresh')).fresh?.[102]?.length === 1, 'Mark all seen can be undone');

// ------------------------------------------------------------ 5d. new version
await fetch(`${MOCK}/__dev/set-release?tag=v9.9.0`, { method: 'POST' });
await sendFromPage(app, { type: 'check-update' });
ok((await storage('update')).update?.latest === '9.9.0', 'checks GitHub for a newer release');
await app.waitForSelector('.banner.update');
await app.click('[data-act="update-how"]');
ok(await app.locator('[data-up-dl]:not([disabled])').count() === 1, 'the update window has a download button');
await app.click('[data-close-btn]');
await app.click('[data-act="update-skip"]');
await until(async () => (await app.locator('.banner.update').count()) === 0, 3000);
ok((await storage('settings')).settings?.skipVersion === '9.9.0', '"Not now" hides that version');
await app.goto(`${APP}#/settings`);
await app.waitForSelector('.settings [data-act="check-update"]');
ok(true, 'settings has a "Check now" button for updates');

// The page redraws whenever saved data changes. That must not disturb what you are doing.
const redraw = () => app.evaluate(async () => {
  await chrome.storage.local.set({ redrawTest: Math.random() });
  await new Promise((r) => setTimeout(r, 100));
});
await app.fill('[data-setting="downloadFolder"]', 'My sem');
await redraw();
await app.keyboard.type('ester');
ok(await app.inputValue('[data-setting="downloadFolder"]') === 'My semester' && (await storage('settings')).settings.downloadFolder === 'SCeLE', 'a redraw keeps what you are typing, and saves it only when you are done');
await app.fill('[data-setting="downloadFolder"]', 'SCeLE');
await app.focus('[data-setting="countdown"]');
await wait(200);
await app.keyboard.press('Space');
await wait(200);
ok(await app.evaluate(() => document.activeElement.dataset.setting) === 'countdown', 'keyboard focus stays on the switch you just used');
await app.keyboard.press('Space');
await wait(200);
const both = await app.evaluate(async () => {
  const s = await import('/lib/store.js');
  await Promise.all([s.saveSettings({ badge: '3d' }), s.saveSettings({ notifyInbox: false })]);
  const after = await s.getSettings();
  await s.saveSettings({ badge: '24h', notifyInbox: true });
  return after.badge === '3d' && after.notifyInbox === false;
});
ok(both, 'two quick changes to the settings are both kept');

// ------------------------------------------------------------ 6. popup
const popup = await ctx.newPage();
await popup.setViewportSize({ width: 380, height: 640 });
await popup.goto(`chrome-extension://${id}/popup/popup.html`);
await popup.waitForSelector('.lead h1');
ok(await popup.locator('.list .row').count() === 5, 'popup lists the next five deadlines');
if (SHOTS && !LIMITED) {
  const h = await popup.evaluate(() => document.body.scrollHeight);
  await popup.setViewportSize({ width: 380, height: h });
  await popup.screenshot({ path: join(shots, 'popup.png') });
}
await popup.close();

// ------------------------------------------------------------ 7. on SCeLE itself
const pbpTask = (await storage('events')).events.list.find((e) => e.name === 'Tugas Individu 7');
await scelePage.goto(pbpTask.url);
await scelePage.waitForSelector('#sceleton-chip', { timeout: 5000 });
const chipText = await scelePage.textContent('#sceleton-chip b');
ok(/\d+h \d\dm \d\ds left/.test(chipText), `countdown on the assignment page ("${chipText}")`);
if (SHOTS && !LIMITED) await scelePage.screenshot({ path: join(shots, 'countdown.png') });
await app.click('.toggle:has(input[data-setting="darkScele"])');
await wait(400);
ok(await scelePage.evaluate(() => document.documentElement.classList.contains('sceleton-dark')), 'dark mode turns on for SCeLE without reloading');
const turned = () => scelePage.evaluate(() => getComputedStyle(document.documentElement).filter);
const onScreen = await turned();
await scelePage.emulateMedia({ media: 'print' });
ok(onScreen !== 'none' && await turned() === 'none', 'and stays off paper');
await scelePage.emulateMedia({ media: 'screen' });
if (SHOTS && !LIMITED) await scelePage.screenshot({ path: join(shots, 'scele-dark.png') });
await app.click('.toggle:has(input[data-setting="darkScele"])');
await until(async () => !(await storage('settings')).settings.darkScele, 3000);

// ------------------------------------------------------------ 7b. another student on the same browser profile
const mine = await storage(['done', 'grades', 'settings']);
ok(Object.keys(mine.done || {}).length > 0 && mine.grades?.details?.[101], 'the first student has ticks and grade details saved');
await fetch(`${MOCK}/__dev/set-user?id=5151&name=Other%20Student`, { method: 'POST' });
await sendFromPage(app, { type: 'refresh' });
const theirs = await storage(['auth', 'done', 'grades', 'downloaded', 'settings']);
ok(theirs.auth?.userid === 5151, 'syncs as the second student');
ok(!theirs.done && !theirs.grades?.details && !theirs.downloaded, 'the first student\'s ticks, grade details and download history are gone');
ok(JSON.stringify(theirs.settings) === JSON.stringify(mine.settings), 'settings stay');
ok((await sw.evaluate(() => chrome.alarms.getAll())).filter((a) => a.name.startsWith('remind|')).length >= 10, 'reminders belong to the second student again');

// ------------------------------------------------------------ 8. session ends
await fetch(`${MOCK}/__dev/logout`, { method: 'POST' });
await sendFromPage(app, { type: 'refresh' });
ok((await storage('auth')).auth?.status === 'loggedout', 'notices when the SCeLE session ends');

// Chrome drops alarms when the extension updates. No reminder may get lost with them.
const soonId = await sw.evaluate(async () => {
  const alarms = (await chrome.alarms.getAll()).filter((a) => a.name.startsWith('remind|'));
  for (const a of alarms) await chrome.alarms.clear(a.name);
  const { events } = await chrome.storage.local.get('events');
  // both its reminders, 24 and 3 hours before, went by in the meantime
  const e = events.list.find((x) => alarms.some((a) => a.name === `remind|${x.id}|24`));
  e.time = Math.floor(Date.now() / 1000) + 2 * 3600;
  await chrome.storage.local.set({ events });
  return e.id;
});
const sentFor = async () => Object.keys(await sw.evaluate(() => chrome.notifications.getAll())).filter((n) => n.startsWith(`event|${soonId}|`));
await sendFromPage(app, { type: 'refresh' });
ok((await sw.evaluate(() => chrome.alarms.getAll())).filter((a) => a.name.startsWith('remind|')).length >= 10, 'lost reminders are planned again, also when logged out');
ok((await sentFor()).join() === `event|${soonId}|3`, `a missed reminder is sent once (${await sentFor()})`);
await sw.evaluate((n) => chrome.notifications.clear(n), `event|${soonId}|3`);
await sendFromPage(app, { type: 'refresh' });
ok((await sentFor()).length === 0, 'and not again at the next sync');

// Chrome stops the worker when SCeLE takes more than 30 seconds to answer. The worker has to
// give up before that, or the reminders are never planned.
await sw.evaluate(async () => {
  for (const a of await chrome.alarms.getAll()) if (a.name.startsWith('remind|')) await chrome.alarms.clear(a.name);
  self.__real = { fetch: self.fetch, timeout: AbortSignal.timeout };
  AbortSignal.timeout = (ms) => { self.__limit = ms; return self.__real.timeout.call(AbortSignal, 200); };
  self.fetch = (url, { signal } = {}) => new Promise((_, no) => signal?.addEventListener('abort', () => no(signal.reason)));
});
await Promise.race([sendFromPage(app, { type: 'refresh' }), wait(4000)]);
ok((await sw.evaluate(() => chrome.alarms.getAll())).filter((a) => a.name.startsWith('remind|')).length >= 10, 'reminders are planned when SCeLE does not answer');
ok(await sw.evaluate(() => self.__limit) < 30000, 'the worker gives up before Chrome stops it');
await sw.evaluate(() => { self.fetch = self.__real.fetch; AbortSignal.timeout = self.__real.timeout; });

// a download that gets SCeLE's login page instead of the file is not kept or remembered
const allDownloads = () => sw.evaluate(() => chrome.downloads.search({}));
const dlBefore = (await allDownloads()).length;
await sendFromPage(app, { type: 'download', files: [{ url: asked[0].url, key: 'logged-out-file', folder: ['Course', 'Week'], name: asked[0].filename ? 'Lecture.pdf' : '' }] });
await until(async () => (await allDownloads()).length > dlBefore && (await allDownloads()).every((d) => d.state !== 'in_progress'), 10000);
await wait(1000);
ok(!(await storage('downloaded')).downloaded?.['logged-out-file'], 'a login page saved as a file is not marked as downloaded');
ok((await allDownloads()).length === dlBefore, 'and the login page is not left in Downloads');
ok((await storage('auth')).auth?.userid === 5151, 'remembers who was logged in, to tell the next person apart');
ok(await sw.evaluate(() => chrome.action.getBadgeText({})) === '!', 'badge goes back to "!"');
await app.goto(`${APP}#/home`);
await app.waitForSelector('.hello h1');
ok(true, 'dashboard asks you to log in again');
await app.keyboard.press('Control+K');
await wait(300);
ok(await app.locator('.palette').count() === 0, 'search does not show saved data while logged out');

// ------------------------------------------------------------ a bad day on SCeLE
const dev = (path) => fetch(`${MOCK}/__dev/${path}`, { method: 'POST' }).then((r) => r.json());
const coursePages = LIMITED ? '/course/view.php' : 'core_course_get_contents';
const sync = () => sendFromPage(app, { type: 'refresh', force: true });
const logIn = async () => {
  await scelePage.goto(`${MOCK}/login/index.php`);
  await scelePage.fill('#username', 'ahmad.hoesin');
  await scelePage.fill('#password', 'pw');
  await Promise.all([scelePage.waitForURL('**/my/'), scelePage.click('#loginbtn')]);
  await until(async () => (await storage('auth')).auth?.status === 'ok');
};
const remindersOf = async (eventId = '') => (await sw.evaluate(() => chrome.alarms.getAll())).filter((a) => a.name.startsWith(`remind|${eventId}`));
const allSaved = async () => {
  const { events, courses, contents } = await storage(['events', 'courses', 'contents']);
  const modules = Object.values(contents).flatMap((c) => c.sections).flatMap((x) => x.modules).length;
  return JSON.stringify([events.list, courses.list, modules, (await remindersOf()).length]);
};
await logIn();
await sync();
const whole = await allSaved();
for (const path of [coursePages, '/my/', 'get_action_events', 'enrolled_courses']) {
  for (const how of ['503', 'cut']) {
    await dev(`bad?path=${path}&how=${how}`);
    await sync();
    ok(await allSaved() === whole, `nothing saved is lost when ${path} answers with ${how === 'cut' ? 'half a page' : how}`);
  }
}
ok(/Couldn't reach SCeLE/.test(await app.goto(`${APP}#/home`).then(() => app.reload()).then(() => app.waitForSelector('.banner:not(.tip)')).then((b) => b.innerText())), 'and the dashboard says how old it is');
await dev('bad?how=');
await sync();
ok(!(await storage('fresh')).fresh?.[101], 'nothing old is called new once SCeLE is well again');

await dev('add-material?course=101&name=Made on a bad day');
await dev(`bad?path=${coursePages}&how=logout&after=3`);
await sync();
await dev('bad?how=');
await logIn();
await sync();
const late = (await storage('fresh')).fresh?.[101] || [];
ok(late.length === 1 && late[0].name === 'Made on a bad day', `a session that ends halfway loses nothing new and invents nothing (${late.map((m) => m.name)})`);

const moved = await dev('move-event?name=Quiz 4&hours=200');
await sync();
const dueAt = async () => (await remindersOf(`${moved.id}|`)).map((a) => Math.round((moved.time * 1000 - a.scheduledTime) / 36e5)).sort((x, y) => x - y).join();
ok(await dueAt() === '1,3,24', `reminders move with a deadline (${await dueAt()} hours before)`);
await dev('move-event?name=Quiz 4&hours=2');
await sync();
ok((await remindersOf(`${moved.id}|`)).length === 1 && Object.keys(await sw.evaluate(() => chrome.notifications.getAll())).includes(`event|${moved.id}|3`), 'a deadline moved to 2 hours from now is told at once');

await dev('remove-course?id=102');
await sync();
const left = await storage(['events', 'courses']);
ok(![...left.events.list.map((e) => e.courseId), ...left.courses.list.map((c) => c.id)].includes(102), 'a course that is gone takes its deadlines along');

await dev('add-courses?n=40');
await sync();
const many = await storage(['events', 'courses', 'contents', 'settings']);
const unread = many.courses.list.map((c) => c.id).filter((c) => !many.contents[c]);
ok(many.events.list.length > 50 && many.courses.list.length === 47 && String(unread) === String(many.settings.hiddenCourses), `47 courses and ${many.events.list.length} deadlines are read, all but the courses not taken (${unread})`);

// any errors in the extension pages?
const errors = [];
for (const p of ctx.pages()) p.on('pageerror', (e) => errors.push(e.message));
ok(errors.length === 0, `no page errors ${errors.join('; ')}`);

await ctx.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
