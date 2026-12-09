#!/usr/bin/env node
// OpenAI Codex as the other side (JOURNAL-PLAN.md §12): the session each command records, the sandbox pending
// requires, .listening as a lock (one session, of one agent, at a time), how a channel server finds its own session
// from Codex's session files, the AGENTS.md memory section, the project's .codex/config.toml entry, and the
// channel's Codex mode against a stand-in for `codex queue`: one wake per batch, none while one is out, another once
// the pass has moved the cursor, none at all for a session that does not hold .listening.
//   node test/codex.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib');
const CLI = path.join(LIB, 'journal.mjs');
const { Listening, ownThread, sandboxRefusal, STALE_MS } = await import(path.join(LIB, 'agent.mjs'));
const { parse, format, AgentsMd, BEGIN, END } = await import(path.join(LIB, 'agentsmd.mjs'));
const { mergeTable, configTable } = await import(path.join(LIB, 'install.mjs'));

let fails = 0, passes = 0;
const ok = (c, what) => { if (c) passes++; else { fails++; console.log('FAIL', what); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pica-journal-codex-')));
const T1 = '01a25c39-e96e-7100-b89a-24dc573acdeb', T2 = '01a25c44-898c-7e22-9e0e-8a9e64bce3b9';

// ---- the sandbox -----------------------------------------------------------------------------------------
ok(sandboxRefusal({}) === null, 'not under Codex: nothing to refuse');
ok(sandboxRefusal({ CODEX_THREAD_ID: T1, CODEX_PERMISSION_PROFILE: ':workspace' }) === null, 'the workspace sandbox is handed items');
ok(/no workspace sandbox/.test(sandboxRefusal({ CODEX_THREAD_ID: T1 }) ?? ''), 'no profile (read-only, or the sandbox off) is refused');
ok(/permission profile/.test(sandboxRefusal({ CODEX_THREAD_ID: T1, CODEX_PERMISSION_PROFILE: ':danger' }) ?? ''), 'another profile is refused');
ok(sandboxRefusal({ CODEX_THREAD_ID: T1, PICA_JOURNAL_ANY_SANDBOX: '1' }) === null, 'unless the writer says so');

// ---- the lock ---------------------------------------------------------------------------------------------
{
  const dir = path.join(top, 'lock'); fs.mkdirSync(dir);
  const t0 = Date.now();
  const older = new Listening(dir, { agent: 'codex', version: 't', since: new Date(t0 - 60_000).toISOString(), pid: 1 });
  const newer = new Listening(dir, { agent: 'codex', version: 't', since: new Date(t0).toISOString(), pid: 2 });
  const claude = new Listening(dir, { agent: 'claude', version: 't', since: new Date(t0 + 1000).toISOString(), pid: 3 });
  ok(older.beat() && older.held, 'the first session takes .listening');
  ok(newer.beat() && newer.held, 'a newer session of the same agent takes it');
  ok(!older.beat() && !older.held, 'and the older one gives it up on its next beat');
  ok(!claude.beat(), 'a session of the other agent does not take a fresh .listening');
  const l = JSON.parse(fs.readFileSync(path.join(dir, '.listening'), 'utf8'));
  ok(l.pid === 2 && l.agent === 'codex', '.listening names the holder and its agent');
  fs.writeFileSync(path.join(dir, '.listening'), JSON.stringify({ ...l, beat: new Date(Date.now() - STALE_MS - 1000).toISOString() }));
  ok(claude.beat(), 'but takes a stale one');
  newer.release(); ok(fs.existsSync(path.join(dir, '.listening')), 'a server releases only its own .listening');
  claude.release(); ok(!fs.existsSync(path.join(dir, '.listening')), 'and the holder removes it');
}

// ---- a channel server's own session ------------------------------------------------------------------------
const codexHome = path.join(top, 'codex-home');
function rollout(id, cwd, at) {
  const d = new Date(at), day = path.join(codexHome, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(day, { recursive: true });
  const f = path.join(day, `rollout-${d.toISOString().slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`);
  fs.writeFileSync(f, JSON.stringify({ timestamp: d.toISOString(), type: 'session_meta', payload: { id, timestamp: d.toISOString(), cwd, originator: 'codex-tui' } }) + '\n');
  return f;
}
{
  const proj = path.join(top, 'own'); fs.mkdirSync(proj);
  const t = Date.parse('2026-12-09T19:25:25.269Z');
  rollout(T1, proj, t); rollout(T2, path.join(top, 'elsewhere'), t);
  ok(ownThread(proj, t + 87, codexHome) === T1, 'a server finds the session started in its folder as it started');
  ok(ownThread(proj, t + 60_000, codexHome) === null, 'not one started a minute earlier');
  ok(ownThread(path.join(top, 'nowhere'), t, codexHome) === null, 'nor one in another folder');
  rollout('01a25c44-0000-7000-8000-000000000000', proj, t + 300);
  ok(ownThread(proj, t + 150, codexHome) === null, 'two started together in one folder cannot be told apart');
}

// ---- AGENTS.md -------------------------------------------------------------------------------------------
{
  const text = '# Project\n\nBuild with npm.\n';
  const p = parse(text); ok(!p.found && p.memories.size === 0, 'a file without the section has no memories');
  p.memories.set('zeta', 'Last.'); p.memories.set('alpha', 'First, with\n\ntwo paragraphs.');
  const t2 = format(p);
  ok(t2.startsWith(text.trim()) && t2.includes(BEGIN) && t2.includes(END), 'the section is added after what was there');
  ok(t2.indexOf('### alpha') < t2.indexOf('### zeta'), 'memories sorted by name');
  const back = parse(t2);
  ok(back.memories.get('alpha') === 'First, with\n\ntwo paragraphs.' && back.memories.get('zeta') === 'Last.', 'a round trip keeps each memory');
  const edited = t2 + '\n## Testing\n\nRun the tests.\n';
  const p3 = parse(edited); p3.memories.delete('zeta');
  const t3 = format(p3);
  ok(t3.includes('## Testing\n\nRun the tests.') && t3.startsWith('# Project') && !t3.includes('zeta'), 'text outside the markers is kept as it is');
  p3.memories.clear(); const t4 = format(p3);
  ok(!t4.includes(BEGIN) && t4.includes('Build with npm.') && t4.includes('Run the tests.'), 'with no memories the section goes, and nothing else');

  const root = path.join(top, 'agents'), j = path.join(root, 'journal'); fs.mkdirSync(j, { recursive: true });
  fs.writeFileSync(path.join(root, 'AGENTS.md'), text);
  const a = new AgentsMd(root, j);
  a.set('style', 'Plain words.');
  ok(a.ours('style', 'Plain words.') === true, 'a memory written through the journal is ours');
  fs.writeFileSync(a.file, a.text().replace('Plain words.', 'Plain words, always.'));
  ok(a.ours('style', a.read().memories.get('style')) === false, 'one changed by hand is not');
  a.accept(); ok(a.ours('style', 'Plain words, always.') === true, 'until accepted');
}

// ---- .codex/config.toml ---------------------------------------------------------------------------------------
{
  const table = configTable(path.join(os.homedir(), '.codex'));
  ok(table.includes('[mcp_servers.journal]') && table.includes('"channel", "--codex"') && !table.includes('CODEX_HOME'), 'the entry starts the channel in Codex mode; the default home needs no env');
  ok(configTable('/somewhere/else').includes('env = { CODEX_HOME = "/somewhere/else" }'), 'another home is passed on');
  const was = 'model = "x"\n\n[mcp_servers.other]\ncommand = "a"\n';
  const once = mergeTable(was, table), twice = mergeTable(once, table);
  ok(once.includes('[mcp_servers.other]') && once.includes('[mcp_servers.journal]') && once === twice, 'merged once, and again changes nothing');
  const moved = mergeTable(once.replace('"--codex"]', '"--codex", "x"]') + '\n[other]\nk = 1\n', table);
  ok(moved.split('[mcp_servers.journal]').length === 2 && !moved.includes('"--codex", "x"') && moved.includes('[other]\nk = 1'), 'an old entry is replaced, what follows it kept');
}

// ---- the command under Codex ----------------------------------------------------------------------------------
const proj = path.join(top, 'proj'), journal = path.join(proj, 'journal');
fs.mkdirSync(path.join(journal, 'sheets'), { recursive: true });
execFileSync('git', ['init', '-q'], { cwd: proj });
fs.writeFileSync(path.join(journal, 'sheets', 's1.pica'), JSON.stringify({ doc: { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'i1', item: 'sent' }, content: [{ type: 'text', text: 'Why?' }] }] } }));
const codexEnv = { ...process.env, CODEX_THREAD_ID: T1, CODEX_PERMISSION_PROFILE: ':workspace', CODEX_HOME: codexHome, PICA_JOURNAL: '', CLAUDE_PROJECT_DIR: '' };
delete codexEnv.PICA_JOURNAL; delete codexEnv.CLAUDE_PROJECT_DIR;
const run = (args, env = codexEnv, cwd = proj) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr }; };
const inbox = () => { try { return fs.readFileSync(path.join(journal, 'inbox.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
{
  let r = run(['where']);
  ok(/agent codex/.test(r.out), 'where names the agent');
  ok(JSON.parse(fs.readFileSync(path.join(journal, '.codex-session'), 'utf8')).thread === T1, 'a command records its Codex session');
  r = run(['where'], codexEnv, path.join(proj, 'journal'));
  ok(!/warning/.test(r.out), 'no warning in the journal folder itself');
  fs.mkdirSync(path.join(proj, 'src'));
  r = run(['where'], codexEnv, path.join(proj, 'src'));
  ok(/warning this Codex session started in .*src, below the journal/.test(r.out), 'a session started below the journal\'s folder is warned');
  r = run(['pending'], { ...codexEnv, CODEX_PERMISSION_PROFILE: '' });
  ok(r.code !== 0 && /no workspace sandbox/.test(r.err) && !r.out.includes('cursor'), 'pending refuses a session without the workspace sandbox, and reads nothing');
  r = run(['pending']);
  ok(r.code === 0 && /^version /.test(r.out), 'and runs in the workspace sandbox');
  run(['reply', 's1', 'i1', 'Because.']);
  ok(inbox().at(-1)?.agent === 'codex', 'a reply names the agent that wrote it');
  const claudeEnv = { ...process.env, PICA_JOURNAL: journal }; delete claudeEnv.CODEX_THREAD_ID;
  run(['reply', 's1', 'i1', 'Also.'], claudeEnv);
  ok(inbox().at(-1)?.agent === 'claude', 'and under Claude Code, Claude');

  // memory in AGENTS.md: off until setup asks; on, remember and adopt write the section, forget takes it out
  r = run(['memory']);
  ok(/^memory off/.test(r.out), 'memory sheets are off under Codex until setup turns them on');
  fs.writeFileSync(path.join(journal, 'outbox.jsonl'), JSON.stringify({ op: 'agree', id: 'a1', sheet: 's1', item: 'i1' }) + '\n');
  const sheet = JSON.parse(fs.readFileSync(path.join(journal, 'sheets', 's1.pica'), 'utf8')); sheet.doc.content[0].attrs.item = 'done';
  fs.writeFileSync(path.join(journal, 'sheets', 's1.pica'), JSON.stringify(sheet));
  r = run(['remember', 's1', 'i1', 'why']);
  ok(r.code !== 0 && /off for this project/.test(r.err), 'remember refuses while they are off');
  run(['memory', '--agents-md', 'on']);
  r = run(['remember', 's1', 'i1', 'why']);
  const agents = fs.readFileSync(path.join(proj, 'AGENTS.md'), 'utf8');
  ok(r.code === 0 && agents.includes('### why') && agents.includes('Why?'), 'remember writes the memory into AGENTS.md: ' + (r.err || r.out).trim());
  ok(inbox().some(o => o.op === 'memory' && o.sheet === 'mem-codex-why' && o.agent === 'codex'), 'and pica hears of it as a Codex memory sheet');
  fs.writeFileSync(path.join(proj, 'AGENTS.md'), agents.replace('Why?', 'Why, by hand?'));
  run(['mirror']);
  ok(inbox().some(o => o.op === 'memory' && o.sheet === 'mem-codex-why' && o.outside && /by hand/.test(o.md)), 'a hand edit comes to pica as in force already');
  fs.appendFileSync(path.join(journal, 'outbox.jsonl'), JSON.stringify({ op: 'amend', id: 'm1', sheet: 'mem-codex-why', item: 'j-1', md: 'Why, agreed.' }) + '\n' + JSON.stringify({ op: 'agree', id: 'a2', sheet: 'mem-codex-why', item: 'j-1' }) + '\n');
  r = run(['adopt', 'm1']);
  ok(r.code === 0 && fs.readFileSync(path.join(proj, 'AGENTS.md'), 'utf8').includes('Why, agreed.'), 'adopt rewrites the memory in AGENTS.md: ' + (r.err || r.out).trim());
  r = run(['forget', 'mem-codex-why']);
  ok(r.code === 0 && !fs.readFileSync(path.join(proj, 'AGENTS.md'), 'utf8').includes('### why') && fs.existsSync(path.join(journal, '.forgotten', 'codex-why.md')), 'forget takes it out, and keeps it in the journal');
  ok(!fs.existsSync(path.join(journal, 'memory')), 'Codex\'s mirror never touches Claude\'s');
}

// ---- the channel, in Codex mode ----------------------------------------------------------------------------
{
  const calls = path.join(top, 'queue.log'), fake = path.join(top, 'codex');
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${calls}\necho Queued\n`, { mode: 0o755 });
  const cj = path.join(top, 'cj'); fs.mkdirSync(path.join(cj, 'sheets'), { recursive: true });
  const start = Date.now();
  rollout(T2, cj, start);
  const env = { ...process.env, PICA_JOURNAL: cj, CODEX_HOME: codexHome, CODEX_BIN: fake }; delete env.CODEX_THREAD_ID;
  const server = (e = env) => {
    const p = spawn(process.execPath, [path.join(LIB, 'channel.mjs'), '--codex'], { cwd: cj, env: e, stdio: ['pipe', 'pipe', 'pipe'] });
    p.out = ''; p.stdout.on('data', d => p.out += d);
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return p;
  };
  const wakes = () => { try { return fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  const ask = (n) => fs.appendFileSync(path.join(cj, 'outbox.jsonl'), Array.from({ length: n }, (_, i) => JSON.stringify({ op: 'ask', sheet: 's', item: 'i' + i, text: 'secret words' })).join('\n') + '\n');
  const s1 = server();
  await sleep(600);
  ok(/"capabilities":\{"tools":\{\}\}/.test(s1.out) && !s1.out.includes('claude/channel'), 'in Codex mode the server offers no channel');
  const l = JSON.parse(fs.readFileSync(path.join(cj, '.listening'), 'utf8'));
  ok(l.agent === 'codex' && l.session === 'found', '.listening names Codex and a session found: ' + JSON.stringify(l));
  ask(2); await sleep(1500);
  let w = wakes();
  ok(w.length === 1 && w[0].includes(`--thread ${T2}`) && w[0].includes('2 new journal entries (ask×2). Use the journal skill: run the journal pass.'), 'two asks, one wake, to its own session: ' + w.join(' | '));
  ok(!w.join('').includes('secret'), 'the wake carries none of the writer\'s words');
  ask(1); await sleep(1000);
  ok(wakes().length === 1, 'no second wake while one is out');
  const end = fs.statSync(path.join(cj, 'outbox.jsonl')).size;
  const lastLine = fs.readFileSync(path.join(cj, 'outbox.jsonl'), 'utf8').trimEnd().lastIndexOf('\n') + 1;
  fs.writeFileSync(path.join(cj, '.cursor'), String(Buffer.byteLength(fs.readFileSync(path.join(cj, 'outbox.jsonl'), 'utf8').slice(0, lastLine))) + '\n'); await sleep(1000);
  w = wakes();
  ok(w.length === 2 && w[1].includes('1 new journal entry (ask)'), 'once the pass moves the cursor, what is left wakes it again: ' + w.at(-1));
  fs.writeFileSync(path.join(cj, '.cursor'), String(end) + '\n'); await sleep(800);
  ok(wakes().length === 2, 'nothing left: no wake');
  // a second session on the same journal: it takes .listening, and only it is woken
  await sleep(1100);
  const T3 = '01a25c55-1111-7222-8333-444455556666';
  rollout(T3, cj, Date.now());
  const s2 = server();
  await sleep(800);
  ok(JSON.parse(fs.readFileSync(path.join(cj, '.listening'), 'utf8')).pid === s2.pid, 'the newer session takes .listening');
  s1.stdin.end(); await sleep(300);           // the older server goes; it must not take the lock back on exit
  ask(1); await sleep(1200);
  w = wakes();
  ok(w.length === 3 && w[2].includes(`--thread ${T3}`), 'and only the newer session is woken: ' + w.at(-1));
  s2.stdin.end(); await sleep(300);
  ok(!fs.existsSync(path.join(cj, '.listening')), 'the last server removes .listening as it ends');
  // Claude listening: a Codex server does not listen
  fs.writeFileSync(path.join(cj, '.listening'), JSON.stringify({ since: new Date().toISOString(), beat: new Date().toISOString(), pid: 999999, agent: 'claude' }));
  const s3 = server(); let err = ''; s3.stderr.on('data', d => err += d);
  ask(1); await sleep(1200);
  ok(wakes().length === 3 && /Claude is listening on this journal/.test(err), 'with Claude listening, a Codex session is not woken, and says why');
  s3.stdin.end(); await sleep(200);
  ok(JSON.parse(fs.readFileSync(path.join(cj, '.listening'), 'utf8')).pid === 999999, 'and leaves Claude\'s .listening alone');
}

// ---- the channel, for Claude Code: two sessions on one journal, only the holder is told ------------------------
{
  const cj = path.join(top, 'cl'); fs.mkdirSync(path.join(cj, 'sheets'), { recursive: true });
  const env = { ...process.env, PICA_JOURNAL: cj }; delete env.CODEX_THREAD_ID;
  const server = () => {
    const p = spawn(process.execPath, [path.join(LIB, 'channel.mjs')], { cwd: cj, env, stdio: ['pipe', 'pipe', 'pipe'] });
    p.out = ''; p.stdout.on('data', d => p.out += d);
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return p;
  };
  const a = server(); await sleep(1100); const b = server(); await sleep(800);
  fs.appendFileSync(path.join(cj, 'outbox.jsonl'), JSON.stringify({ op: 'ask', sheet: 's', item: 'i' }) + '\n');
  await sleep(1000);
  const told = (p) => p.out.includes('notifications/claude/channel');
  ok(told(b) && !told(a), 'under Claude Code too, only the newer session is told of an ask');
  ok(JSON.parse(fs.readFileSync(path.join(cj, '.listening'), 'utf8')).agent === 'claude', '.listening names Claude');
  a.stdin.end(); b.stdin.end(); await sleep(300);
}

fs.rmSync(top, { recursive: true, force: true });
console.log(`${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
