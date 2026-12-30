import fs from 'node:fs';
import { loadConfig } from './config.js';
import { Sheet, SheetLogger } from './sheets.js';
import { parseFifteen, startDate, isDayTab, parseSchedule, parseReplies, parseObjections, parseNumberBank, parseSessionStart, isPricingChat, findCommunityLinks } from './schedule.js';
import { Brain, FALLBACK, PAYMENT, COMMUNITY, TELEGRAM_LINE, findPhone, isTrivial, needsReply, stripQuote, PROBLEM_WORDS, firstName, asksForNumber, detectLang, mentionsPrice } from './brain.js';
import { Zoom } from './zoom.js';
import { ChatSync } from './chatsync.js';
import { History } from './history.js';

const cfg = loadConfig();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = (d = new Date()) => d.toLocaleTimeString('en-IN', { hour12: true, timeZone: 'Asia/Kolkata' });
const log = (...a) => console.log(`[${clock()}]`, ...a);
const startedAt = Date.now();
const startPlan = { at: 0, until: 0 }; // when the agent itself starts the webinar (see below)
// Waiting-room notes also go to the Agent Log (kind WAITING), so the dashboard shows "waiting for the webinar"
// instead of "in the webinar" until the agent is really inside.
function waitNote(m) { log(m); try { record(/^Started the webinar itself/.test(m) ? 'WEBINAR STARTED' : 'WAITING', '', '', '', m); } catch { /* record defined later – fine */ } }
const mask = (e) => String(e || '').replace(/^(.{2}).*(@.*)$/, '$1***$2') || 'unknown account';


// ---------- Sheet + knowledge ----------
const sheet = new Sheet(cfg);
// 15 Days challenge: the day tabs live in their own sheet (same service account); logs stay in the main sheet.
const schedSheet = cfg.scheduleSheetId ? new Sheet({ ...cfg, sheetId: cfg.scheduleSheetId }) : sheet;
const readSchedule = async () => {
  const rows = await schedSheet.read(cfg.scheduleTab, cfg.buyers ? 'A1:H800' : 'A1:D600');
  return { rows, items: cfg.buyers ? parseFifteen(rows, cfg.sessionStartClock) : parseSchedule(rows) };
};
const agentLog = new SheetLogger(sheet, cfg.logTab, ['Date', 'Time', 'Kind', 'To', 'Message sent', 'Attendee said', 'Note']);
const numbers = new SheetLogger(sheet, cfg.numbersTab, ['Date', 'Time', 'Name', 'Number', 'Message', 'Webinar tab']);
const today = new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' });
const record = (kind, to, sent, said = '', note = '') => {
  // "IN" rows are what attendees typed – not something the agent sends, so they never get the DRY prefix.
  const k = cfg.dryRun && kind !== 'IN' ? `DRY ${kind}` : kind;
  agentLog.add([today, clock(), k, to || 'Everyone', sent || '', said, note]);
};

// Crash safety: a stray promise error never kills the agent; a real crash is logged, the Agent Log is flushed and the
// run ends as FAILED – the workflow then restarts the agent by itself (see webinar-agent.yml, "Restart after a crash").
// Setup problems that a restart can't fix (login expired, not a host…) write .no-restart so it doesn't loop.
process.on('unhandledRejection', (e) => log('Unhandled error (continuing):', e?.message || e));
let crashing = false;
process.on('uncaughtException', (e) => {
  if (crashing) return;
  crashing = true;
  log('CRASH:', e?.stack || e);
  try { record('ERROR', '', '', '', `Agent crashed (${String(e?.message || e).slice(0, 120)}) – it restarts by itself in about a minute`); } catch { /* ignore */ }
  Promise.race([agentLog.close().catch(() => {}), new Promise((r) => setTimeout(r, 5000))]).finally(() => process.exit(1));
});
const noRestart = () => { try { fs.writeFileSync('.no-restart', '1'); } catch { /* ignore */ } };

// ---------- Step 1: which tab? (asked before any schedule data is read) ----------
async function chooseTab() {
  // 15 Days: "auto" is resolved later (today's Day N tab), and a missing/unreadable tab must never stop the agent –
  // it then just answers people without timed chats.
  if (cfg.buyers && cfg.scheduleTab) {
    if (/^auto$/i.test(cfg.scheduleTab)) return cfg.scheduleTab;
    const t = await schedSheet.listDayTabs().catch(() => null);
    if (!t || !t.includes(cfg.scheduleTab)) log(`⚠ 15 Days tab "${cfg.scheduleTab}" ${t ? 'not found' : "couldn't be checked"} – carrying on (AI replies keep working)`);
    return cfg.scheduleTab;
  }
  const tabs = cfg.buyers ? await schedSheet.listDayTabs() : await sheet.listScheduleTabs();
  if (!tabs.length) throw new Error(cfg.buyers ? 'No "Day …" tabs found in the 15 Days sheet' : 'No schedule tabs (with a "Video Time" header) found in the sheet');
  if (cfg.scheduleTab) {
    if (!tabs.includes(cfg.scheduleTab)) throw new Error(`Tab "${cfg.scheduleTab}" not found. Schedule tabs: ${tabs.join(' | ')}`);
    return cfg.scheduleTab;
  }
  if (!process.stdin.isTTY) {
    throw new Error(`No tab chosen. Start the agent from the dashboard (it asks for the tab) or set SCHEDULE_TAB. Tabs: ${tabs.join(' | ')}`);
  }
  console.log('\nWhich tab should the agent read the chats from?\n');
  tabs.forEach((t, i) => console.log(`  ${i + 1}. ${t}`));
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    const a = (await rl.question('\nType the number and press Enter: ')).trim();
    const t = tabs[Number(a) - 1];
    if (t) {
      rl.close();
      return t;
    }
    console.log('Not a valid number, try again.');
  }
}
// ---------- Automatic runs (GitHub schedule) ----------
// AUTO_SLOT = evening (every day 7:30 PM) or morning (Sunday 11 AM). Which tab/mode each slot uses, and
// whether it's on, lives in the sheet's "Auto Schedule" tab, so the team can change it without GitHub.
const AUTO_TAB = 'Auto Schedule';
const AUTO_HEADER = ['Slot', 'When', 'Tab to read', 'Mode (dry / timed / full)', 'On (yes / no)'];
async function autoSlotSettings(slot) {
  const tabs = await sheet.listScheduleTabs();
  const guess = (re) => tabs.find((t) => re.test(t)) || '';
  const defaults = {
    evening: ['evening', 'Every day 7:30 PM (agent starts ~6:35 PM)', tabs.includes('Variant 4 – 7:30 PM') ? 'Variant 4 – 7:30 PM' : guess(/7[:.]?30\s*pm/i), 'full', 'yes'],
    morning: ['morning', 'Sunday 11 AM (agent starts ~10:05 AM)', guess(/\b11\s*am\b/i), 'full', 'yes'],
  };
  let rows = [];
  try {
    rows = await sheet.read(AUTO_TAB, 'A1:E20');
  } catch {
    await sheet.ensureTab(AUTO_TAB, AUTO_HEADER);
    await sheet.append(AUTO_TAB, [defaults.evening, defaults.morning], true);
    log(`Created the "${AUTO_TAB}" tab in the sheet – edit it to change the automatic runs`);
    rows = [AUTO_HEADER, defaults.evening, defaults.morning];
  }
  const row = rows.find((r) => String(r[0] || '').trim().toLowerCase() === slot) || defaults[slot];
  return { tab: String(row[2] || '').trim(), mode: String(row[3] || 'full').trim().toLowerCase(), on: !/^(no|off|false|0)$/i.test(String(row[4] || 'yes').trim()) };
}
log(`Zoom account for this run: ${cfg.zoomAccount}@ (${process.env.ZOOM_ACCOUNT && process.env.ZOOM_ACCOUNT !== 'auto' ? 'chosen on the dashboard' : 'default for this webinar'})`);
log(`Webinar: ${cfg.webinarName}${cfg.buyers ? ' (buyers – timed chats + doubt clearing, no number asks, no pricing lock)' : ''}`);
if (process.env.AUTO_SLOT && !cfg.buyers) {
  const slot = process.env.AUTO_SLOT;
  const a = await autoSlotSettings(slot);
  if (!a.on) {
    log(`Automatic ${slot} run is switched OFF in the "${AUTO_TAB}" tab – nothing to do`);
    process.exit(0);
  }
  if (!a.tab) throw new Error(`Automatic ${slot} run: no tab set. Write the tab name in the "${AUTO_TAB}" tab of the sheet (column C).`);
  const mode = ['dry', 'timed', 'full'].includes(a.mode) ? a.mode : 'full';
  cfg.scheduleTab = a.tab;
  cfg.mode = mode;
  cfg.dryRun = mode === 'dry';
  cfg.autoReply = mode === 'full';
  log(`Automatic ${slot} run → tab "${a.tab}", mode ${mode}`);
}
cfg.scheduleTab = await chooseTab();
log(`Using tab "${cfg.scheduleTab}"`);

let replies = [];
let objections = [];
let numberBank = [];
if (cfg.buyers) {
  // optional "Attendee Replies" tab in the 15 Days sheet (same 2 columns as the business sheet)
  replies = parseReplies(await schedSheet.read(cfg.repliesTab).catch(() => []));
} else {
  replies = parseReplies(await sheet.read(cfg.repliesTab));
  objections = parseObjections(await sheet.read(cfg.objectionsTab));
  try {
    numberBank = parseNumberBank(await sheet.read(cfg.numberBankTab));
  } catch (e) {
    log(`No "${cfg.numberBankTab}" tab – using built-in number asks`);
  }
}
if (!numberBank.length && !cfg.buyers) {
  numberBank = [
    { angle: 'Free clarity', line: 'Drop your WhatsApp number here – a senior mentor will call you and map your personal roadmap, FREE 👇' },
    { angle: 'Commitment', line: "that's your first step. Step 2: share your contact number and our team will guide you 👇" },
    { angle: 'Trust', line: 'no spam, no pressure – just one call from a senior mentor. Share your contact number 📞' },
  ];
}
const brain = new Brain({ ...cfg, replies, objections, numberBank });
log(`Loaded ${replies.length} reply facts, ${objections.length} objection lines, ${numberBank.length} number-ask angles · voice: ${cfg.personaName} · AI: ${cfg.aiName}`);

