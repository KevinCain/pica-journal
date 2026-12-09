#!/usr/bin/env node
// One release number: the Claude manifest is the source (agent.mjs reads it for the command and the channel), and
// the Codex manifest must say the same, or a release ships two numbers.
//   node test/release.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const v = (m) => JSON.parse(fs.readFileSync(path.join(root, m, 'plugin.json'), 'utf8')).version;
const { VERSION } = await import(path.join(root, 'lib', 'agent.mjs'));
let fails = 0;
const ok = (c, what) => { if (!c) { fails++; console.log('FAIL', what); } };
ok(/^\d+\.\d+\.\d+$/.test(v('.claude-plugin')), 'the Claude manifest has a version');
ok(v('.codex-plugin') === v('.claude-plugin'), `the Codex manifest says ${v('.codex-plugin')}, the Claude one ${v('.claude-plugin')}`);
ok(VERSION === v('.claude-plugin'), 'the command and the channel read it');
// no file keeps a version of its own any more
for (const f of fs.readdirSync(path.join(root, 'lib'))) {
  const t = fs.readFileSync(path.join(root, 'lib', f), 'utf8');
  ok(!/const VERSION = '\d/.test(t), `${f} keeps its own VERSION`);
}
const skill = fs.readFileSync(path.join(root, 'skills', 'journal', 'SKILL.md'), 'utf8');
const [maj, min] = v('.claude-plugin').split('.');
ok(skill.includes(`this skill is for ${maj}.${min}`), `the skill names ${maj}.${min}`);
console.log(fails ? `${fails} failed` : 'release: one version everywhere');
process.exit(fails ? 1 : 0);
