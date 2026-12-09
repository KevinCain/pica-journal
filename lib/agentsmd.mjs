// Memory sheets under OpenAI Codex (JOURNAL-PLAN.md §12): Codex has no memory files like Claude Code's, but reads
// AGENTS.md at the start of every session. So the journal's memories under Codex are a section of the project's
// AGENTS.md, between two markers, owned by pica-journal: one `### <name>` heading a memory, sorted by name, so a
// merge across branches conflicts only where the same memory changed. Nothing outside the markers is touched.
//
// The store is used as Claude's memory folder is: list, read, write, remove, by a file name `codex-<name>.md`, so
// the memory's sheet is `mem-codex-<name>` and never meets one of Claude's. What pica-journal last wrote is kept as
// a hash per memory (in the journal's .agents-md.json), so a memory changed by hand, or by a git pull, is told
// apart from one changed through the journal: it is already in force when pica hears of it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const BEGIN = '<!-- pica-journal: memories begin. Kept by pica-journal from the memory sheets in pica; edit them there. -->';
export const END = '<!-- pica-journal: memories end -->';
const BEGIN_RE = /^<!-- pica-journal: memories begin\b.*-->\s*$/m, END_RE = /^<!-- pica-journal: memories end\b.*-->\s*$/m;
/** Codex's default for all instruction files together (project_doc_max_bytes); past it, Codex reads no more */
export const LIMIT = 32 * 1024;
export const NAME = /^[a-z0-9][a-z0-9-]{0,59}$/;
export const fileOf = (name) => `codex-${name}.md`;
export const nameOf = (file) => /^codex-([a-z0-9][a-z0-9-]{0,59})\.md$/.exec(file)?.[1] ?? null;
const hash = (s) => crypto.createHash('sha256').update(s.trim()).digest('hex').slice(0, 16);

/** the memories in an AGENTS.md text: { before, memories: Map(name → body), after, found } */
export function parse(text) {
  const b = BEGIN_RE.exec(text), e = b ? END_RE.exec(text.slice(b.index)) : null;
  if (!b || !e) return { before: text, memories: new Map(), after: '', found: false };
  const inner = text.slice(b.index + b[0].length, b.index + e.index), memories = new Map();
  let name = null, lines = [];
  const flush = () => { if (name) memories.set(name, lines.join('\n').trim()); };
  for (const l of inner.split('\n')) {
    const h = /^### ([a-z0-9][a-z0-9-]{0,59})\s*$/.exec(l);
    if (h) { flush(); name = h[1]; lines = []; } else if (name) lines.push(l);
  }
  flush();
  return { before: text.slice(0, b.index), memories, after: text.slice(b.index + e.index + e[0].length), found: true };
}
/** the text with the section set to `memories` (removed when there are none) */
export function format({ before, memories, after, found }) {
  const names = [...memories.keys()].sort();
  if (!names.length) return found ? (before.replace(/\n+$/, '\n') + after.replace(/^\n+/, '')).replace(/^\n+$/, '') : before;
  const section = [BEGIN, '', '## What the journal remembers', '',
    'Agreed with the writer in the pica journal; each is kept as a memory sheet there.', '',
    ...names.flatMap(n => [`### ${n}`, '', memories.get(n).trim(), '']), END].join('\n');
  if (found) return before + section + after;
  const head = before.trim() ? before.replace(/\n*$/, '\n\n') : '';
  return head + section + '\n';
}

export class AgentsMd {
  constructor(root, journal) {
    this.file = path.join(root, 'AGENTS.md');
    this.record = path.join(journal, '.agents-md.json');
  }
  text() { try { return fs.readFileSync(this.file, 'utf8'); } catch { return ''; } }
  read() { return parse(this.text()); }
  /** the memories as files, as mirror reads Claude's: name → text with a frontmatter naming it */
  files() {
    const out = new Map();
    for (const [n, body] of this.read().memories) out.set(fileOf(n), `---\nname: ${n}\n---\n\n${body}\n`);
    return out;
  }
  written() { try { return JSON.parse(fs.readFileSync(this.record, 'utf8')); } catch { return {}; } }
  /** whether a memory's text is what pica-journal last wrote (false: changed by hand, or by git) */
  ours(name, body) { const w = this.written()[name]; return w === undefined ? null : w === hash(body); }
  set(name, body) {
    if (!NAME.test(name)) throw new Error(`not a memory name: ${name}`);
    const p = this.read(); p.memories.set(name, body.trim()); this.save(p);
    const w = this.written(); w[name] = hash(body); this.keep(w);
  }
  remove(name) {
    const p = this.read(); const was = p.memories.get(name); p.memories.delete(name); this.save(p);
    const w = this.written(); delete w[name]; this.keep(w);
    return was;
  }
  /** mark every memory as seen as it is now (after pica has been told of a change made outside the journal) */
  accept() { const w = {}; for (const [n, b] of this.read().memories) w[n] = hash(b); this.keep(w); }
  save(p) { const t = format(p); fs.writeFileSync(this.file, t); }
  keep(w) { fs.writeFileSync(this.record, JSON.stringify(w) + '\n'); }
  /** the size, in bytes, the project's AGENTS.md would have with `body` set for `name` */
  sizeWith(name, body) { const p = this.read(); p.memories.set(name, body.trim()); return Buffer.byteLength(format(p)); }
}