// 15 Days: if the day tab can't be read (or has no chats), the agent still joins and answers people –
// it just sends no timed chats. Sales webinars keep the old behaviour (their timed chats are the session).
let sheetTrouble = '';
// 15 Days "auto" tab: today's day number from the batch's Day 0 date (IST). Days before fifteenTimedFromDay, or days
// with no matching "Day N Chats" tab, run with AI replies only (no timed chats); from then on the matching tab is used.
if (cfg.buyers && /^auto$/i.test(cfg.scheduleTab || '')) {
  const ist = (d) => new Date(new Date(d).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const d0 = new Date(`${cfg.fifteenDay0}T00:00:00+05:30`);
  const today = ist(Date.now()); today.setHours(0, 0, 0, 0);
  const day0 = ist(d0); day0.setHours(0, 0, 0, 0);
  const dayN = Math.round((today - day0) / 86400e3);
  const tabs = await schedSheet.listDayTabs().catch(() => []);
  const match = tabs.find((t) => new RegExp(`^\\s*day\\s*${dayN}\\s*chats?\\s*$`, 'i').test(t));
  if (dayN >= cfg.fifteenTimedFromDay && match) {
    cfg.scheduleTab = match; cfg.timedOff = false;
    log(`15 Days · Day ${dayN} (Day 0 = ${cfg.fifteenDay0}) → timed chats from "${match}" + AI replies`);
  } else {
    cfg.scheduleTab = match || tabs[0] || 'Day 1 Chats'; cfg.timedOff = true;
    const why = dayN < cfg.fifteenTimedFromDay ? `today is Day ${dayN} – timed chats start from Day ${cfg.fifteenTimedFromDay}` : `no "Day ${dayN} Chats" tab in the 15 Days sheet`;
    log(`15 Days · Day ${dayN} → AI replies only (${why})`);
  }
}
// 15 Days picked by hand on the dashboard: the chosen tab's timed chats are only used if it IS today's day (and Day ≥ fifteenTimedFromDay)
else if (cfg.buyers && cfg.scheduleTab && !cfg.directUrl && !cfg.testFromNow && !cfg.dryRun) {
  const ist = (d) => new Date(new Date(d).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const today = ist(Date.now()); today.setHours(0, 0, 0, 0);
  const day0 = ist(new Date(`${cfg.fifteenDay0}T00:00:00+05:30`)); day0.setHours(0, 0, 0, 0);
  const dayN = Math.round((today - day0) / 86400e3);
  const tabDay = Number((cfg.scheduleTab.match(/\bday\s*(\d+)/i) || [])[1]);
  if (!cfg.timedOff && (dayN < cfg.fifteenTimedFromDay || tabDay !== dayN)) {
    cfg.timedOff = true;
    log(`15 Days · today is Day ${dayN} but "${cfg.scheduleTab}" was picked – timed chats OFF, AI replies only`);
  }
}
const first = await (async () => {
  for (let i = 1; i <= 3; i++) {
    try {
      const r = await readSchedule();
      if (r.items.length || !cfg.buyers) return r;
      sheetTrouble = `no timed chats found in "${cfg.scheduleTab}"`;
      break;
    } catch (e) {
      if (!cfg.buyers) throw e;
      sheetTrouble = `couldn't read "${cfg.scheduleTab}" (${e.message})`;
      await sleep(5000 * i);
    }
  }
  return { rows: [], items: [] };
})();
if (sheetTrouble) {
  cfg.timedOff = true;
  log(`⚠ 15 Days timed chats skipped – ${sheetTrouble}. The agent still joins and answers every question.`);
}
const scheduleRows = first.rows;
// 15 Days: Telegram + SB Doers links from the day tab (fallback: the Attendee Replies tab)
// 15 Days: answer the doubt, then ONE short Telegram line (link from the day tab, else the challenge group page). Nothing more.
const community = { telegram: cfg.buyers ? (findCommunityLinks(scheduleRows).telegram || 'https://flexifunnels.com/challenge-group') : '' };
if (cfg.buyers) log(`15 Days: answers every doubt briefly + one short Telegram line (${community.telegram}) – no number asks, no support-desk line`);
function withCommunity(reply, sender, lang) {
  if (!cfg.buyers) return reply;
  const L = ['hinglish', 'hindi'].includes(lang) ? lang : 'english';
  const r = String(reply || '').replace(/https?:\/\/\S+|\bt\.me\/\S+/gi, '').replace(/\s{2,}/g, ' ').trim(); // the AI never adds its own links
  const tail = TELEGRAM_LINE[L](community.telegram);
  return r ? `${r} ${tail}` : tail;
}
let schedule = first.items;
if (!schedule.length && cfg.buyers) {
  // placeholder session window (start → +4 h) so joining/ending still work; nothing in it is ever sent (timedOff)
  const st = startDate(cfg.sessionStartClock) || new Date();
  schedule = [{ at: st, text: '', type: 'placeholder', video: '', host: '' }, { at: new Date(st.getTime() + 4 * 3600e3), text: '', type: 'placeholder', video: '', host: '' }];
}
if (!schedule.length) throw new Error(`No timed chats found in "${cfg.scheduleTab}"`);
log(`"${cfg.scheduleTab}": ${schedule.length} timed chats, ${clock(schedule[0].at)} → ${clock(schedule.at(-1).at)}${schedule.skipped ? ` · ${schedule.skipped} non-chat rows (Poll/Q&A…) left out` : ''}`);

// TEST MODE (dashboard "Play the tab's chats from now"): the whole tab is moved so its first chat goes
// out ~2 minutes after start. The pricing lock moves with it, so the 1h15m rule still holds.
// SESSION START (dashboard "Session starts at", or the auto launch slot): e.g. the 7:30 PM tab run for the 11 AM
// Sunday session – every row moves by the same amount, so "we start in 15 min" goes 15 min before 11:00.
const tabStart = !cfg.buyers ? parseSessionStart(scheduleRows) : null;
const wantStart = cfg.sessionStartOverride ? startDate(cfg.sessionStartOverride) : null;
const testShiftMs = cfg.testFromNow
  ? Date.now() + 2 * 60_000 - schedule[0].at.getTime()
  : wantStart && tabStart ? wantStart.getTime() - tabStart.getTime() : 0;
const shiftRows = (list) => list.map((x) => ({ ...x, at: new Date(x.at.getTime() + testShiftMs) }));
if (testShiftMs) {
  schedule = shiftRows(schedule);
  log(cfg.testFromNow ? `TEST MODE: chats moved to start from now → ${clock(schedule[0].at)} → ${clock(schedule.at(-1).at)}` : `Session starts at ${clock(wantStart)} (the tab is set for ${clock(tabStart)}) – every chat moved to match → ${clock(schedule[0].at)} → ${clock(schedule.at(-1).at)}`);
} else if (wantStart && !tabStart) log(`Session start ${cfg.sessionStartOverride} asked, but the tab has no start time in its top-left cell – using the tab's own times`);

// ---------- HARD RULE: no pricing before 1h15m into the session ----------
let sessionStart = (cfg.buyers && startDate(cfg.sessionStartClock)) || parseSessionStart(scheduleRows) || schedule.find((x) => !/pre/i.test(x.video))?.at || schedule[0].at;
if (testShiftMs && (cfg.buyers || parseSessionStart(scheduleRows))) sessionStart = new Date(sessionStart.getTime() + testShiftMs);
let unlockAt = new Date(sessionStart.getTime() + cfg.priceUnlockMin * 60_000);
// facts the AI can always use: when this session runs (from the timesheet)
const sessionFacts = () => {
  const end = schedule.at(-1).at, hrs = Math.round(((end - sessionStart) / 3600e3) * 2) / 2;
  return [{ when: 'Asks how long the session is / when it ends / what time it started', reply: `Today's session started at ${clock(sessionStart).replace(/:00(?= )/, '')} and runs till about ${clock(end).replace(/:\d\d(?= )/, '')} (around ${hrs} hours) – please stay connected till the end.` }];
};
brain.setReplies([...replies, ...sessionFacts()]);
// answers the team saves from the dashboard land in the Attendee Replies tab – picked up every 5 min
setInterval(async () => {
  try {
    const fresh = parseReplies(await (cfg.buyers ? schedSheet : sheet).read(cfg.repliesTab));
    if (fresh.length && fresh.length !== replies.length) {
      log(`Answers updated: ${fresh.length - replies.length > 0 ? '+' : ''}${fresh.length - replies.length} (now ${fresh.length})`);
      replies = fresh;
      brain.setReplies([...replies, ...sessionFacts()]);
    }
  } catch {}
}, 5 * 60_000).unref();
if (cfg.buyers) unlockAt = new Date(0); // no pricing hold at all
// HARD RULE: no number asks of any kind before 1 hour into the session (NUMBER_UNLOCK_MIN, default 60)
// CLOSING PUSH (default 1h45 in → 9:15 PM for the 7:30 session): every message from someone without a number gets a soft number invite
// number push starts right after the pitch (pricing unlock); the last stretch (closingPushMin) switches to "thanks for staying" wording
const closingPhase = () => !cfg.buyers && cfg.autoReply && Date.now() >= Math.min(unlockAt.getTime(), sessionStart.getTime() + cfg.closingPushMin * 60_000);
const pushPurpose = () => (Date.now() >= sessionStart.getTime() + cfg.closingPushMin * 60_000 ? 'closing' : 'pitch');
const closingAsks = new Map(); // name → { count, last }
function canClosingAsk(sender) {
  if (hasNumber.has(sender)) return false;
  const a = closingAsks.get(sender);
  return !a || (a.count < cfg.closingNudgeMax && Date.now() - a.last >= cfg.closingNudgeGapMin * 60_000);
}
function noteClosingAsk(sender) {
  const a = closingAsks.get(sender) || { count: 0, last: 0 };
  a.count++; a.last = Date.now(); closingAsks.set(sender, a);
}
const numberLocked = () => !cfg.buyers && Date.now() < sessionStart.getTime() + cfg.numberUnlockMin * 60_000;
const pricingLocked = () => !cfg.buyers && Date.now() < unlockAt.getTime();
// sales webinars, first minutes (7:30 → 7:45): solve the little doubt in one line, then keep them watching
const earlyPhase = () => !cfg.buyers && Date.now() < sessionStart.getTime() + cfg.fullAnswersMin * 60_000;
const STAY = {
  english: (n) => [`Do stay connected${n ? `, ${n}` : ''} – this is explained step by step in today's session 🙏`, `Please keep watching${n ? `, ${n}` : ''}, the full details come up in the session itself.`, `Stay with us till the end${n ? `, ${n}` : ''} – it's all covered in today's session.`],
  hinglish: (n) => [`Session dhyan se dekhte rahiye${n ? ` ${n} ji` : ''}, aage ye step by step samjhaya jayega 🙏`, `Bas session se jude rahiye${n ? ` ${n} ji` : ''}, poori detail aaj ke session mein hi milegi.`, `End tak session dekhiye${n ? ` ${n} ji` : ''}, ye sab aaj cover hoga.`],
  hindi: (n) => [`सेशन ध्यान से देखते रहिए${n ? ` ${n} जी` : ''}, आगे ये स्टेप बाय स्टेप समझाया जाएगा 🙏`, `बस सेशन से जुड़े रहिए${n ? ` ${n} जी` : ''}, पूरी डिटेल आज के सेशन में ही मिलेगी।`],
};
let stayIdx = 0;
const stayLine = (lang, n) => { const L = STAY[lang] ? lang : 'english'; const l = STAY[L](n); return l[stayIdx++ % l.length]; };
if (!cfg.buyers) log(`Short answers + "keep watching the session" until ${clock(new Date(sessionStart.getTime() + cfg.fullAnswersMin * 60_000))} (${cfg.fullAnswersMin} min) – after that every FlexiFunnels / FlexiGenie doubt is solved fully`);
log(cfg.buyers ? `Session start ${clock(sessionStart)} · buyers session – no pricing lock` : `Session start ${clock(sessionStart)} → number asks from ${clock(new Date(sessionStart.getTime() + cfg.numberUnlockMin * 60_000))} (${cfg.numberUnlockMin} min) · pricing unlocks at ${clock(unlockAt)} (${cfg.priceUnlockMin} min)`);
if (!cfg.buyers && cfg.autoReply) log(`After-pitch number push from ${clock(unlockAt)} (plan / EMI / bonuses help → "type your WhatsApp number"), switching to the closing wording at ${clock(new Date(sessionStart.getTime() + cfg.closingPushMin * 60_000))} (${cfg.closingPushMin} min): every message from someone without a number gets a soft "thanks for staying – share your number" reply (max ${cfg.closingNudgeMax} per person, ${cfg.closingNudgeGapMin} min apart)`);
const sentKeys = new Set();

async function reloadSchedule() {
  try {
    const { rows, items } = await readSchedule();
    if (!items.length) return; // never swap a working copy (or the placeholder) for an empty one
    schedule = shiftRows(items);
    const st = cfg.buyers ? null : parseSessionStart(rows);
    if (st) {
      sessionStart = new Date(st.getTime() + testShiftMs);
      unlockAt = new Date(sessionStart.getTime() + cfg.priceUnlockMin * 60_000);
    }
  } catch (e) {
    log('schedule reload failed, keeping previous copy:', e.message);
  }
}

await agentLog.init();
await numbers.init();
record('START', '', '', '', `tab="${cfg.scheduleTab}" dryRun=${cfg.dryRun} autoReply=${cfg.autoReply} · pricing unlocks ${clock(unlockAt)}`);
if (sheetTrouble) record('WARNING', '', '', '', `timed chats off – ${sheetTrouble}; still answering everyone`);
const history = new History({ cfg, today, clock, log }); // written once, when the webinar ends

// ---------- Wait until it's time to join ----------
const joinAt = schedule[0].at.getTime() - cfg.joinEarlyMin * 60_000;
if (cfg.directUrl) log('Direct Zoom link given – joining right away as the host account');
else if (Date.now() < joinAt) {
  log(`Waiting until ${clock(new Date(joinAt))} to join`);
  while (Date.now() < joinAt) await sleep(Math.min(30_000, joinAt - Date.now()));
}

// ---------- Zoom ----------
const zoom = new Zoom(cfg);
await zoom.launch();
let loggedIn = await zoom.isLoggedIn();
if (!loggedIn && cfg.zoomEmail && cfg.zoomPassword) {
  log(`Zoom session expired – signing in with ${cfg.zoomAccount === 'arman' ? 'ZOOM_EMAIL_FIFTEEN / ZOOM_PASSWORD_FIFTEEN' : 'ZOOM_EMAIL / ZOOM_PASSWORD'}…`);
  const r = await zoom.loginWithRetries(cfg.zoomEmail, cfg.zoomPassword, { onTry: (i, why) => log(`Sign-in attempt ${i} did not work (${why}) – trying again`) });
  loggedIn = r.ok;
  if (r.ok) {
    log(`Signed in to Zoom again${r.tries > 1 ? ` (attempt ${r.tries})` : ''} – the fresh session is saved back to GitHub after this run`);
    record('LOGIN', '', '', '', `session expired – signed in automatically${r.tries > 1 ? ` (attempt ${r.tries})` : ''}`);
  } else { globalThis.__lastLoginWhy = r.reason; log(`Automatic sign-in failed: ${r.reason}`); }
}
// HARD RULE: each webinar uses ITS OWN Zoom account (10 Min Business = ZOOM_EMAIL, 15 Days = ZOOM_EMAIL_FIFTEEN).
// If the saved login belongs to another account, sign out and sign in with the right one.
if (loggedIn && cfg.zoomEmail) {
  const me = await zoom.whoAmI().catch(() => '');
  if (me && me.toLowerCase() !== cfg.zoomEmail.trim().toLowerCase()) {
    log(`Saved Zoom login is ${mask(me)}, but this run must use ${mask(cfg.zoomEmail)} – switching account…`);
    await zoom.signOut();
    const r = cfg.zoomPassword ? await zoom.loginWithRetries(cfg.zoomEmail, cfg.zoomPassword, { onTry: (i, why) => log(`Sign-in attempt ${i} did not work (${why}) – trying again`) }) : { ok: false, reason: 'no password secret' };
    loggedIn = r.ok;
    if (r.ok) record('LOGIN', '', '', '', `switched from ${mask(me)} to ${mask(cfg.zoomEmail)} (right account for ${cfg.webinarName})`);
    else log(`Could not sign in as ${mask(cfg.zoomEmail)}: ${r.reason}`);
  }
}
if (loggedIn) {
  fs.writeFileSync('.session-ok', 'ok'); // tells the workflow it's safe to save the refreshed session
  log(`Zoom session is logged in as ${mask(await zoom.whoAmI().catch(() => ''))}`);
} else {
  // Logged out = Zoom would let it in only as an attendee, who can't see other people's chats or
  // reply privately. Stop with a clear message instead of sitting in the webinar doing nothing.
  const msg = 'Zoom login has expired and automatic sign-in did not work. On your Mac run: bash ~/webinar-chat-automation/scripts/refresh-session.sh, paste into the ' + ({ arman: 'ZOOM_SESSION_B64_FIFTEEN', admin: 'ZOOM_SESSION_B64_ADMIN' }[cfg.zoomAccount] || 'ZOOM_SESSION_B64') + ' secret and launch again.';
  log(`ERROR: ${msg}`);
  // a flaky sign-in gets one more chance on a fresh GitHub machine (the crash restart); a wrong password, a code
  // request or a missing password can't be fixed by a restart
  const lastWhy = String(globalThis.__lastLoginWhy || '');
  const fixable = cfg.zoomPassword && !/wrong|incorrect|invalid|verification code|SSO|no password/i.test(lastWhy);
  record('ERROR', '', '', '', fixable ? `${msg} – trying once more automatically on a fresh machine` : msg);
  if (!fixable || cfg.restartCount >= 1) noRestart();
  await agentLog.close().catch(() => {});
  await zoom.close();
  process.exit(1);
}

let triedAlt = false;
async function joinWithRetry() {
  // The agent STARTS the webinar itself (host account) a few minutes before the first timed chat – real runs only.
  // Window ends 45 min after the first chat, so it can never restart a webinar that already finished.
  // 15 Days: the launch itself is the signal – the agent starts the webinar as soon as it reaches Zoom (arman@ hosts it)
  const canStart = cfg.startWebinar && !cfg.dryRun && !cfg.testFromNow && !cfg.directUrl && !cfg.panelistUrl;
  startPlan.at = !canStart ? 0 : cfg.buyers ? Date.now() : schedule[0].at.getTime() - cfg.startWebinarBeforeMin * 60_000;
  startPlan.until = canStart ? schedule[0].at.getTime() + 45 * 60_000 : 0;
  // A run that starts hours before its webinar (e.g. a second launch that waited in GitHub's queue until the first
  // agent finished at midnight) would sit idle all night – stop it cleanly instead.
  const early = schedule[0].at.getTime() - Date.now();
  if (!cfg.directUrl && !cfg.testFromNow && early > 3 * 3600e3) {
    const msg = `Started ${Math.round(early / 3600e3)} h before the first chat (${clock(schedule[0].at)}) – this looks like an extra launch, so it stops. The next webinar starts on its own.`;
    log(`TOO EARLY: ${msg}`);
    record('NO WEBINAR', '', '', '', msg);
    await agentLog.close().catch(() => {});
    await zoom.close();
    process.exit(0);
  }
  // Stays idle until the webinar is live, then joins. Keeps trying until JOIN_WAIT_MIN (default 75) after
  // the first timed chat – so a late start is still picked up.
  // keep trying until 75 min after the first chat – or, when (re)started mid-webinar, until the last timed chat
  const deadline = cfg.directUrl && cfg.testFromNow ? Date.now() + 60 * 60_000 : Math.max(schedule[0].at.getTime() + cfg.joinWaitMin * 60_000, schedule.at(-1).at.getTime());
  log(`Waiting for the webinar to go live – will keep trying until ${clock(new Date(deadline))}`);
  if (startPlan.at) log(cfg.buyers ? 'The agent starts the 15 Days webinar itself as soon as it reaches Zoom (unless it is already live)' : `The agent starts the webinar itself at ${clock(new Date(startPlan.at))} (${cfg.startWebinarBeforeMin} min before the first chat) unless the team has started it already`);
  for (let i = 1; Date.now() < deadline; i++) {
    try {
      const how = await zoom.join(cfg.joinUrl, { panelistUrl: cfg.panelistUrl, directUrl: cfg.directUrl, deadline, onWait: waitNote, startAt: startPlan.at, startUntil: startPlan.until });
      const role = await zoom.role().catch(() => 'unknown');
      log(`Joined the webinar via ${how} as ${role}`);
      record('JOINED', '', '', '', `via ${how} · role: ${role}`);
      { const ze = await zoom.zoomErrorBox().catch(() => ''); if (ze) { log(`⚠ ${ze} right after joining – Zoom shows "Something went wrong" (pressed Retry 3×); the connection check will rejoin`); record('NEEDS TEAM', '', '', '', `${ze} after joining – rejoining automatically; if it keeps happening, start/rejoin the webinar from Zoom yourself`); } }
      const probe = await zoom.readChat().catch(() => []);
      log(`Chat check: ${probe.length} message(s) visible · ${await zoom.diagnose('after-join').catch((e) => 'diag failed ' + e.message)}`);
      if (role === 'attendee' || how === 'audience link') {
        // This Zoom account is not a host/panelist of this webinar. Never stay as an attendee:
        // 1) sign in with the other Zoom account and rejoin  2) otherwise stop with a clear message.
        const me = await zoom.whoAmI().catch(() => '');
        log(`This Zoom account (${mask(me)}) is NOT a host of this webinar – Zoom let it in only as an attendee`);
        if (!triedAlt && cfg.altZoomEmail && cfg.altZoomPassword && cfg.altZoomEmail.toLowerCase() !== me.toLowerCase()) {
          triedAlt = true;
          log(`Switching to the other Zoom account (${mask(cfg.altZoomEmail)}) and joining again…`);
          await zoom.signOut();
          const r = await zoom.loginWithRetries(cfg.altZoomEmail, cfg.altZoomPassword, { tries: 2 });
          if (r.ok) {
            fs.rmSync('.session-ok', { force: true }); // don't save this account over the other webinar's saved login
            record('LOGIN', '', '', '', `switched to ${mask(cfg.altZoomEmail)} – first account was not a host`);
            i = 0; // fresh attempts with the new account
            continue;
          }
          log(`Could not sign in to the other account: ${r.reason}`);
        }
        const msg = `Joined only as an ATTENDEE (no host powers with ${mask(me)}${triedAlt ? ' or ' + mask(cfg.altZoomEmail) : ''}). Stopped so nothing goes wrong. This run uses ${mask(cfg.zoomEmail)} – start the webinar from that Zoom account (or make it an alternative host / panelist), or choose the other Zoom account in step 03 on the dashboard.`;
        log(`ERROR: ${msg}`);
        record('ERROR', '', '', '', msg);
        noRestart();
        await agentLog.close().catch(() => {});
        await zoom.close();
        process.exit(1);
      }
      return;
    } catch (e) {
      log(`Join attempt ${i} failed: ${e.message}`);
      await sleep(20_000);
    }
  }
  // No live webinar (holiday, cancelled, not scheduled today): finish cleanly instead of failing.
  const msg = `No live webinar found to join (waited until ${clock()}). Nothing was sent. If there is no webinar on some days, set "On" to no in the Auto Schedule tab.`;
  log(`NO WEBINAR: ${msg}`);
  record('NO WEBINAR', '', '', '', msg);
  await agentLog.close().catch(() => {});
  await zoom.close();
  process.exit(0);
}
await joinWithRetry();

// ---------- Send queue (one sender, so nothing types over anything else) ----------
// Timed chats go out exactly on cue. Private messages wait a human "read + type" time and are
// rate-limited, so the chat feels like Sir answering people one by one – never a burst of bot replies.
const queue = []; // { prio, text, to, kind, said, at, notBefore, skipIf }
const rand = (a, b) => a + Math.random() * (b - a);
function humanDelay(text) {
  if (!cfg.humanize) return 0;
  const typing = Math.min(25_000, String(text).length * rand(45, 80)); // ~13–22 chars/sec
  return rand(4_000, 9_000) + typing; // read, think, type
}
const enqueue = (job) => {
  const at = Date.now();
  queue.push({ at, notBefore: job.to ? at + humanDelay(job.text) : at, ...job });
};
const privateSent = []; // timestamps of private sends (for the per-minute caps)
const asksSent = [];
const perMin = (arr) => {
  const cut = Date.now() - 60_000;
  while (arr.length && arr[0] < cut) arr.shift();
  return arr.length;
};
let lastSend = 0;
// "Crowd mode": Sir (in the recording or a timed chat) asked everyone to type something, so dozens of
// people answer at once. Then only clear, real questions get an AI reply.
let lastPromptAt = 0;
let lastIncomingAt = Date.now();
const arrivals = []; // { at, sender }
function crowdMode() {
  const now = Date.now();
  while (arrivals.length && now - arrivals[0].at > 60_000) arrivals.shift();
  return now - lastPromptAt < 3 * 60_000 || new Set(arrivals.map((a) => a.sender)).size >= 6;
}
const WANTS_CALL = /\b(talk to (the )?(support|team|mentor|someone|you)|speak (to|with) (the )?(support|team|mentor|someone)|support team|customer (care|support)|call me|call karo|call kar(iye|na|do)|callback|call back|phone kar|baat kar(ni|na|ni hai|wa)|mentor ka (number|no)|support ka (number|no)|contact (number|no) (do|dijiye|de do|send|bhejo)|give (me )?(your|the|mentor'?s?|support) (number|contact))\b/i;
// "payment done / maine pay kar diya / purchased now" – someone who JUST paid (only treated so after the pitch)
const PAID_NOW = /\b(payment (is )?(done|successful|complete[d]?|ho gay[aie]|ho gaya hai|kar d(i|iya|i hai)|kar diya hai)|paid (now|just now|successfully|done)|(i|we) (have )?(just )?(paid|purchased|bought|enrolled|made the payment)|maine (pay|payment|purchase)|pay (kar|kr) (diya|di|dia)|payment (kar|kr) (diya|di|dia|li)|purchase (kar|kr) (liya|li)|(enroll|join)(ed)? (kar|kr) (liya|li)|order (placed|ho gaya)|done (the )?payment|payment kiya|paisa (bhej|de) diya|amount (paid|pay kar diya))\b/i;
const OLD_PURCHASE = /\b(last year|pehle|before|earlier|kal|yesterday|mother|mom|mumma|mummy|father|papa|dad|wife|husband|brother|sister)\b/i;
// buying help right after the pitch: link not opening, payment failing, EMI / no-cost EMI / Bajaj / UPI / card / token
const BUY_HELP = /\b(link (is )?(not|nahi|nhi|na) (working|work|chal|khul|open|opening)|link (kaam|kam) (nahi|nhi)|unable to pay|can'?t pay|cannot pay|not able to pay|payment (fail|failed|failing|declined|nahi ho|nhi ho|not going|not happening|stuck|error|pending)|transaction (fail|failed|declined)|emi|no.?cost emi|bajaj( finance)?|installments?|kisht|kist|upi|gpay|phonepe|paytm|credit card|debit card|card (declined|nahi|not)|token|checkout|amount (deduct|deducted|cut|kat))\b/i;
const ALREADY_PAID = /\b(already (paid|enrolled|purchased|bought|subscribed|a (member|customer|buyer))|(had|have|has) (already )?(enrolled|paid|purchased|bought) (this|it|last)|enrolled (this|it )?last year|paid (this|the|that) amount|(mother|mom|mumma|mummy|father|papa|dad|wife|husband|brother|sister)\b[^.]{0,60}\b(enrolled|paid|purchased|bought))/i;
const STRONG_QUESTION = /[?？]|\b(what|how|why|when|where|which|kya|kaise|kese|kaisa|kyu|kyun|kab|kahan|kitna|kitni|kitne|price|cost|fee|fees|emi|refund|payment|pay|link|login|access|problem|issue|error|support|hindi)\b|क्या|कैसे|कितना|कब|कहाँ|क्यों/i;

// Proof the agent is still connected: a message it sends to Everyone must appear in its own chat.
// Two in a row that don't → the Zoom window has dropped out of the webinar → the watchdog rejoins.
let echoMisses = 0;
let echoProven = false; // the check only counts once it has worked at least once (Zoom markup can change)
function checkEcho(text) {
  setTimeout(async () => {
    if (!running) return;
    if (await zoom.seenInChat(text)) {
      echoMisses = 0;
      echoProven = true;
    } else if (echoProven) {
      echoMisses++;
      log(`⚠ Sent "${text.slice(0, 40)}…" but it did not appear in the chat (${echoMisses} in a row)`);
    }
  }, 6000);
}

let timedFails = 0; // 15 Days: timed chats failing in a row
async function senderLoop() {
  while (running) {
    const now = Date.now();
    if (!queue.length || now - lastSend < cfg.sendGapMs) {
      await sleep(250);
      continue;
    }
    const privateFull = perMin(privateSent) >= cfg.maxPrivatePerMin;
    const asksFull = perMin(asksSent) >= cfg.maxAsksPerMin;
    const ready = queue
      .filter((j) => j.notBefore <= now)
      .filter((j) => !j.to || !privateFull || j.kind === 'TEAM REPLY') // public timed chats and team replies are never held back
      .filter((j) => j.kind !== 'NUMBER ASK' || !asksFull)
      .sort((a, b) => a.prio - b.prio || a.notBefore - b.notBefore);
    const job = ready[0];
    if (!job) {
      await sleep(250);
      continue;
    }
    queue.splice(queue.indexOf(job), 1);
    if (job.skipIf?.()) continue; // e.g. a number ask for someone who has since shared their number
    if (job.to && job.kind !== 'NUMBER' && job.kind !== 'TEAM REPLY' && now - job.at > 15 * 60_000) {
      record('SKIPPED', job.to, job.text, job.said || '', 'reply waited over 15 min – too late to feel natural');
      continue;
    }
    try {
      await zoom.send(job.text, job.to);
      ownTexts.add(norm(job.text));
      if (!job.to) checkEcho(job.text);
      if (!job.to && /^TIMED/.test(job.kind) && /\b(type|comment|write|tell|reply|drop|answer|share your (city|goal|business|niche|experience))\b/i.test(job.text) && !asksForNumber(job.text)) lastPromptAt = Date.now();
      record(job.kind, job.to, job.text, job.said || '', job.note || '');
      if (/^TIMED/.test(job.kind)) timedFails = 0;
      job.onDone?.(true);
      if (job.qa) history.qaRow({ ...job.qa, reply: job.text });
      if (job.to) {
        privateSent.push(Date.now());
        if (job.kind === 'NUMBER ASK') asksSent.push(Date.now());
        remember(job.to, 'me', job.text);
        recentSent.push(job.text);
        if (recentSent.length > 8) recentSent.shift();
      }
    } catch (e) {
      if (/sent privately/i.test(e.message)) ownTexts.add(norm(job.text));
      // a message for Everyone held because "to:" wasn't Everyone → try once more in a few seconds
      if (!job.to && /held/i.test(e.message) && !job.retried) {
        job.retried = true;
        job.notBefore = Date.now() + 5000;
        queue.push(job);
        log(`"to:" wasn't Everyone – holding "${job.text.slice(0, 40)}…" and retrying`);
      } else if (cfg.buyers && /^TIMED/.test(job.kind)) {
        // 15 Days: a timed chat that won't send is simply dropped (no retries holding the sender) – answering people comes first.
        // After 3 timed chats in a row fail, timed chats switch off for the rest of the session.
        timedFails += 1;
        record('FAILED', job.to, job.text, '', `${e.message} – timed chat skipped (15 Days keeps answering people)`);
        if (timedFails >= 3 && !cfg.timedOff) {
          cfg.timedOff = true;
          for (let i = queue.length - 1; i >= 0; i--) if (/^TIMED/.test(queue[i].kind)) queue.splice(i, 1);
          log('⚠ 3 timed chats in a row failed – timed chats OFF for this session; still answering every question');
          record('WARNING', '', '', '', 'timed chats switched off after 3 failures in a row – AI replies continue');
        }
      } else if (!/sent privately/i.test(e.message) && (job.tries || 0) < 3) {
        // NOTHING is dropped on a hiccup (chat box not found for a moment, Zoom busy, person briefly not in the
        // "to" list…): reopen the chat and try again – after 8 s, 25 s and 60 s – before giving up
        job.tries = (job.tries || 0) + 1;
        job.notBefore = Date.now() + [8, 25, 60][job.tries - 1] * 1000;
        job.at = Math.max(job.at || 0, Date.now() - 10 * 60_000); // a retry never counts as "too late" for the first 10 min
        queue.push(job);
        log(`send failed (${job.kind} → ${job.to || 'Everyone'}): ${e.message} – retry ${job.tries}/3 in ${[8, 25, 60][job.tries - 1]} s`);
        await zoom.openChat().catch(() => {});
      } else {
        log(`send failed (${job.kind} → ${job.to || 'Everyone'}): ${e.message}`);
        record('FAILED', job.to, job.text, job.said || '', e.message);
        job.onDone?.(false, e.message);
      }
      zoom.currentReceiver = undefined; // force re-selecting the receiver next time
    }
    lastSend = Date.now();
  }
}

// AI was down for a question → one more try, else a holding reply so the attendee is never left unanswered.
async function retryAfterAiFail(sender, text, lang, askNow, ctx) {
  if (!running) return;
  if (lastReplyTo.has(sender) && Date.now() - lastReplyTo.get(sender) < 60_000) return; // answered meanwhile (e.g. by the team)
  const d = await aiSlot(() => brain.decide({ text, hasNumber: hasNumber.has(sender), askNow, ...ctx() })).catch(() => ({}));
  if (d && (d.action === 'reply' || d.action === 'escalate') && d.reply) {
    enqueue({ prio: 2, text: withCommunity(d.reply, sender, lang), to: sender, kind: 'REPLY', said: text, note: `${lang} · after AI retry`, qa: { name: sender, lang, question: text, status: 'Answered' } });
    lastReplyTo.set(sender, Date.now());
    log(`AI retry worked for ${sender}`);
    return;
  }
  const n = firstName(sender);
  const L = ['hinglish', 'hindi'].includes(lang) ? lang : 'english';
  const help = (FALLBACK.help[L] || FALLBACK.help.english)(n);
  const invite = !cfg.buyers && !numberLocked() && !hasNumber.has(sender) && askNow ? ' ' + (FALLBACK.ask[L] || FALLBACK.ask.english)('') : '';
  enqueue({ prio: 2, text: cfg.buyers && community.telegram ? withCommunity('', sender, lang, 'issue') : help + invite, to: sender, kind: 'REPLY', said: text, note: `${lang} · holding reply – AI was down, team follows up` });
  if (invite) noteAsk(sender);
  lastReplyTo.set(sender, Date.now());
  log(`AI still down – sent a holding reply to ${sender}`);
}

// ---------- Timed chats from the sheet ----------
// When a timed chat goes out. Pricing chats (Price rows, money in Pitch rows, checkout links) never go out
// before the unlock: a few minutes early → held and posted at the unlock, in order; earlier → skipped.
function sendTime(item) {
  if (!isPricingChat(item) || item.at >= unlockAt) return item.at;
  const early = unlockAt - item.at;
  return early <= cfg.priceDeferMin * 60_000 ? new Date(unlockAt.getTime() + Math.max(0, cfg.priceDeferMin * 60_000 - early) / 60) : null;
}

const runStartedAt = Date.now();
let quietSkipped = 0;
async function scheduleLoop() {
  if (cfg.timedOff) { log('Replies-only mode: timed chats from the sheet are OFF – the agent only answers people and saves numbers'); return; }
  setTimeout(() => { if (quietSkipped) log(`${quietSkipped} timed chats were already past when this run started – skipped (the next one goes out on time)`); }, 20_000);
  let lastReload = Date.now();
  while (running) {
    if (cfg.timedOff) return; // switched off mid-session (15 Days: timed chats kept failing)
    const now = Date.now();
    for (const item of schedule) {
      if (sentKeys.has(item.key)) continue;
      const at = sendTime(item);
      if (!at) {
        if (item.at.getTime() <= now) {
          sentKeys.add(item.key);
          record('SKIPPED', '', item.text, '', `row ${item.row} @ ${item.host}: pricing is locked until ${clock(unlockAt)}`);
        }
        continue;
      }
      if (at.getTime() > now) continue;
      sentKeys.add(item.key);
      const lateSec = (now - at.getTime()) / 1000;
      if (lateSec > cfg.lateGraceSec) {
        // chats that were already past when this run started (e.g. a restart mid-webinar) are skipped quietly
        if (at.getTime() < runStartedAt - 60_000) { quietSkipped++; continue; }
        record('SKIPPED', '', item.text, '', `row ${item.row} was ${Math.round(lateSec)}s overdue`);
        continue;
      }
      const held = at.getTime() !== item.at.getTime() ? ` · held until pricing unlock ${clock(unlockAt)}` : '';
      enqueue({ prio: 0, text: item.text, to: null, kind: `TIMED ${item.type}`.trim(), note: `row ${item.row} @ ${item.host}${held}` });
    }
    if (now - lastReload > 60_000) {
      lastReload = now;
      await reloadSchedule();
    }
    await sleep(500);
  }
}

// ---------- Attendee chats ----------
const pending = new Map(); // sender → { texts: [], timer }
const lastReplyTo = new Map();
const objectionHits = []; // { key, sender, at }
const objectionPosted = new Map();
const newNumberNames = [];
let aiBusy = 0;

const teamSet = new Set([cfg.agentName.toLowerCase(), 'me', ...cfg.teamNames]);
// The agent's own messages show up in the chat under the Zoom account's name (e.g. the host's name).
// Anyone who "says" exactly what the agent just sent is the agent itself → treated as team from then on.
const ownTexts = new Set();
const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
function cleanSender(raw) {
  const role = /\((host|co-host|panelist|panelists)\)/i.test(raw);
  const name = raw.replace(/\s+to\s+(everyone|me|all .*|hosts? and panelists.*|panelists?.*)$/i, '').replace(/\((host|co-host|panelist|me)\)/gi, '').trim();
  return { name, isTeam: role || teamSet.has(name.toLowerCase()) };
}

// ---------- Per-person memory (language, short history) ----------
const people = new Map(); // name → { lang, msgs, history: [{who, text}] }
const recentSent = []; // last private messages to anyone – the AI avoids repeating their phrasing
function person(name) {
  if (!people.has(name)) people.set(name, { lang: null, msgs: 0, history: [] });
  return people.get(name);
}
function remember(name, who, text) {
  const p = person(name);
  p.history.push({ who, text: String(text).slice(0, 300) });
  if (p.history.length > 8) p.history.shift();
}
function noteIncoming(name, text) {
  const p = person(name);
  p.msgs++;
  const l = detectLang(text);
  // Hindi / Hinglish are strong signals; a one-word English "Yes" shouldn't flip a Hinglish speaker to English.
  if (l && (l !== 'english' || !p.lang || String(text).trim().split(/\s+/).length > 3)) p.lang = l;
  remember(name, 'them', text);
}
const langOf = (name) => person(name).lang || 'english';

// ---------- Numbers come first ----------
// Saved the moment the number appears in chat (not when the thank-you goes out), so it shows up right away.
const savedNumbers = new Set();
const thankedNumbers = new Set();
const reconfirmed = new Map(); // sender → when we last confirmed a number they typed again
const hasNumber = new Set(); // attendee names who have shared a number
// numbers already saved today (by an earlier run of the same webinar) – never saved, chimed or asked again
if (!cfg.buyers) {
  try {
    const rows = await sheet.read(cfg.numbersTab, 'A:F');
    let n = 0;
    for (const r of rows.slice(1)) {
      if (String(r[0]).trim() !== today || String(r[5] || '').trim() !== cfg.scheduleTab) continue;
      const name = String(r[2] || '').trim(), phone = String(r[3] || '').replace(/\D/g, '');
      if (!name || phone.length < 10) continue;
      savedNumbers.add(`${name.toLowerCase()}|${phone.slice(-10)}`);
      thankedNumbers.add(phone.slice(-10));
      hasNumber.add(name);
      n++;
    }
    if (n) log(`Loaded ${n} number(s) already saved today – they won't be saved or asked again`);
  } catch {}
}
// attendee messages already logged today (by an earlier run) – a restart never logs or answers them twice
const loggedToday = new Map(); // "sender|text" → count
try {
  const rows = await sheet.read(cfg.logTab, 'A:F');
  for (const r of rows) if (String(r[0]).trim() === today && String(r[2]).trim() === 'IN') { const k = `${String(r[3]).trim()}|${String(r[5]).trim()}`; loggedToday.set(k, (loggedToday.get(k) || 0) + 1); }
  if (loggedToday.size) log(`Loaded today's chat so far (${[...loggedToday.values()].reduce((a, b) => a + b, 0)} attendee messages) – none of them is logged or answered twice`);
} catch {}
const asks = new Map(); // name → { count, last } number asks sent (replies that ask count too)
let bankIdx = 0;

function noteAsk(sender) {
  const a = asks.get(sender) || { count: 0, last: 0 };
  a.count++;
  a.last = Date.now();
  asks.set(sender, a);
}
function canAsk(sender) {
  if (hasNumber.has(sender)) return false;
  const a = asks.get(sender);
  return !a || (a.count < cfg.nudgeMax && Date.now() - a.last > cfg.nudgeGapMin * 60_000);
}
// AI-written private "share your number" line in their language, only for people who are really engaged.
async function askForNumber(sender, said, reason) {
  if (!cfg.autoReply || !cfg.numberNudges || numberLocked() || !canAsk(sender)) return;
  if (person(sender).msgs < cfg.nudgeAfterMessages) return; // one "Yes" isn't enough – don't bomb everyone
  noteAsk(sender);
  const angle = numberBank.length ? numberBank[bankIdx++ % numberBank.length] : null;
  const text = await brain.compose({ purpose: 'ask', sender, said, lang: langOf(sender), history: person(sender).history, recent: recentSent, angle: angle && `${angle.angle} – ${angle.line}`, pricingLocked: pricingLocked() });
  const queuedAt = Date.now();
  const skipIf = () => {
    if (hasNumber.has(sender)) return true;
    if (Date.now() - queuedAt > 10 * 60_000) {
      const a = asks.get(sender); // waited too long – drop it and let them be asked fresh later
      if (a) a.count = Math.max(0, a.count - 1);
      return true;
    }
    return false;
  };
  enqueue({ prio: 4, text, to: sender, kind: 'NUMBER ASK', said, note: `${reason}${angle ? ` · ${angle.angle}` : ''} · ${langOf(sender)}`, skipIf });
}

function saveNumber(sender, text, when = '') {
  if (cfg.buyers) return; // buyers' session: no lead collection
  const phone = findPhone(text);
  if (!phone) return;
  hasNumber.add(sender);
  // same attendee + same number → once; new number from the same person, or same number from someone else → saved
  const key = `${sender.toLowerCase()}|${phone.slice(-10)}`;
  if (savedNumbers.has(key)) return;
  savedNumbers.add(key);
  numbers.add([today, zoomTime(when) || clock(), sender, phone, text, cfg.scheduleTab]); // the time they SENT it in Zoom
  history.lead(phone);
  numbers.flush().catch((e) => log('numbers flush failed:', e.message));
  log(`Number from ${sender}: ${phone}`);
}

async function aiSlot(fn) {
  while (aiBusy >= cfg.aiConcurrency) await sleep(200);
  aiBusy++;
  try {
    return await fn();
  } finally {
    aiBusy--;
  }
}

// Only genuine questions get a reply. "Type 1" / "Yes" / emojis / city names get nothing.
const lastHoldTo = new Map();
async function handle(sender, text) {
  const phone = findPhone(text);
  const lang = langOf(sender);
  const ctx = () => ({ sender, lang, history: person(sender).history.slice(0, -1), recent: recentSent, pricingLocked: pricingLocked(), numberLocked: numberLocked() });
  const rest = phone ? text.replace(/\+?\d[\d\s-]{8,16}\d/g, ' ').replace(/^[\s,.;:-]+/, '').trim() : text;

  if (!cfg.autoReply) {
    // Timed-chats mode: no private messages at all. Numbers are still saved; real questions are logged for the team.
    if (!isTrivial(rest)) {
      record('QUESTION', sender, '', text, 'timed mode – answer manually');
      history.question();
      history.qaRow({ question: rest });
    }
    return;
  }

  if (phone && !thankedNumbers.has(phone) && !cfg.buyers) {
    thankedNumbers.add(phone);
    newNumberNames.push(firstName(sender));
    if (isTrivial(rest) || !needsReply(rest)) {
      // They shared their number (with nothing or no real question next to it, e.g. "For bajaj finance 98…"): a short professional confirmation that the number went to our senior mentors.
      const thanks = await aiSlot(() => brain.compose({ purpose: 'thanks', said: text, ...ctx() }));
      enqueue({ prio: 1, text: thanks, to: sender, kind: 'NUMBER', said: text, note: lang });
      lastReplyTo.set(sender, Date.now());
      return;
    }
    text = rest; // "9876543210, EMI hai?" → one reply that thanks them AND answers (hasNumber is already set)
  }
  const fn = firstName(sender);
  const L3 = ['hinglish', 'hindi'].includes(lang) ? lang : 'english';
  // They typed a number we ALREADY have (again, or after an earlier "EMI 98…") – never leave it unanswered:
  // a short "got it, it's with our senior mentors" (once per 10 min per person, no AI needed).
  if (phone && !cfg.buyers && (thankedNumbers.has(phone) || thankedNumbers.has(String(phone).slice(-10))) && (isTrivial(rest) || !needsReply(rest)) && Date.now() - (reconfirmed.get(sender) || 0) > 10 * 60_000) {
    reconfirmed.set(sender, Date.now());
    const msg = {
      english: `Got it${fn ? `, ${fn}` : ''} – thank you! Your number ${phone} is with our senior mentor team, they'll call you shortly.`,
      hinglish: `Mil gaya${fn ? ` ${fn} ji` : ''}, thank you! Aapka number ${phone} humari senior mentor team ke paas hai, wo aapko jaldi call karenge.`,
      hindi: `मिल गया${fn ? ` ${fn} जी` : ''}, धन्यवाद! आपका नंबर ${phone} हमारी सीनियर मेंटर टीम के पास है, वे आपको जल्दी कॉल करेंगे।`,
    }[L3];
    enqueue({ prio: 1, text: msg, to: sender, kind: 'REPLY', said: text, note: 'number shared again – confirmed' });
    lastReplyTo.set(sender, Date.now());
    return;
  }
  // AFTER THE PITCH – someone says they've paid: thank + welcome them, and ask for the number so our senior mentor
  // team can verify everything (or confirm we have it). The team gets an alert to verify the payment.
  if (!cfg.buyers && !pricingLocked() && PAID_NOW.test(text) && !OLD_PURCHASE.test(text)) {
    const have = hasNumber.has(sender);
    let msg = (have ? PAYMENT.paidHave : PAYMENT.paidAsk)[L3](fn);
    // "payment done but the link/access isn't working" → answer the problem first, then thank them AND ask for the
    // number so our senior mentor team can fix it (the number ask is always there – even if the AI is down)
    if (BUY_HELP.test(text) || /\b(access|login|not received|no (e-?mail|mail|access|link)|nahi mila|nhi mila|email nahi|mail nahi|not working|issue|problem|error)\b/i.test(text)) {
      const d = await aiSlot(() => brain.decide({ text, hasNumber: true, askNow: false, situation: 'They say they have just paid and mention a problem. In ONE or TWO short sentences, help with the problem using FACTS only (no promises about what anyone will do). Do NOT thank them for the payment and do NOT ask for their number – we add that ourselves.', ...ctx() })).catch(() => ({}));
      const tail = (have ? PAYMENT.paidProblemHave : PAYMENT.paidProblemAsk)[L3](fn);
      msg = d && d.reply ? `${d.reply} ${tail}` : tail;
    }
    enqueue({ prio: 1, text: msg, to: sender, kind: have ? 'REPLY' : 'NUMBER ASK', said: text, note: 'payment reported', onDone: (ok) => ok && record('NEEDS TEAM', sender, '', text, 'Says they have PAID – verify the payment and onboard them') });
    if (!have) noteAsk(sender);
    lastReplyTo.set(sender, Date.now());
    history.question();
    return;
  }
  // AFTER THE PITCH – buying help (link not opening, EMI, payment failing, UPI/card): solve it, then (no number yet)
  // invite the number so our senior mentor team can help them complete it.
  if (!cfg.buyers && !pricingLocked() && !numberLocked() && BUY_HELP.test(text)) {
    const have = hasNumber.has(sender);
    const d = await aiSlot(() => brain.decide({ text, hasNumber: have, askNow: false, situation: 'They are trying to buy right now (after the pitch). Solve their exact problem in ONE or TWO short, practical sentences using FACTS (payment link, EMI / payment options, prices exactly as written). If FACTS don\'t cover it, give a short helpful general tip (e.g. try another browser or payment method). Do NOT ask for their number – we add that ourselves.', ...ctx() })).catch(() => ({}));
    if (d && d.reply) {
      const msg = have ? d.reply : `${d.reply} ${PAYMENT.helpAsk[L3]()}`;
      enqueue({ prio: 1, text: msg, to: sender, kind: have ? 'REPLY' : 'NUMBER ASK', said: text, note: `buying help · ${lang}`, qa: { name: sender, lang, question: text, status: 'Answered' }, onDone: (ok) => ok && /fail|declin|deduct|cut|kat|not working|nahi|nhi/i.test(text) && record('NEEDS TEAM', sender, '', text, 'Payment / link problem while buying – help them complete it') });
      if (!have) noteAsk(sender);
      lastReplyTo.set(sender, Date.now());
      history.question();
      return;
    }
    // AI down → still never lose the lead: a short "we'll help you complete it" + the number ask (no number yet),
    // and the team is alerted to answer the actual question
    if (!have) {
      const msg = { english: `Sorry for the trouble${fn ? `, ${fn}` : ''}. `, hinglish: `Dikkat ke liye sorry${fn ? ` ${fn} ji` : ''}. `, hindi: `असुविधा के लिए खेद है${fn ? ` ${fn} जी` : ''}। ` }[L3] + PAYMENT.helpAsk[L3]();
      enqueue({ prio: 1, text: msg, to: sender, kind: 'NUMBER ASK', said: text, note: 'buying help · AI down', onDone: (ok) => ok && record('NEEDS TEAM', sender, '', text, 'Buying question while the AI was down – please answer it') });
      noteAsk(sender); lastReplyTo.set(sender, Date.now()); history.question();
      return;
    }
    // has a number → the normal flow below (AI retries, then a holding reply)
  }
  // "I want to talk to support / give me the mentor's number / call me" → the answer IS: share your number (or: we have it)
  if (!cfg.buyers && WANTS_CALL.test(text)) {
    const msg = {
      english: hasNumber.has(sender) ? `${fn ? `${fn}, we've` : "We've"} got your number already, so our senior mentors will call you personally.` : `Sure${fn ? `, ${fn}` : ''}. Just type your contact number here and our senior mentors will call you personally.`,
      hinglish: hasNumber.has(sender) ? `${fn ? `${fn} ji, aapka` : 'Aapka'} number humare paas hai, humare senior mentors aapko khud call karenge.` : `Bilkul${fn ? ` ${fn} ji` : ''}, apna contact number yahan type kar dijiye, humare senior mentors aapko personally call karenge.`,
      hindi: hasNumber.has(sender) ? `${fn ? `${fn} जी, ` : ''}आपका नंबर हमारे पास है, हमारे सीनियर मेंटर्स आपको खुद कॉल करेंगे।` : `ज़रूर${fn ? ` ${fn} जी` : ''}, अपना कॉन्टैक्ट नंबर यहाँ टाइप कर दीजिए, हमारे सीनियर मेंटर्स आपको पर्सनली कॉल करेंगे।`,
    }[L3];
    enqueue({ prio: 1, text: msg, to: sender, kind: hasNumber.has(sender) ? 'REPLY' : 'NUMBER ASK', said: text, note: 'wants a call / support' });
    if (!hasNumber.has(sender)) noteAsk(sender);
    lastReplyTo.set(sender, Date.now());
    return;
  }
  // existing buyer / already paid / family member's enrolment: the AI must never guess their status – a person checks it
  if (!cfg.buyers && ALREADY_PAID.test(text)) {
    const have = hasNumber.has(sender);
    const msg = {
      english: `Thanks for letting us know${fn ? `, ${fn}` : ''}. Our senior mentor team will check the existing enrolment and call you personally${have ? '.' : ', so please type your contact number here.'}`,
      hinglish: `Batane ke liye thank you${fn ? ` ${fn} ji` : ''}. Humari senior mentor team purani enrolment check karke aapko personally call karegi${have ? '.' : ', bas apna contact number yahan type kar dijiye.'}`,
      hindi: `बताने के लिए धन्यवाद${fn ? ` ${fn} जी` : ''}। हमारी सीनियर मेंटर टीम पुराना एनरोलमेंट चेक करके आपको पर्सनली कॉल करेगी${have ? '।' : ', बस अपना कॉन्टैक्ट नंबर यहाँ टाइप कर दीजिए।'}`,
    }[L3];
    enqueue({ prio: 1, text: msg, to: sender, kind: 'REPLY', said: text, note: 'existing enrolment – team to check', onDone: (ok) => ok && record('NEEDS TEAM', sender, '', text, 'Existing enrolment / already paid – please check their account and call them') });
    lastReplyTo.set(sender, Date.now());
    return;
  }
  // CLOSING PUSH: "1", "yes sir", "ok", a city… from someone WITHOUT a number → a soft "thanks for staying – share your
  // number" reply (no question to answer). Someone who already shared a number only gets answers to real questions.
  if (closingPhase() && !hasNumber.has(sender) && (isTrivial(text) || !needsReply(text) || (text.split(/\s+/).filter(Boolean).length <= 3 && !STRONG_QUESTION.test(text) && !PROBLEM_WORDS.test(text)))) {
    if (!canClosingAsk(sender)) {
      record('NO REPLY', sender, '', text, `closing push – already invited ${closingAsks.get(sender)?.count || 0}× (next one after ${cfg.closingNudgeGapMin} min, max ${cfg.closingNudgeMax})`);
      return;
    }
    noteClosingAsk(sender); noteAsk(sender);
    const angle = numberBank.length ? numberBank[bankIdx++ % numberBank.length] : null;
    const msg = await aiSlot(() => brain.compose({ purpose: pushPurpose(), sender, said: text, lang, history: person(sender).history, recent: recentSent, angle: angle && `${angle.angle} – ${angle.line}`, pricingLocked: pricingLocked() }));
    enqueue({ prio: 2, text: msg, to: sender, kind: 'NUMBER ASK', said: text, note: `${pushPurpose() === 'pitch' ? 'after-pitch number push' : 'closing push'} · ${lang}`, skipIf: () => hasNumber.has(sender) });
    lastReplyTo.set(sender, Date.now());
    return;
  }
  if (isTrivial(text)) {
    record('NO REPLY', sender, '', text, 'engagement answer ("1", "yes", emoji…) – no reply needed');
    return;
  }
  // City names, "first time", "type 2", "Cosmetic", "thank you sir"… are answers to Sir, not questions:
  // no AI call (saves the free AI limit for real questions) and no reply.
  if (!needsReply(text)) {
    record('NO REPLY', sender, '', text, 'not a question – no reply needed');
    return;
  }
  // crowd mode only filters SHORT answers (≤3 words, e.g. "yes sir", "mumbai"); anything longer goes to the AI
  if (crowdMode() && text.split(/\s+/).filter(Boolean).length <= 3 && !STRONG_QUESTION.test(text) && !PROBLEM_WORDS.test(text) && !/\b(contact|call|number|whatsapp|baat)\b/i.test(text)) {
    record('NO REPLY', sender, '', text, "answer to Sir's prompt (many people typing) – no reply needed");
    return;
  }

  // Answer first, then – in the SAME reply – a smooth transition to the number (only after the 1-hour mark,
  // max NUDGE_MAX times per person, at least NUDGE_GAP_MIN apart, never once they've shared it).
  const closing = closingPhase() && canClosingAsk(sender); // closing push: a real question gets its answer + the number invite
  const askNow = !cfg.buyers && !numberLocked() && (closing || canAsk(sender));
  if (closing) noteClosingAsk(sender);
  const early = earlyPhase();
  const d = await aiSlot(() => brain.decide({ text, hasNumber: hasNumber.has(sender), askNow, ...ctx(), ...(early ? { situation: 'The session has just started. Give only a SHORT, simple answer to their doubt in ONE sentence (max ~120 characters) – no details, steps or lists. Do NOT tell them to keep watching or say anything about the session – we add that line ourselves.' } : { situation: 'Solve their doubt about FlexiFunnels / FlexiGenie properly and clearly (what it is, how it works, features, setup, how to do something) in 1–3 short sentences, using FACTS first.' }) }));
  if (d.objection) noteObjection(d.objection, sender);
  // first minutes: the short answer + a smooth "stay in the session" line (ours, so it is never dropped)
  if (early && d.action === 'reply' && d.reply) d.reply = `${d.reply.replace(/\s+$/, '')} ${stayLine(lang, firstName(sender))}`;
  if ((d.action === 'reply' || d.action === 'escalate') && d.reply) {
    // The AI answers as much as it can. A general answer (not from the sheet's facts) or a case a person should
    // look at is still SENT – and once it's out, the dashboard shows "check this reply" so the team can follow up.
    history.question();
    const check = d.action === 'escalate' ? `needs a person – ${String(d.reason || '').slice(0, 100)}` : d.from_facts === false ? 'general answer – not from the sheet' : '';
    enqueue({
      prio: 2, text: withCommunity(d.reply, sender, lang, d.action === 'escalate' ? 'issue' : 'answer'), to: sender, kind: 'REPLY', said: text, note: lang, qa: { name: sender, lang, question: text, status: 'Answered' },
      onDone: check ? (ok) => ok && record('REVIEW', sender, d.reply, text, `Check this reply once (${check}) – send a better one from the dashboard if needed`) : undefined,
    });
    if (!cfg.buyers && !numberLocked() && asksForNumber(d.reply)) noteAsk(sender);
    lastReplyTo.set(sender, Date.now());
  } else if (d.action === 'escalate') {
    history.question();
    // nothing sendable (AI down, or its reply was only a promise) → alert so a person replies
    const aiFailed = /^AI error/i.test(d.reason || '');
    record(aiFailed ? 'AI FAILED' : 'NEEDS TEAM', sender, '', text, aiFailed ? `AI did not answer – retrying in 45 s, then a holding reply · ${String(d.reason).slice(0, 160)}` : d.reason || '');
    log(`${aiFailed ? 'AI FAILED' : 'NEEDS TEAM'}: ${sender}: ${text}`);
    history.qaRow({ question: text });
    // No question is left without an answer: AI down/busy → ask it once more in 45 s; still nothing → a short
    // holding reply (and the dashboard alert above stays, so the team can follow up properly).
    if (aiFailed) setTimeout(() => retryAfterAiFail(sender, text, lang, askNow, ctx).catch((e) => log('AI retry failed:', e.message)), 45_000);
    else if (cfg.buyers && community.telegram) { enqueue({ prio: 2, text: withCommunity('', sender, lang, 'issue'), to: sender, kind: 'REPLY', said: text, note: `${lang} · Telegram line only (AI had no answer)` }); lastReplyTo.set(sender, Date.now()); }
  } else if (d.safe_to_ask !== false && !phone && cfg.numberNudges && !cfg.buyers) {
    await aiSlot(() => askForNumber(sender, text, 'chatting, no number yet'));
  }
  // action "ignore" (greetings, compliments, chit-chat): no reply – logged so the dashboard shows why
  if (d.action === 'ignore') record('NO REPLY', sender, '', text, d.reason ? `no reply needed · ${String(d.reason).slice(0, 80)}` : 'no reply needed');
}

// When the AI can't answer: acknowledge the doubt politely and (after the 1-hour mark) add the approved transition:
//   "Sir will cover this in today's session – please stay connected till the end. If you'd like a mentor to guide
//    your first steps personally, you can share your number here."
function fallbackReply(sender, lang, { aiFailed, askNow }) {
  const n = firstName(sender);
  const first = (aiFailed || numberLocked() ? FALLBACK.later : FALLBACK.help)[lang] || FALLBACK.later.english;
  const base = first(n);
  return askNow && !numberLocked() ? `${base} ${(FALLBACK.ask[lang] || FALLBACK.ask.english)('')}` : base;
}

// Collect messages from one person for a few seconds, so "hi" + "price?" + "emi?" gets one reply.
function queueAttendee(sender, text) {
  const p = pending.get(sender) || { texts: [] };
  p.texts.push(text);
  clearTimeout(p.timer);
  const cooldownLeft = (lastReplyTo.get(sender) || 0) + cfg.attendeeCooldownSec * 1000 - Date.now();
  p.timer = setTimeout(() => {
    pending.delete(sender);
    handle(sender, p.texts.join('\n')).catch((e) => log('handle error', e.message));
  }, Math.max(4000, cooldownLeft));
  pending.set(sender, p);
}

function noteObjection(key, sender) {
  const now = Date.now();
  objectionHits.push({ key, sender, at: now });
  while (objectionHits.length && now - objectionHits[0].at > 5 * 60_000) objectionHits.shift();
  const people = new Set(objectionHits.filter((h) => h.key === key).map((h) => h.sender));
  const cooled = now - (objectionPosted.get(key) || 0) > cfg.objectionCooldownMin * 60_000;
  if (people.size >= cfg.objectionThreshold && cooled) {
    const o = objections.find((x) => x.key === key);
    if (pricingLocked() && mentionsPrice(o.chat)) return; // e.g. "EMI from Rs. 59/day" – not before the pricing section
    objectionPosted.set(key, now);
    // Not posted to Everyone any more – only the timesheet's chats go public. Logged for the team instead.
    record('NEEDS TEAM', 'Everyone', '', o.objection, `${people.size} people raised this – suggested answer: ${o.chat}`);
  }
}

// ---------- Replies typed on the dashboard ----------
// The dashboard (through the sheet's Apps Script) adds rows to the "Outbox" tab:
//   A sent at (ISO) · B to (attendee name, empty = Everyone) · C message · D status · E id · F from
// The agent picks up "pending" rows every few seconds, sends them in Zoom (private reply or to Everyone)
// and writes the status back: queued → sent / failed: reason.
const OUTBOX = 'Outbox';
const outboxSeen = new Set();
async function outboxLoop() {
  const startedAtMs = Date.now();
  while (running) {
    await sleep(3000);
    let rows = [];
    try {
      rows = await sheet.read(OUTBOX, 'A:F');
    } catch {
      continue; // no Outbox tab yet – created by the first reply from the dashboard
    }
    rows.forEach((r, i) => {
      if (i === 0) return; // header
      const [at, to, text, status, id] = r;
      const key = id || `${at}|${to}|${text}`;
      if (outboxSeen.has(key) || String(status || '').toLowerCase() !== 'pending' || !String(text || '').trim()) return;
      outboxSeen.add(key);
      const rowNo = i + 1;
      const setStatus = (st) => sheet.updateRow(OUTBOX, rowNo, [at, to, text, st, id, r[5] || '']).catch(() => {});
      // only replies typed during this run (an old pending row from another day is never sent)
      if (Date.parse(at) && Date.parse(at) < startedAtMs - 15 * 60_000) return void setStatus('expired – typed before this run');
      if (cfg.dryRun) return void setStatus('not sent – dry run');
      const name = String(to || '').trim();
      log(`Team reply from the dashboard → ${name || 'Everyone'}: ${String(text).slice(0, 60)}`);
      setStatus('queued');
      queue.push({ at: Date.now(), notBefore: Date.now(), prio: 0, text: String(text).trim(), to: name && name.toLowerCase() !== 'everyone' ? name : null, kind: 'TEAM REPLY', note: 'typed on the dashboard', onDone: (ok, why) => setStatus(ok ? 'sent' : `failed: ${String(why || '').slice(0, 120)}`) });
    });
  }
}

// Number safety net: read the whole chat from the top and save any number that isn't saved yet.
let sweepSoon = false;
let lastSweep = Date.now();
let lastTail = Date.now();
async function sweepNumbers(why) {
  lastSweep = Date.now();
  sweepSoon = false;
  const msgs = await zoom.sweepChat().catch((e) => (log('chat sweep failed:', e.message), []));
  const withIds = msgs.filter((m) => m.id && m.idx != null);
  let found = 0;
  if (withIds.length) found = intake(withIds, { catchup: true });
  else {
    // older Zoom markup without message ids: numbers only
    for (const m of msgs) {
      const { name, isTeam } = cleanSender(m.sender || '');
      if (!name || isTeam || ownTexts.has(norm(m.text))) continue;
      const said = stripQuote(m.text);
      const phone = findPhone(said);
      if (!phone || savedNumbers.has(`${name.toLowerCase()}|${phone.slice(-10)}`)) continue;
      found++;
      record('IN', name, '', m.text, `found in chat check (${why})`);
      saveNumber(name, said, m.time);
    }
  }
  const total = maxIdx >= 0 ? maxIdx + 1 : msgs.length;
  log(`Chat check (${why}): read ${new Set(withIds.map((m) => m.idx)).size || msgs.length} of ${total} messages · ${found} not seen before · ${missingPositions()} still missing`);
}

// ---------- Every message, exactly once (by Zoom's message id and position) ----------
const seenIds = new Set(); // Zoom message ids already taken in
const byIdx = new Map(); // chat position → { sender, to, time }
const pendingIds = new Map(); // id → message whose sender isn't known yet (group header off-screen)
let firstIdx = null; // first chat position this run has seen
let maxIdx = -1;
let lastGapSweep = 0;
// Takes in a batch of messages ({id, idx, sender, to, time, text}); returns how many were new.
//   catchup: the chat as it was when this run joined, and everything the full-chat check finds – logged (unless an
//            earlier run already logged it today), numbers saved, answered only if sent in the last 10 minutes
//   otherwise: live messages – logged, numbers saved, answered
function intake(list, { catchup = false } = {}) {
  let fresh = 0;
  const items = list.filter((m) => m && m.id && m.idx != null).sort((a, b) => a.idx - b.idx);
  for (const m of items) if (m.sender) byIdx.set(m.idx, { sender: m.sender, to: m.to, time: m.time });
  const take = (m) => {
    if (seenIds.has(m.id)) return true;
    let r = m;
    if (!r.sender) {
      const prev = byIdx.get(m.idx - 1); // a group continuation: same sender as the message above it
      if (!prev?.sender) return false;
      r = { ...m, sender: prev.sender, to: m.to || prev.to, time: m.time || prev.time };
    }
    byIdx.set(r.idx, { sender: r.sender, to: r.to, time: r.time });
    seenIds.add(r.id);
    pendingIds.delete(r.id);
    if (firstIdx == null || r.idx < firstIdx) firstIdx = r.idx;
    if (r.idx > maxIdx) maxIdx = r.idx;
    fresh++;
    if (catchup) {
      const { name, isTeam } = cleanSender(r.sender);
      const k = `${name}|${String(r.text).trim()}`;
      if (name && !isTeam && loggedToday.get(k) > 0) {
        loggedToday.set(k, loggedToday.get(k) - 1); // an earlier run logged it already
        saveNumber(name, stripQuote(r.text), r.time); // (no-op if saved)
        fresh--;
      } else {
        const sentAt = zoomDate(r.time);
        const recent = sentAt && Date.now() - sentAt < 10 * 60_000;
        handleIncoming(r, { note: `found in chat check${r.time ? ` · sent ${zoomTime(r.time)}` : ''}`, noReply: !recent });
      }
    } else handleIncoming(r);
    return true;
  };
  for (const m of items) if (!take(m)) pendingIds.set(m.id, m);
  for (const m of [...pendingIds.values()]) take(m); // a later batch may have filled in the sender
  return fresh;
}
// positions between the first and newest message this run has seen, that it never got → fetch them
function missingPositions() {
  if (firstIdx == null) return 0;
  let n = 0;
  for (let i = firstIdx; i <= maxIdx; i++) if (!byIdx.has(i)) n++;
  return n;
}

let joinedSeen = false;
async function chatLoop() {
  let sync = new ChatSync();
  let joinSeen = zoom.joinCount;
  let emptySince = Date.now();
  let diagN = 0;
  let dumped = false;
  let lastGapLog = 0;
  while (running) {
    let windows = [];
    try {
      windows = await zoom.readChatWindows();
    } catch (e) {
      log('readChat failed:', e.message);
    }
    if (zoom.joinCount !== joinSeen) {
      joinSeen = zoom.joinCount; // rejoined: start fresh, so chat from before is not answered again
      sync = new ChatSync();
      byIdx.clear(); pendingIds.clear(); firstIdx = null; maxIdx = -1; // positions restart after a rejoin (ids don't)
    }
    const now = windows.at(-1) || [];
    // Nothing readable for 5 min → log what the page looks like (max 3 times) so selectors can be fixed
    if (now.length) emptySince = Date.now();
    else if (Date.now() - emptySince > 5 * 60_000 && diagN < 3) {
      emptySince = Date.now();
      diagN++;
      const dg = await zoom.diagnose(`empty-chat-${diagN}`).catch(() => 'diag failed');
      log(`Chat panel still shows 0 messages · ${dg}`);
      record('WARNING', '', '', '', `chat panel empty · ${dg}`.slice(0, 480)); // in the sheet too, so it can be checked while the run is live
    }
    if (now.length && !dumped) {
      dumped = true;
      zoom.dumpChatItems().catch(() => {});
    }
    // Every snapshot of the panel since the last read, oldest first. New messages are matched by their
    // order in the chat, so repeats ("ok", "0", the same question twice) are each handled exactly once.
    let idPath = false;
    for (const win of windows) {
      if (win.some((m) => m.id && m.idx != null)) {
        idPath = true;
        if (!joinedSeen) {
          joinedSeen = true;
          intake(win, { catchup: true });
          sweepSoon = true; // then read the whole chat once: nothing typed before/while joining is lost
        } else intake(win);
        continue;
      }
      const { fresh, gap } = sync.ingest(win.filter((m) => m.sender));
      if (gap && Date.now() - lastGapLog > 60_000) {
        lastGapLog = Date.now();
        log(`⚠ Chat moved faster than Zoom keeps on screen – a few messages before "${String(fresh[0]?.text || '').slice(0, 40)}" may have been missed`);
        record('NEEDS TEAM', 'Zoom chat', '', 'Chat burst', 'A few messages may have scrolled past the agent – please glance at the Zoom chat');
      }
      for (const m of fresh) handleIncoming(m);
      if (gap) sweepSoon = true;
    }
    // a skipped position in the chat → fetch it right away (at most once a minute)
    const missing = idPath ? missingPositions() : 0;
    if (missing && Date.now() - lastGapSweep > 60_000) {
      lastGapSweep = Date.now();
      log(`${missing} message(s) scrolled past before they were read – fetching them`);
      sweepSoon = true;
    }
    if (running && (sweepSoon || Date.now() - lastSweep > 2 * 60_000)) await sweepNumbers(sweepSoon ? 'fetching missed messages' : 'every 2 min');
    // every ~10 s: re-read the newest few screens of the chat, so nothing typed is missed for more than seconds
    else if (running && idPath && Date.now() - lastTail > 10_000) {
      lastTail = Date.now();
      const tail = await zoom.tailCheck().catch(() => []);
      const got = tail.length ? intake(tail.filter((m) => m.id && m.idx != null), { catchup: true }) : 0;
      if (got) log(`Quick chat re-read: ${got} message(s) the live reader hadn't caught – now logged`);
    }
    await sleep(400);
  }
}

// "7:15:22 PM" (Zoom) → "7:15:22 pm" (sheet style)
const zoomTime = (t) => { const m = String(t || '').match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)$/i); return m ? `${Number(m[1])}:${m[2]}:${m[3] || '00'} ${m[4].toLowerCase()}` : ''; };
const zoomDate = (t) => { const c = zoomTime(t); if (!c) return null; const [hms, ap] = c.split(' '); let [h, mi, se] = hms.split(':').map(Number); if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0; const d = new Date(); d.setHours(h, mi, se, 0); return d; };
function handleIncoming(m, { note = '', noReply = false } = {}) {
  // The agent's own messages come under the team name (Saurabh Bhatnagar) and are skipped below.
  // NEVER treat an attendee as the agent just because they typed the same text as a timed chat
  // ("Yes", "T", "F", "WOW"…) – that used to silence everything they typed afterwards, numbers included.
  const { name, isTeam } = cleanSender(m.sender);
  if (!name || isTeam) return;
  record('IN', name, '', m.text, note || (m.time ? `sent ${zoomTime(m.time)}` : '')); // every attendee message, so the dashboard can show full conversations
  const said = stripQuote(m.text); // without Zoom's 'Replying to "…"' part
  arrivals.push({ at: Date.now(), sender: name });
  lastIncomingAt = Date.now();
  noteIncoming(name, said);
  history.chatter(name);
  saveNumber(name, said, m.time);
  if (!noReply) queueAttendee(name, said);
}

// "Thank you A, B & C. Our team is calling you shortly." – only real names of people who shared numbers.
async function socialProofLoop() {
  while (running) {
    await sleep(cfg.socialProofEveryMin * 60_000);
    if (!running || !newNumberNames.length || numberLocked()) continue; // its "share your number" line waits for the 1-hour mark
    const names = [...new Set(newNumberNames.splice(0))].filter(Boolean).slice(-3);
    if (!names.length) continue;
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} & ${names.at(-1)}`;
    const lines = [
      `${list} – your numbers have been shared with our senior mentors, who will call you shortly. Anyone else who would like personal guidance, please share your contact number here.`,
      `${list} – aapke numbers humare senior mentors ko bhej diye gaye hain, jald hi call aayega. Baaki sabhi bhi guidance ke liye apna contact number share kar sakte hain.`,
      `Our senior mentors will be calling ${list} shortly. Others who would like a call, please share your number in the chat.`,
    ];
    enqueue({ prio: 3, text: lines[Math.floor(Math.random() * lines.length)], to: null, kind: 'SOCIAL PROOF' });
  }
}

// ---------- Run ----------
let running = true;
// Attendee count from Zoom's Participants button – the peak goes into the webinar history.
// Every new maximum is written to the Agent Log as a PEAK row, so the dashboard's "Max attendees" card only ever
// goes up during a webinar (it counts everyone on the Participants button: attendees, hosts and panelists).
let peakAttendees = 0;
async function attendeeLoop() {
  while (running) {
    const n = await zoom.participantCount().catch(() => null);
    if (n) {
      history.attendees(n);
      if (n > peakAttendees) {
        peakAttendees = n;
        record('PEAK', '', String(n), '', `Max attendees so far: ${n} (attendees + hosts + panelists)`);
      }
    }
    await sleep(20_000);
  }
}

// Social proof ("Rahul, Iqra & Pradnya – your numbers have been shared…" to Everyone) is switched OFF for good:
// it named attendees publicly and was not in the timesheet. Only the sheet's timed chats go to Everyone.
// After the pitch (sales webinars, AI replies on): a few honest public lines.
//  • a simple "Type YES" invite (the YES answers then get a private number ask from the after-pitch push)
//  • the real count of numbers saved so far (only when it's 10+, read from what the agent has saved)
const pick = (a) => a[Math.floor(Math.random() * a.length)];
async function pitchBroadcastLoop() {
  if (cfg.buyers || !cfg.autoReply || cfg.dryRun) return;
  const plan = [
    { min: 3, kind: 'count' },
    { min: 10, kind: 'yes' },
    { min: 18, kind: 'count' },
    { min: 28, kind: 'yes' },
    { min: 35, kind: 'count' },
  ];
  const done = new Set();
  while (running) {
    const since = (Date.now() - unlockAt.getTime()) / 60_000;
    for (const [i, p] of plan.entries()) {
      if (done.has(i) || since < p.min) continue;
      done.add(i);
      if (since > p.min + 6) continue; // joined late – don't fire old ones in a burst
      if (p.kind === 'count') {
        const n = hasNumber.size;
        if (n < 10) { record('SKIPPED', '', '', '', `live count line skipped – only ${n} numbers so far (needs 10+)`); continue; }
        enqueue({ prio: 1, text: pick([`${n} people have already shared their number 🙌 Our senior mentors are calling everyone one by one – type your WhatsApp number 👇 to get your call too`, `${n} numbers in so far! 📞 Our senior mentors are calling each person personally – if you want help getting started, just type your WhatsApp number 👇`]), to: null, kind: 'TIMED Number push', note: `live count – ${n} numbers saved` });
      } else {
        enqueue({ prio: 1, text: pick([`Want our senior mentor to help you set this up personally? Type YES 👇`, `Kisko senior mentor se personally help chahiye start karne mein? Type YES 👇`]), to: null, kind: 'TIMED Number push', note: 'YES invite – YES answers get a private number ask' });
      }
    }
    await sleep(20_000);
  }
}
const workers = [senderLoop(), scheduleLoop(), chatLoop(), attendeeLoop(), outboxLoop(), pitchBroadcastLoop()];

async function shutdown(reason) {
  if (!running) return;
  running = false;
  log('Stopping:', reason);
  if (!/SIGTERM|SIGINT/.test(reason) && !(await zoom.hasEnded().catch(() => true))) await sweepNumbers('end of webinar'); // every number, before leaving
  record('STOP', '', '', '', reason);
  // Only keep the refreshed session if it's still logged in – never overwrite the good saved login
  // with a logged-out one.
  if (await zoom.isLoggedIn().catch(() => false)) await zoom.saveSession().catch((e) => log('could not save session', e.message));
  else {
    fs.rmSync('.session-ok', { force: true });
    log('WARNING: Zoom session is no longer logged in – not saving it (run save-session again)');
  }
  await Promise.all([agentLog.close(), numbers.close(), cfg.buyers ? null : history.write()]); // 15 Days: no webinar history
  await zoom.close();
}

// Every 15 s: is the agent still really in the webinar? If not, rejoin by itself (timed chats that came
// due meanwhile are sent if still within the grace time, otherwise skipped – nothing is sent twice).
let problemSince = 0;
let rejoins = 0;
async function watchdog() {
  let why = await zoom.connectionProblem().catch(() => '');
  // (a sent message not showing up in the agent's own chat view is NOT treated as a disconnect any more – it gave
  // false alarms during busy moments; only Zoom's own disconnect messages or missing meeting controls count)
  if (!why) {
    problemSince = 0;
    return;
  }
  if (!problemSince) {
    problemSince = Date.now();
    log(`⚠ Connection check: ${why} – checking again`);
    if (echoMisses < 2) return; // a screen-text hint gets one more check before rejoining
  }
  if (rejoins >= 6) return;
  rejoins++;
  echoMisses = 0;
  problemSince = 0;
  log(`⚠ The agent dropped out of the webinar (${why}) – rejoining (attempt ${rejoins})`);
  record('NEEDS TEAM', 'Zoom', '', 'Agent disconnected', `Agent dropped out of the webinar (${why}) – rejoining by itself. If this repeats, check nobody else opened the webinar with the agent's Zoom account.`);
  const deadline = Date.now() + 10 * 60_000;
  for (let i = 1; Date.now() < deadline && running; i++) {
    try {
      const how = await zoom.join(cfg.joinUrl, { panelistUrl: cfg.panelistUrl, directUrl: cfg.directUrl, deadline, onWait: waitNote });
      const role = await zoom.role().catch(() => 'unknown');
      log(`Rejoined via ${how} as ${role}`);
      record('JOINED', '', '', '', `rejoined via ${how} · role: ${role}`);
      return;
    } catch (e) {
      log(`Rejoin attempt ${i} failed: ${e.message}`);
      await sleep(15_000);
    }
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM').then(() => process.exit(0)));
process.on('SIGINT', () => shutdown('SIGINT').then(() => process.exit(0)));

while (running) {
  await sleep(15_000);
  const last = schedule.at(-1).at.getTime();
  // With a direct link it stays until the webinar itself ends (handy for tests outside the tab's times)
  // HARD RULE: stay from the moment the webinar goes live till the webinar ENDS – every message till the last one.
  // It leaves when Zoom says the webinar has ended. Backup only (in case that screen can't be read): after the last
  // timed chat, once nobody has typed for QUIET_LEAVE_MIN (30) minutes.
  if (await zoom.hasEnded().catch(() => false)) {
    await zoom.sweepChat?.().then((list) => intake(list || [], { catchup: true })).catch(() => {}); // last read before leaving
    await shutdown('webinar ended');
  } else if (Date.now() - startedAt > cfg.maxRuntimeMin * 60_000) await shutdown('max runtime reached');
  // a webinar the agent started (it is the host) is never left early – it stays till Zoom says the webinar ended
  else if (!cfg.directUrl && !zoom.startedByAgent && Date.now() > last + cfg.endAfterLastMin * 60_000 && !queue.length && Date.now() - lastIncomingAt > cfg.quietLeaveMin * 60_000) await shutdown(`all timed chats done and nobody has typed for ${cfg.quietLeaveMin} min`);
  else await watchdog();
}
await Promise.allSettled(workers);
process.exit(0);
