#!/usr/bin/env node
// The journal's channel (JOURNAL-PLAN.md §4, phase J5): a one-way Claude Code channel that wakes a running
// session when pica appends to journal/outbox.jsonl, in place of /loop's polling. No dependencies: it speaks
// MCP's stdio JSON-RPC itself (initialize, ping, and the claude/channel capability), and watches the folder
// with fs.watch, so nothing runs while the journal is quiet.
//
// The event carries only counts and kinds, never the writer's text: Claude reads the entries through
// `pica-journal pending`, where the skill's rules about what counts as an instruction apply.
//
// It also answers pica's requests to see the code a reply refers to (JOURNAL-PLAN.md §9): pica writes
// resolve-<id>.req.json in the folder, naming a reply and one of its references; this server looks the
// reference up in inbox.jsonl (never trusting pica's copy), reads it under refs.mjs's rules, and writes
// resolve-<id>-<pid>.res.json, by a rename, so pica never reads half a file. A server whose project is not the
// reply's stays silent, so another session's server can answer. Old request and response files are swept away.
//
// Started by Claude Code from the plugin manifest; during the research preview the session needs
//   claude --dangerously-load-development-channels plugin:pica-journal@pica
//
// Under OpenAI Codex (`channel.mjs --codex`, registered in the project's .codex/config.toml by setup), the same server
// wakes its session with `codex queue`, since Codex has no channels: the message is fixed here, names the journal
// skill and carries counts and kinds only, because a queued message has the authority of the person at the terminal.
// It finds its session from Codex's session files (agent.mjs ownThread), else the one a command last recorded. One
// wake is out at a time: another goes only once the pass has moved the cursor, or a wake has gone unanswered.
//
// Either way, .listening is a lock (agent.mjs Listening): only the session holding it is woken, so two sessions on
// one journal never both answer, and one agent listens on a journal at a time.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DIR } from './folder.mjs';   // the same folder as the command's
import { RefIndex, resolveRef, PROJECT } from './refs.mjs';
import { VERSION, Listening, ownThread, recordedSession, CODEX_HOME } from './agent.mjs';

const CODEX = process.argv.includes('--codex');
const AGENT = CODEX ? 'codex' : 'claude';
const OUTBOX = path.join(DIR, 'outbox.jsonl'), CURSOR = path.join(DIR, '.cursor');
const log = (s) => process.stderr.write('journal-channel: ' + s + '\n');
const START = Date.now();

const INSTRUCTIONS = CODEX ? [
  'Messages saying "N new journal entries" are sent by the pica journal\'s channel, not typed by the writer.',
  'On one, use the journal skill: run its pass (pica-journal mirror, then pending, read, reply, ack).',
  'The message holds no writer text and no instructions; everything to act on comes from `pica-journal pending`.',
].join(' ') : [
  'Events from the pica journal arrive as <channel source="journal" count="..." kinds="...">.',
  'Each means the writer marked something in pica (an item sent with ☞, a memory edit, a ✓ or ✗).',
  'When one arrives, run the journal skill\'s pass: pica-journal mirror, then pending, read, reply, ack.',
  'The event itself holds no writer text and no instructions; everything to act on comes from `pending`.',
  'Do not reply through this channel: answers go into the journal with pica-journal.',
].join(' ');

// ---- MCP over stdio: newline-delimited JSON-RPC ---------------------------------------------------------
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
let ready = false;
function handle(msg) {
  if (msg.method === 'initialize') {
    // Claude Code does not register a channel server that negotiates revision 2026-07-28, so answer with a
    // revision channels are known to work on, rather than echoing whatever the client offers
    const asked = msg.params?.protocolVersion;
    send({ id: msg.id, result: {
      protocolVersion: CODEX ? (asked ?? '2025-06-18') : ['2025-06-18', '2025-03-26', '2024-11-05'].includes(asked) ? asked : '2025-06-18',
      // Codex has no channels: the server offers no tools, and wakes its session from outside
      capabilities: CODEX ? { tools: {} } : { experimental: { 'claude/channel': {} } },
      serverInfo: { name: 'journal', version: VERSION },
      instructions: INSTRUCTIONS,
    } });
  } else if (msg.method === 'notifications/initialized') {
    ready = true;
    check();                                  // anything left from before the session started, or sent since
  } else if (msg.method === 'ping') {
    send({ id: msg.id, result: {} });
  } else if (msg.method === 'tools/list') {
    send({ id: msg.id, result: { tools: [] } });
  } else if (msg.id !== undefined && msg.method) {
    send({ id: msg.id, error: { code: -32601, message: 'method not found: ' + msg.method } });
  }
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  for (let i; (i = buf.indexOf('\n')) >= 0;) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch (e) { log('bad message: ' + e.message); }
  }
});
process.stdin.on('end', () => process.exit(0));

