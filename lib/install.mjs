// Installing pica-journal for OpenAI Codex (JOURNAL-PLAN.md §12).
//
// Codex does not put a plugin's bin/ on PATH, and a plugin's own MCP server did not start in a spike, so:
//   install        writes a small launcher at a fixed path, ~/.pica-journal/bin/pica-journal, that runs the newest
//                  pica-journal installed for either agent (Codex's plugin cache, Claude Code's, or the copy that
//                  installed it). An update of the plugin needs no new install: the cache's folder changes with
//                  each version, the launcher's path does not. Where ~/.local/bin is on PATH, it is linked there too.
//   codex-config   the project's .codex/config.toml entry starting the journal's channel for Codex sessions started
//                  in the project (Codex reads a trusted project's .codex/config.toml; verified on 0.171.0), so the
//                  channel never runs in unrelated folders, as one added with `codex mcp add` would.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOME_DIR = path.join(os.homedir(), '.pica-journal');
export const LAUNCHER = path.join(HOME_DIR, 'bin', 'pica-journal');

/** the launcher's text: plain Node, no dependencies */
export function launcherText(fallback = HERE) {
  return `#!/usr/bin/env node
// pica-journal's launcher, written by \`pica-journal install\`. It runs the newest pica-journal installed for OpenAI
// Codex or Claude Code, so a plugin update needs no new install.  pica-journal channel --codex  starts the channel.
// CommonJS, so it runs as a file without an extension on every Node from 18; the plugin itself is loaded with import()
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), { pathToFileURL } = require('node:url');
const home = os.homedir(), fallback = ${JSON.stringify(fallback)};
const caches = [path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'plugins', 'cache'),
  path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'plugins', 'cache')];
const version = (d) => { for (const m of ['.codex-plugin', '.claude-plugin']) { try { return JSON.parse(fs.readFileSync(path.join(d, m, 'plugin.json'), 'utf8')).version; } catch {} } return null; };
const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
const found = [];
for (const c of caches) for (const market of ls(c)) for (const v of ls(path.join(c, market, 'pica-journal'))) found.push(path.join(c, market, 'pica-journal', v));
found.push(fallback);
const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
const mtime = (d) => { try { return fs.statSync(d).mtimeMs; } catch { return 0; } };
const best = found.filter(d => fs.existsSync(path.join(d, 'lib', 'journal.mjs')) && version(d))
  .sort((a, b) => cmp(version(b), version(a)) || mtime(b) - mtime(a))[0];
if (!best) { process.stderr.write('pica-journal: no installed copy found (install the plugin, then run pica-journal install)\\n'); process.exit(1); }
const [cmd, ...rest] = process.argv.slice(2);
const target = path.join(best, 'lib', cmd === 'channel' ? 'channel.mjs' : 'journal.mjs');
if (cmd === 'channel') process.argv = [process.argv[0], target, ...rest];
import(pathToFileURL(target).href).catch((e) => { process.stderr.write('pica-journal: ' + (e && e.stack || e) + '\\n'); process.exit(1); });
`;
}

const onPath = (d) => (process.env.PATH ?? '').split(path.delimiter).some(p => path.resolve(p) === path.resolve(d));

export async function install(args) {
  const text = launcherText();
  try {
    fs.mkdirSync(path.dirname(LAUNCHER), { recursive: true });
    fs.writeFileSync(LAUNCHER, text, { mode: 0o755 });
    fs.chmodSync(LAUNCHER, 0o755);
  } catch (e) {
    process.stderr.write(`journal: cannot write ${LAUNCHER} (${e.code ?? e.message}). It is outside the project, so Codex's sandbox asks first: approve the step, or run \`node ${path.join(HERE, 'lib', 'journal.mjs')} install\` in a terminal\n`);
    process.exit(1);
  }
  process.stdout.write(`launcher ${LAUNCHER}\n`);
  const local = path.join(os.homedir(), '.local', 'bin'), link = path.join(local, 'pica-journal');
  if (args.includes('--no-link')) return;
  if (onPath(local)) {
    let mine = false; try { mine = fs.realpathSync(link) === fs.realpathSync(LAUNCHER); } catch {}
    if (!mine && fs.existsSync(link)) process.stdout.write(`not linked: ${link} exists and is not this launcher\n`);
    else if (!mine) { try { fs.mkdirSync(local, { recursive: true }); fs.symlinkSync(LAUNCHER, link); process.stdout.write(`linked ${link}: \`pica-journal\` runs it from any shell\n`); } catch (e) { process.stdout.write(`not linked (${e.code}): call ${LAUNCHER} by its path\n`); } }
    else process.stdout.write(`linked ${link}\n`);
  } else process.stdout.write(`~/.local/bin is not on PATH: Codex calls ${LAUNCHER} by its path\n`);
}

/** the TOML table that starts the channel for this project's Codex sessions */
export function configTable(codexHome) {
  const lines = ['# pica-journal: the journal\'s channel for Codex sessions started here (pica-journal codex-config)',
    '[mcp_servers.journal]', 'command = "node"', `args = [${JSON.stringify(LAUNCHER)}, "channel", "--codex"]`];
  // under Codex's background server the channel is not told $CODEX_HOME; it needs it to find its session
  if (codexHome && path.resolve(codexHome) !== path.join(os.homedir(), '.codex')) lines.push(`env = { CODEX_HOME = ${JSON.stringify(codexHome)} }`);
  return lines.join('\n') + '\n';
}
/** `text` with the [mcp_servers.journal] table (and the comment line above it) replaced by `table`, or added */
export function mergeTable(text, table) {
  const lines = text.split('\n'), out = [];
  let skip = false, done = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*#\s*pica-journal: the journal's channel/.test(l) && /^\s*\[mcp_servers\.journal\]\s*$/.test(lines[i + 1] ?? '')) continue;
    if (/^\s*\[mcp_servers\.journal\]\s*$/.test(l)) { skip = true; if (!done) { out.push(...table.trimEnd().split('\n')); done = true; } continue; }
    if (skip && /^\s*\[/.test(l)) { skip = false; if (out.at(-1)?.trim()) out.push(''); }
    if (!skip) out.push(l);
  }
  let t = out.join('\n');
  if (!done) t = (t.trim() ? t.replace(/\n*$/, '\n\n') : '') + table;
  return t.endsWith('\n') ? t : t + '\n';
}

export async function codexConfig(args, { ROOT, CODEX_HOME }) {
  const p = path.join(ROOT, '.codex', 'config.toml'), table = configTable(CODEX_HOME);
  if (!fs.existsSync(LAUNCHER)) process.stdout.write(`note: ${LAUNCHER} is not there yet: run pica-journal install first\n`);
  if (!args.includes('--write')) { process.stdout.write(`${p}:\n\n${table}`); return; }
  let was = ''; try { was = fs.readFileSync(p, 'utf8'); } catch {}
  const now = mergeTable(was, table);
  if (now === was) { process.stdout.write(`${p}: already set\n`); return; }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, now);
  process.stdout.write(`${p}: ${was ? 'updated' : 'written'}. Codex reads it in a trusted project, from the next session started here\n`);
}
