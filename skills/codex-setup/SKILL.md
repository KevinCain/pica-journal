---
name: codex-setup
description: Set up the pica journal for OpenAI Codex in this folder or project (checks, then asks before each change). Use when the writer asks to set up pica's journal under Codex. Not for Claude Code, which uses /pica-journal:setup.
---

# Setting up the pica journal for OpenAI Codex

Set up the journal for this session's folder or project. Do each step in order, report briefly, and change
nothing without a clear yes where a step says to ask.

Until step 3 installs the launcher, call the command by the plugin's own copy: this skill's file is in the
plugin's `skills/codex-setup/` folder, so the plugin's root is two folders up, and the command is
`node <plugin root>/lib/journal.mjs <command>`. Below it is written `pica-journal`.

1. **Where.** Run `pica-journal where`. It prints `journal`, `project`, `state`, `agent codex`, the session and
   any warning.
   - A warning that the session started below the journal's folder: stop, and tell the writer to start Codex in
     the folder `project` names (Codex's sandbox lets a session write only inside the folder it started in).
   - A warning about the sandbox: stop, and say to start Codex with its default sandbox.
   - `state missing`: say where the journal will be and run `pica-journal init`.
2. **Node.** `node --version` must be 18 or later; Codex installed without npm may not have Node. If it is missing,
   say so and stop.
3. **The launcher.** Run `pica-journal install`. It writes `~/.pica-journal/bin/pica-journal`, which always runs
   the newest pica-journal installed, so an update of the plugin needs no new setup; where `~/.local/bin` is on
   PATH it links it there. The folder is outside the project, so Codex asks the writer to approve the step: say
   why before asking. From here on, call `pica-journal` (or `~/.pica-journal/bin/pica-journal` if it is not found).
4. **Git.** In a git project, if the journal folder is inside it, run `git check-ignore -q <journal folder>`. If it
   is not ignored, ask the writer which they want, recommending the first:
   - keep the journal out of git: add `/journal/` to `.gitignore` (its sheets are the writer's notes and the
     agent's replies, private to this computer);
   - commit it, so the project's history keeps the conversation.
   Change `.gitignore` only on a clear answer.
5. **The channel.** Run `pica-journal codex-config` and show the writer the entry it prints: it makes each Codex
   session started in this project start the journal's channel, which wakes the session when pica sends an item.
   On a clear yes, run `pica-journal codex-config --write`. Codex reads `.codex/config.toml` only in a project it
   trusts. The entry holds the launcher's path in the writer's home folder: in a git project where
   `.codex/config.toml` was not tracked before, offer to add `/.codex/config.toml` to `.gitignore`, so the path
   stays on this computer.
6. **Memory sheets.** Under Codex the journal's memories are a section of the project's `AGENTS.md`, between two
   markers that pica-journal keeps; nothing else in the file is touched. Codex reads it at the start of every
   session. Tell the writer, then ask whether to turn them on:
   - in a code project, `AGENTS.md` is usually committed, so these memories go with the repo to everyone who works
     on it, unlike Claude Code's private memory files; a change to them by a teammate, or a `git pull`, takes
     effect before the writer has agreed to it in pica (pica then shows it as changed outside the journal);
   - in a writer's folder without git they stay on this computer;
   - all of Codex's instruction files together are read up to 32 KiB; `mirror` warns as the file nears it.
   On a clear yes, run `pica-journal memory --agents-md on`, then `pica-journal mirror`. Otherwise leave them off:
   the journal works without memory sheets.
7. **What the session may do.** A pass can run while the writer is away, so say plainly:
   - the journal hands items only to a session in Codex's default workspace sandbox (`pending` refuses
     otherwise); inside it, commands in the project run without asking;
   - a step that needs more (the network, as `git push` does; a write outside the project) waits for the writer's
     approval in the session's terminal, and the reply says it is waiting;
   - a Codex session whose window is closed may stay loaded and answer, headless; approvals it needs then wait
     where nobody sees them, so keep the window open while the journal is in use;
   - every wake is a turn on the writer's ChatGPT plan or API allowance, and a long session's context grows with
     each pass; a lighter model or reasoning setting for a session kept for the journal costs less.
8. **pica.** Say what to choose in pica (drawer → Journal → Choose folder): in a code project, the project folder
   (pica uses its `journal/` folder) or the journal folder itself; for a writer, the folder Codex runs in.
9. **Start listening.** Codex reads `.codex/config.toml` when a session starts, so the channel runs from the next
   session: tell the writer to start a new Codex session in this folder, and in it to ask once for "the journal
   pass" (the `journal` skill). That pass records the session, so the channel knows whom to wake; `.listening` in
   the journal tells pica a session is waiting. If the state was `ready`, run one journal pass now as well.