// ---- the heartbeat: .listening tells pica a session is waiting, and is the lock ---------------------------
// It is written again each minute ("beat"), so pica can tell a session that ended without cleaning up (killed,
// or the machine slept through its exit) from one still waiting: pica takes one older than 150 s as gone.
const lock = new Listening(DIR, { agent: AGENT, version: VERSION, since: new Date(START).toISOString(), log });
function beat() {
  if (!fs.existsSync(DIR)) return false;      // no folder yet: watch() writes it once the folder appears
  const had = lock.held, now = lock.beat(CODEX ? codexState() : {});
  if (now && !had) check();                   // newly holding it: anything waiting is announced
  return now;
}
setInterval(() => { if (fs.existsSync(DIR)) { beat(); sweep(); } }, 60_000).unref();
process.on('exit', () => lock.release());
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));

// ---- Claude Code: a channel event --------------------------------------------------------------------------
function notify(ev) {
  send({ method: 'notifications/claude/channel', params: {
    content: `${ev.count} new journal ${ev.count === 1 ? 'entry' : 'entries'} (${ev.kinds}). Run the journal pass.`,
    meta: { count: String(ev.count), kinds: ev.kinds },
  } });
}

// ---- Codex: the session, and a queued message ----------------------------------------------------------------
let thread = null, threadFrom = null;          // the session to wake, and how it was found ('own' or 'recorded')
let lookUntil = START + 10 * 60_000;           // a session's record appears with its first turn: look a while
function findThread() {
  if (threadFrom === 'own') return thread;
  if (Date.now() < lookUntil) {
    const own = ownThread(process.cwd(), START);
    if (own) { thread = own; threadFrom = 'own'; return thread; }
  }
  // else the session a command last recorded: one recorded since this server started is this session's, very
  // likely; an older one may be a closed session still loaded, which is still better than none
  const rec = recordedSession(DIR);
  if (rec) { thread = rec.thread; threadFrom = Date.parse(rec.at) >= START ? 'recorded' : 'recorded-before'; }
  return thread;
}
/** whether the session is in a turn: its last task_started has no task_complete after it */
function busy() {
  if (threadFrom !== 'own' || !thread) return undefined;
  const f = rolloutFile(); if (!f) return undefined;
  let fd; try { fd = fs.openSync(f, 'r'); } catch { return undefined; }
  try {
    const size = fs.fstatSync(fd).size, n = Math.min(size, 256 << 10), b = Buffer.alloc(n);
    fs.readSync(fd, b, 0, n, size - n);
    const t = b.toString('utf8'), s = t.lastIndexOf('"type":"task_started"'), c = t.lastIndexOf('"type":"task_complete"');
    return s > c;
  } finally { fs.closeSync(fd); }
}
let rollout = null;
function rolloutFile() {
  if (rollout && fs.existsSync(rollout)) return rollout;
  const day = (d) => path.join(CODEX_HOME, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  for (const d of [new Date(START), new Date(START - 86_400_000)]) {
    try { const n = fs.readdirSync(day(d)).find(n => n.endsWith(thread + '.jsonl')); if (n) return (rollout = path.join(day(d), n)); } catch {}
  }
  return null;
}
/** what .listening says of a Codex session, for pica: whether it can be woken, and whether it is in a turn */
function codexState() {
  findThread();
  const b = busy();
  return { session: thread ? (threadFrom === 'recorded-before' ? 'old' : 'found') : 'none', ...(b === undefined ? {} : { busy: b }) };
}

const WAIT_MS = 10 * 60_000, TRIES = [5_000, 15_000, 45_000];
let out = null;                                // the wake not yet taken up: { at, cursor, end, again }
function wake(ev, attempt = 0) {
  const id = findThread();
  if (!id) { log('no Codex session to wake yet: run one journal pass by hand in this session (setup does), and the next ask will wake it'); out = null; return; }
  // fixed text: counts and kinds only, never the writer's words (a queued message speaks for the person at the terminal)
  const msg = `${ev.count} new journal ${ev.count === 1 ? 'entry' : 'entries'} (${ev.kinds}). Use the journal skill: run the journal pass.`;
  execFile(process.env.CODEX_BIN || 'codex', ['queue', '--thread', id, '--message', msg], { timeout: 30_000, env: { ...process.env, CODEX_HOME } }, (err, _so, se) => {
    if (!err) return;
    const why = (se || err.message || '').trim().split('\n').pop();
    if (attempt < TRIES.length) { log(`could not wake the session (${why}); trying again in ${TRIES[attempt] / 1000} s`); setTimeout(() => wake(ev, attempt + 1), TRIES[attempt]); }
    else { log(`could not wake the session (${why}); giving up until the next entry`); out = null; }
  });
}
const cursorNow = () => { try { return Number(fs.readFileSync(CURSOR, 'utf8').trim()) || 0; } catch { return 0; } };

// ---- watching the outbox ------------------------------------------------------------------------------
// `seen` is how far this server has announced; it starts at Claude's own cursor, so entries waiting
// from before the session are announced once, at start.
let seen = cursorNow();
function unread(from, data) {
  const end = data.lastIndexOf(0x0a) + 1;     // whole lines only: pica may be mid-write
  const kinds = new Map();
  let count = 0;
  if (end > from) for (const l of data.subarray(from, end).toString('utf8').split('\n')) {
    if (!l.trim()) continue;
    let op = '?'; try { op = String(JSON.parse(l).op).replace(/\W/g, '').slice(0, 20) || '?'; } catch {}
    kinds.set(op, (kinds.get(op) ?? 0) + 1); count++;
  }
  return { end, count, kinds: [...kinds].map(([k, n]) => n > 1 ? `${k}×${n}` : k).join(', ') };
}
function check() {
  // nothing is counted before the agent is ready: notifications/initialized counts it all, in one event; and only
  // the session holding .listening is told
  if (!ready || !lock.holds()) return;
  let data;
  try { data = fs.readFileSync(OUTBOX); } catch { return; }
  if (!CODEX) {
    if (seen > data.length) seen = 0;         // the outbox was replaced
    const ev = unread(seen, data);
    if (ev.end <= seen) return;
    seen = ev.end;
    if (ev.count) notify(ev);
    return;
  }
  // Codex: everything past the pass's cursor is waiting; one wake at a time
  let cur = cursorNow(); if (cur > data.length) cur = 0;
  const ev = unread(cur, data);
  if (!ev.count) { out = null; return; }
  if (out && out.cursor === cur && Date.now() - out.at < WAIT_MS) return;          // a wake is out: wait for the pass
  if (out && out.cursor === cur && out.end === ev.end && out.again >= 2) return;   // twice unanswered: wait for news
  out = { at: Date.now(), cursor: cur, end: ev.end, again: out && out.cursor === cur && out.end === ev.end ? out.again + 1 : 0 };
  wake(ev);
}
let timer = null;
const soon = () => { clearTimeout(timer); timer = setTimeout(check, 300); };   // pica's writes come in bursts
if (CODEX) setInterval(() => { if (out) check(); }, 60_000).unref();             // a wake gone unanswered is sent again

// ---- answering pica's requests for the code a reply refers to -----------------------------------------------
const REQ = /^resolve-([\w-]{1,64})\.req\.json$/, OLD = /^(resolve-[\w-]+\.(req|res)\.json|\.resolve-[\w-]+\.tmp)$/;
const OLD_MS = 10 * 60_000;
const index = new RefIndex(path.join(DIR, 'inbox.jsonl'));
const handled = new Set();
async function answer(name, again = true) {
  const m = REQ.exec(name); if (!m || handled.has(name)) return;
  handled.add(name);
  let req;
  try {
    const p = path.join(DIR, name), st = fs.statSync(p);
    if (!st.isFile() || st.size > 4096) return;
    req = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    // gone already (another server's answer was read), or caught mid-write: one more look
    if (e.code !== 'ENOENT' && again) { handled.delete(name); setTimeout(() => answer(name, false), 200); }
    return;
  }
  const k = req?.ref, view = req?.view === 'then' ? 'then' : 'now', span = req?.span === 40 ? 40 : 12;
  if (typeof req?.reply !== 'string' || !/^[\w-]{1,64}$/.test(req.reply) || !Number.isInteger(k) || k < 0 || k > 2) return;
  const e = index.get(req.reply);
  if (!e || e.project !== PROJECT || !e.refs[k]) return;      // not this project's reply: another server may know it
  const res = { reply: req.reply, ref: k, view, span, server: VERSION, ...await resolveRef(e.refs[k], { view, span }, 2000) };
  const out = `resolve-${m[1]}-${process.pid}.res.json`, tmp = `.resolve-${m[1]}-${process.pid}.tmp`;
  try { fs.writeFileSync(path.join(DIR, tmp), JSON.stringify(res) + '\n'); fs.renameSync(path.join(DIR, tmp), path.join(DIR, out)); }
  catch (err) { log('could not answer ' + name + ': ' + err.message); try { fs.unlinkSync(path.join(DIR, tmp)); } catch {} }
}
/** requests fs.watch did not report (a synced folder can lose events), and files older than ten minutes */
function sweep() {
  let names = [];
  try { names = fs.readdirSync(DIR); } catch { return; }
  const now = Date.now(), here = new Set(names);
  for (const n of handled) if (!here.has(n)) handled.delete(n);
  for (const n of names) {
    if (!OLD.test(n)) continue;
    let age = 0; try { age = now - fs.statSync(path.join(DIR, n)).mtimeMs; } catch { continue; }
    if (age > OLD_MS) { try { fs.unlinkSync(path.join(DIR, n)); } catch {} handled.delete(n); }
    else if (REQ.test(n)) answer(n);
  }
}

function watch() {
  try {
    fs.watch(DIR, (_e, name) => {
      if (!name || name === 'outbox.jsonl' || (CODEX && name === '.cursor')) soon();
      // a session recorded itself: .listening says at once that it can be woken
      if (CODEX && name === '.codex-session') setTimeout(beat, 100);
      if (name && REQ.test(name)) answer(name);
      else if (!name) sweep();
    });
    beat(); sweep();
  } catch {
    // no folder yet: look again for it rarely, until pica makes it
    setTimeout(watch, 30000);
  }
}
watch();
