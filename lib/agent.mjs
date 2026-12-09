// Which agent is on the other side of the journal, and what each needs (JOURNAL-PLAN.md §12).
//
// Claude Code and OpenAI Codex share the journal's files and this command; they differ in how a session is woken,
// how it is found, what its sandbox allows, and where its memory lives. What is the same for both stays in
// journal.mjs and channel.mjs.
//
//   AGENT         'codex' inside a Codex session (its shell commands see $CODEX_THREAD_ID), else 'claude'
//   VERSION       the plugin's release, read from its manifest, so every file agrees
//   recordSession the Codex session this command runs in, kept in the journal's .codex-session
//   sandboxRefusal  why a Codex session's sandbox is not one the journal hands items to, or null
//   Listening     .listening as a lock: one session, of one agent, listens on a journal at a time
//   ownThread     the Codex session a channel server was started for, found from Codex's session files
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** the plugin's release: one source, the Claude manifest (test/release.mjs checks the Codex one agrees) */
export const VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(HERE, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version; } catch { return '0.0.0'; }
})();

export const AGENT = process.env.CODEX_THREAD_ID ? 'codex' : 'claude';
/** how the agent is named to the writer: "OpenAI Codex" at first mention, "Codex" after (JOURNAL-PLAN §12, Decided) */
export const AGENT_NAME = { claude: 'Claude', codex: 'Codex' };

// ---- the Codex session --------------------------------------------------------------------------------------
// Codex gives a channel server no session id, but every shell command in a session sees $CODEX_THREAD_ID. So each
// command records its session, and the channel wakes the one last recorded unless it has found its own.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SESSION_FILE = '.codex-session';

/** record the Codex session this command runs in (once a minute at most: a pass runs several commands) */
export function recordSession(dir) {
  const thread = process.env.CODEX_THREAD_ID;
  if (!thread || !UUID.test(thread) || !fs.existsSync(dir)) return;
  const p = path.join(dir, SESSION_FILE);
  try {
    const was = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (was.thread === thread && Date.now() - Date.parse(was.at) < 60_000) return;
  } catch {}
  try { writeAtomic(p, JSON.stringify({ thread, at: new Date().toISOString(), cwd: process.cwd() }) + '\n'); } catch {}
}
/** the session last recorded, or null */
export function recordedSession(dir) {
  try { const o = JSON.parse(fs.readFileSync(path.join(dir, SESSION_FILE), 'utf8')); return UUID.test(o.thread) ? o : null; } catch { return null; }
}

/** written to a temporary name and renamed, so a reader never sees half a file */
export function writeAtomic(p, text) {
  const tmp = path.join(path.dirname(p), `.${path.basename(p)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text); fs.renameSync(tmp, p);
}

// ---- the sandbox ------------------------------------------------------------------------------------------
// A pass runs with whatever the writer chose for the session, and an item's words can steer it. The journal hands
// items only to a session in Codex's workspace sandbox (seen as CODEX_PERMISSION_PROFILE=:workspace in 0.171.0):
// a read-only session cannot answer, and one with the sandbox off would let an item run anything unattended. A
// writer who has chosen otherwise, knowing this, sets PICA_JOURNAL_ANY_SANDBOX=1 in the shell Codex starts from.
export function sandboxRefusal(env = process.env) {
  if (!env.CODEX_THREAD_ID || env.PICA_JOURNAL_ANY_SANDBOX === '1') return null;
  const p = env.CODEX_PERMISSION_PROFILE;
  if (p === ':workspace') return null;
  if (!p) return 'this Codex session has no workspace sandbox (it is read-only, or the sandbox is off), so it cannot answer the journal safely: start Codex with its default sandbox (`codex`, or `--sandbox workspace-write`)';
  return `this Codex session runs with the permission profile ${JSON.stringify(p)}, not the workspace sandbox: start Codex with its default sandbox, or set PICA_JOURNAL_ANY_SANDBOX=1 if you mean items to run under this profile`;
}

/** a write the sandbox refused, said plainly (a Codex session started below the project cannot write its journal) */
export function explainWriteError(e, dir) {
  if (e?.code !== 'EROFS' && e?.code !== 'EACCES' && e?.code !== 'EPERM') return null;
  return `cannot write ${dir} (${e.code}): ` + (AGENT === 'codex'
    ? 'Codex\'s sandbox lets a session write only inside the folder it started in. Start Codex in the project\'s top folder (where journal/ is), or in the journal folder itself'
    : 'check the folder\'s permissions');
}

// ---- .listening, the lock ---------------------------------------------------------------------------------
// Each channel server writes .listening while it listens, once a minute; pica takes one older than 150 s as gone.
// Only the server holding it wakes its session, so two sessions on one journal never both answer an ask:
//   - a fresh .listening of the other agent is never taken (one agent listens on a journal at a time);
//   - of the same agent, the newer session takes it, since the writer is most likely working in the newest; the
//     older server sees it lost on its next beat and stops waking its session.
export const STALE_MS = 150_000;
export class Listening {
  constructor(dir, { agent, version, since = new Date().toISOString(), pid = process.pid, log = () => {} }) {
    Object.assign(this, { file: path.join(dir, '.listening'), agent, version, since, pid, log, held: false, said: null });
  }
  read() { try { return JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return null; } }
  static fresh(o, now = Date.now()) { return !!o && now - Date.parse(o.beat ?? o.since ?? 0) < STALE_MS; }
  /** whether this server may hold the lock, given what is there now */
  may(o, now = Date.now()) {
    if (!o || o.pid === this.pid || !Listening.fresh(o, now)) return true;
    if ((o.agent ?? 'claude') !== this.agent) return false;
    return Date.parse(o.since ?? 0) < Date.parse(this.since);
  }
  /** take or keep the lock, or give it up: returns whether this server holds it */
  beat(extra = {}) {
    const o = this.read();
    if (!this.may(o)) {
      if (this.held) this.log('another session now listens on this journal; this one stops waking');
      const why = (o.agent ?? 'claude') !== this.agent ? `${AGENT_NAME[o.agent ?? 'claude']} is listening on this journal (one agent at a time): this session will not be woken` : null;
      if (why && this.said !== why) { this.log(why); this.said = why; }
      this.held = false; return false;
    }
    try {
      writeAtomic(this.file, JSON.stringify({ since: this.since, beat: new Date().toISOString(), pid: this.pid, version: this.version, agent: this.agent, ...extra }) + '\n');
    } catch { this.held = false; return false; }
    // two servers may write in the same instant: the one whose write is there afterwards holds it
    this.held = this.read()?.pid === this.pid;
    this.said = null;
    return this.held;
  }
  /** whether this server holds the lock now, read afresh (another may have taken it since the last beat) */
  holds() {
    const o = this.read();
    if (!o) return this.beat();               // gone (pica or a person removed it): take it again if we may
    this.held = o.pid === this.pid;
    return this.held;
  }
  release() { try { if (this.read()?.pid === this.pid) fs.unlinkSync(this.file); } catch {} this.held = false; }
}

// ---- the Codex session a channel server belongs to ------------------------------------------------------------
// Codex starts one MCP server per session, in the session's folder, as the session starts, and writes the session's
// record to $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl, whose first line (session_meta) names its id,
// folder and start. A server can so find its own session: the one started in its folder within a few seconds of it.
// Files only, so it works where /proc does not. Under Codex's background server the MCP server is not given
// $CODEX_HOME; setup passes it in the server's env when it is not ~/.codex.
export const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const NEAR_MS = 15_000;

/** the first line of a rollout file, parsed, or null */
export function sessionMeta(file) {
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const buf = Buffer.alloc(64 << 10), n = fs.readSync(fd, buf, 0, buf.length, 0);
    const line = buf.subarray(0, n).toString('utf8').split('\n')[0];
    const o = JSON.parse(line);
    return o?.type === 'session_meta' ? o.payload ?? null : null;
  } catch { return null; } finally { fs.closeSync(fd); }
}
/** rollout files of the days around `at` (a session started just before midnight is filed under that day) */
export function rolloutsNear(at, home = CODEX_HOME) {
  const out = [];
  for (const d of [new Date(at - 86_400_000), new Date(at), new Date(at + 86_400_000)]) {
    for (const day of [d.toISOString().slice(0, 10), localDay(d)]) {
      const dir = path.join(home, 'sessions', ...day.split('-'));
      let names = []; try { names = fs.readdirSync(dir); } catch { continue; }
      for (const n of names) if (/^rollout-.*\.jsonl$/.test(n)) out.push(path.join(dir, n));
    }
  }
  return [...new Set(out)];
}
const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** the session started in `cwd` nearest to `startedAt` (ms), within NEAR_MS; null when none or two are as near */
export function ownThread(cwd, startedAt, home = CODEX_HOME) {
  const want = path.resolve(cwd);
  const hits = [];
  for (const f of rolloutsNear(startedAt, home)) {
    const m = sessionMeta(f); if (!m?.id || !UUID.test(m.id)) continue;
    let mc = m.cwd; try { mc = fs.realpathSync(mc); } catch {}
    let wc = want; try { wc = fs.realpathSync(want); } catch {}
    if (mc !== wc) continue;
    const t = Date.parse(m.timestamp ?? ''); if (!Number.isFinite(t)) continue;
    const gap = Math.abs(t - startedAt); if (gap <= NEAR_MS) hits.push({ id: m.id, gap });
  }
  hits.sort((a, b) => a.gap - b.gap);
  if (!hits.length) return null;
  // two sessions started in one folder within a second of each other cannot be told apart
  if (hits.length > 1 && hits[1].gap - hits[0].gap < 1000) return null;
  return hits[0].id;
}
