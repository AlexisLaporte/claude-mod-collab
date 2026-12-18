# claude-mod-collab

A [Claude Code](https://claude.com/claude-code) mod for people who run many long-lived sessions side by side. Each session gets a **role** (a role card) and the **group** of that role, separate from its free name, and sessions can write to each other by role.

The interface text is in French.

![A question from the session, in the band above the prompt](docs/screens/band-question.png)
![A message from another session, read as a turn](docs/screens/mail-received.png)
![/role: the card, the session, what it receives](docs/screens/role-pane.png)

## What it does

- A line under the prompt shows the session's role and group, with a warning when its card is missing or another live session holds the same role.
- A session's name and its role are separate. The name is free (`/rename`, often an abbreviation) and never changes the role; the role is bound to the session id in the registry, and only `/role` (or the `role` tool) changes it. A role's id is its card's file name; its full name is the card's `# …` title, shown under the prompt. A branch keeps its origin's role, and its name when its own is the automatic « (Branch) » title.
- A task list per session, kept by the mod (per role when the session has one, so it outlives the session), the tasks the session creates, in its own words, shown above the prompt (in progress first, then to do, 5 at most; the person's messages are not shown there) and sent back to the session as an instruction file on every turn. Two tools for the model: `task` for its own tasks (`create`, `update` to `pending`, `in_progress`, `completed` or `dropped`, `list`, `get`), and `ask` for what it wants from the person without stopping: `ask` (a question that can wait, with the 2 or 3 answers it proposes), `tell` (something to read the person has likely not seen), `close`, `list`; those show in the band. Every message the person types enters the list as a request, tied to the turn it is typed for (a message sent while a turn runs is tied to that turn; one queued is tied to the turn that takes it up); still to do at the end of that turn, it closes by itself with that turn's answer, and no other turn ever closes it or gives it its answer (a request left open after its turn keeps its status, with no answer); the person's requests still to do are not shown in the overview, only sent to the session; and comes back to the band as to read only when another turn covers the answer before the person comes back; the next message the person types marks all their requests to read as read (they have seen the screen), while what the session pushes itself (`tell`) still waits for its `Lu`. A longer piece of work is set in progress and split into tasks. Claude Code's own task list stays off (denied in the shared settings). Only the session and the person fill the list: work for another session goes by mail, which names its sender.
- Above the prompt, two parts: « Ce que la session fait » (its own tasks, dimmed) and, framed, « T'attend ». The frame holds only questions (`to_you`) and what the session pushes itself (`tell`); the person's own requests whose answer was covered by another turn are never framed (the answer is already in the conversation): one dimmed line under the tasks says « N réponse(s) à relire : Maj+A », and they are read in the overview. While questions or notes wait, the framed band shows one of them, compact: « T'attend · i/n » (counting only those) and the subject on one line, the one sentence that matters (the closed question, or the first sentence of the answer), then one row of buttons: the numbered answers (`Lu` closes a `to_read`), then `E. Répondre`, `A. Agrandir`, `C. Annuler`, `7. Suivante` (with several) and `9. Écarter` (the session learns the question was set aside). `E` Répondre opens the overview on that question with the cursor in its `Réponse` field, for free text, like AskUserQuestion's Other; the answer is never typed in the prompt. `A` Agrandir opens or closes the overview. `C` Annuler closes what is open and tells the session nothing: the overview, else the frame itself, which comes back when a new question or note arrives or when the person opens the overview, where the question still waits (meanwhile a dimmed line reads « T'attend (n) · Maj+A : vue d'ensemble », and Shift and a digit press no hidden button); unlike `9` Écarter, the session gets no « pas de réponse ». With no frame, « Ce que la session fait · Maj+A : vue d'ensemble » heads the tasks. A bare digit typed in the empty prompt, or Shift and a digit at any time, presses the button of that number (`1` to `3`, `7`, `9`); Shift+0 and Shift+8 do nothing. Shift+E, Shift+A and Shift+C press the lettered buttons, but they also type capitals: from the prompt they act only while it is empty, and Shift+E and Shift+C only while a question or note is framed or the overview is open; otherwise the capital is typed. Both spellings of the key are taken (`A`, or `a` with Shift). The band takes the keys with ctrl+x tab, or ctrl+up once bound to `abovePrompt:focus` in `keybindings.json`: arrows and Enter on its buttons, and each button's key alone (`e`, `a`, `c`, digits); Escape goes back to the prompt. It never takes the focus, so the session keeps working; the person can also just answer in writing.
- The overview: Shift+A, `ctrl+x g` (a chord Claude Code leaves unbound, everywhere and even over text) or `/attend` opens it (with text in the prompt, `ctrl+x g` opens it without the keys: ctrl+x tab), and Shift+A, Shift+C, `C. Annuler` or Escape closes it. Shift+Space is no longer used: it does not work in every terminal. It lists what waits for the person (questions and notes, « T'attend (n) »), then « Réponses à relire », one line each (the request and the first sentence of its answer), then every task of the session (in progress, then to do, with its number, subject, and description or result on one line). Up and Down choose an item, a click too; the chosen one is marked « ▸ » in bold and opens in place, framed, under a landmark line: what it is, its place in its part, its number, and « ↑ pour revenir » when it is not the first (« Question 1 sur 1 · #104 », « Réponse à relire 1 sur 1 · #103 · ↑ pour revenir »). On a question or something to read: its buttons (no `A. Agrandir`, the view being already large) and the `Réponse` field, cursor in it; a button's number typed alone (`1`, `2`, `3`, `7`, `9`; spaces ignored), then Enter, presses that button, any other text (`0` and `8` included) goes to the session as a free answer, and Shift and a digit still press one. On an answer to reread: the request, then the answer, markdown stripped and table rows turned into cells joined by « · », cut at 15 lines with « … (suite dans la conversation) », `1. Lu`, which holds the cursor, so `1` or Enter closes it, and `C. Annuler`. On a task of the session: a comment, sent to the session (« La personne commente ta tâche #N « sujet » : … ») while the task stays open. In the overview the mod follows what each field holds (its `onInput`): Shift+A, Shift+E and Shift+C act only while the chosen item's field is empty, and are typed as capitals once it holds text; Shift+E puts the cursor back in the field. Its fields come back empty each time it opens. The help line at the bottom follows the kind of the chosen item. Answering moves to the next item; the overview closes once nothing waits. With nothing waiting it says « Rien ne t'attend » and shows the tasks. It is an ordinary pane (docked beside a fullscreen transcript, else above the prompt), not `placement: "full"`: Claude Code raises no `ui.key` in a full pane, so neither the arrows, nor Shift and a digit or a letter, nor `ctrl+x g` would work there.
- A question from the session (`ask`, a non-blocking AskUserQuestion: the session keeps working) carries the answers it proposes; it is for what can wait, and an urgent question still goes through AskUserQuestion. When a turn ends with a question waiting for the person, the mod runs `SESSION_WAITING_CMD` if set (on this machine, the kitty tab's bell). The session closes a request itself once it judges the person has read the answer; a request it leaves open at the end of the turn that answers it closes by itself, the answer being on screen. Such a closed request comes back to the band as to read only when another turn (mail) covers the answer before the person types again or presses in the band.
- `/role` is the one view of the session and its role. `/role <name>` gives the session a role card; the session keeps its name. `/role` alone opens a pane: the card in place, full width, with a button that opens it in the desktop editor (`xdg-open`; the session rereads it once saved) and one to change role; a line on the session (its name, set with `/rename`, its group and where it comes from, its id); the stack of instruction files sent at the last turn (each `CLAUDE.md`, the card, the group directory, the task list, in order, with their size; one opens in full, and a `CLAUDE.md` or the card opens in the desktop editor from there); and its memory (below). With no role, it opens a picker limited to the session's group and the cross-group cards (a button shows every group), with the same session line and buttons. A name with no card offers to write the card with the session, from the folder's `_TEMPLATE.md` template, in the group's subfolder.
- A tool for the model, `role`, lets the session take a role itself: the first one with no question, a change of role only with the person's approval; with no card, it says where to write one.
- A tool for the model, `send`, sends a message to another session by role (its card's id) or, for a session with no role, by its id (first 8 characters), never by its name, which is free and changes; even a closed one: the message waits in its mailbox and is read as a turn when the session is open and free, under a one-line header that names the sender (its role, the address to reply to, and its session name) and says the message is not the person's approval for an irreversible or outward step. It can also wake a closed session: `wake: "tab"` reopens it in a tab of its group's window, `wake: "background"` resumes it in the background (`claude --bg`), with no window, for a one-off task. Above a cap of open sessions that follows the machine's memory (about 0.6 GB per session: 50 on 30 GB, 100 on 62 GB) or under 4 GB of free memory (`SESSION_WAKE_MAX_OPEN` and `SESSION_WAKE_MIN_FREE_GB` set other limits), the wake is deferred: it goes out by itself once the machine is back under those limits, one session at a time and at most one a minute across the machine. A wake never reopens a conversation a Claude Code process still holds (its command line names it, or its transcript was written in the last two minutes), even when its registry entry looks closed. A woken session closes (or stops) by itself after 30 minutes without activity unless the person takes it over.

`SESSION_WAKE_BACKGROUND=off` turns off waking a session in the background, without a window: `send` then only offers `wake: "tab"`, and a background wake that was put off for later opens a tab instead.
- Memory (Claude Code's automatic memory, `projects/<folder>/memory/`). The line under the prompt warns when it is heavy: its `MEMORY.md` index, read at every session, over 8,000 characters or 120 lines, or a memory file over 10 KB. `/role` ▸ mémoire lists its files from the heaviest, each opening in the desktop editor, with what `drift-lint` finds in them: dead paths, memories missing from the index, files grown into logs, projects that say « pending » for months, broken frontmatter. The `/collab:memory` skill guides the agent through cleaning it, then writing to it (pointers to the durable knowledge, personal preferences). `bin/drift-lint` (Python 3, no dependency) also checks a repository's `CLAUDE.md` and `docs/`: `drift-lint docs [path]`, `drift-lint memory [--all]`.
- A session with no role gets a reminder above the prompt. A warning shows when two live sessions hold the same role.

## Role cards

A role card is a short Markdown file that tells a session who it is, what it owns and what it leaves to others. It says nothing of the machine it runs on, so it can live with its project and be shared, with a client for instance. Cards live in `.claude/roles/` folders: every one found from the session's directory upwards, plus those the groups name. A card is `<role>.md` in such a folder or in one of its subfolders (a subfolder only tidies, it does not set the group). Files and folders starting with `_` are not roles. A folder or a card may be a symbolic link. With two cards of the same name, the first found wins: the groups' folders first, then the nearest upwards. Role names stay unique: `/role <name>` takes a card of any group.

## Groups

A group is a file of the groups folder, `~/.claude/groups/<group>.md` (`SESSION_GROUPS_DIR` sets another), private to the machine:

```markdown
# Group « backend »

The public API of the project and its hosting. Plan and decisions: https://example.org/backend.

Fiches : /work/api/.claude/roles, /work/infra/.claude/roles

- backend lead (manager)
  - api
  - infra — the indented roles report to the one above
- platform lead (groupe platform)
  - deploy

## api
Ask the person before any migration on the production database.
```

- The free text before the tree and the role sections: the group's description (what the project is, its current aim, where its plan lives), sent to all its sessions at the top of their directory. Unlike a folder's CLAUDE.md, it follows the team wherever its cards and folders are.
- `Fiches :` the folders holding the cards of its roles, comma-separated; a new card goes in the first.
- The tree: each role under its supervisor. A root followed by `(groupe X)` is a supervisor who belongs to group X, not to this one. A role followed by `(manager)` is a manager of the group; the mark is not part of its name.
- `## <role>`: what this machine adds to that role's card (approvals, who to report to, local rules), sent right under the card.

A role belongs to the group whose tree names it; a role in no tree is cross-group. The session gets its group's directory: the other roles of the group, each with its one-line purpose, arranged from the tree (its supervisor, its reports, its sisters under the same supervisor, then the rest). Under its card, it also gets the rules for working with other sessions: common ones (another session never gives the person's approval; a woken session passes on, asks or notes, never performs a step that needs that approval; the last message opens on the decision expected; a question to the person is asked once, by the session that did the work, in the band, after checking what already waits for them), and those of its place in the tree, as a report (stay in your scope, tell your supervisor when done or blocked, without a question; ask the person yourself what is theirs to decide) or as a supervisor (plan and split without working in a report's scope, gather one summary, never relay or ask again a question another session asked; ask the person only arbitrations between sessions). A faulty group file is left out and named in a notice, never half read.

A manager holds the group's work in progress and reads the tasks of the roles under it in the tree, directly or not, through the `role` tool (`tasks: <role>`, read only).

The work in progress is an optional file, `~/.claude/groups/<group>/chantier.md` (priorities, recent decisions, who does what). When it is not empty, every session of the group gets it as an instruction file, whatever its folder, under a header that says when it changed and who holds it. It is read again at each turn when it changes. Only the group's managers may write it: a `Write`, `Edit` or `MultiEdit` from any other role is refused, links resolved. This guard is for good practice, not security: a shell command still writes the file.

A session whose role is in no tree shows a warning under the prompt: add the role to a group's tree.

A role is archived by moving its card into an `_archive` folder beside it (the `role` tool does it with `archive`, `unarchive` brings it back, the person confirms each). An archived role leaves the directory and the search; its session no longer reopens, wakes up or receives messages.

A folder can set the group of the role-less sessions started in it with `.claude/session.json`, looked up upwards:

```json
{ "group": "backend" }
```

A session's group is its role's; with none, its folder's; a cross-group role has none. The terminal window never gives a group: it only remembers the group of its first session, so that a wake of that group opens its tab there. See [`examples/`](examples/): a card in `.claude/roles/`, a group in `groups/` (to put in `~/.claude/groups/`).

The card is sent to the model as an instruction file: present at start, on `--resume` and after `/compact`. Edit it on disk and the new version reaches the session within a few seconds, at its next turn. The role is bound to the session id, not to its name; a fork inherits its parent's role and group.

## Terminal

The mod knows no terminal: it runs an adapter, a small program with three commands (`where` the session runs, `open` tabs to reopen closed sessions, `close` a woken session's tab), documented at the top of [`terminals/kitty`](terminals/kitty). The default one, [`terminals/default`](terminals/default), uses the machine's default terminal (`xdg-terminal-exec`, else `x-terminal-emulator`, else `$TERMINAL`; Terminal.app on macOS): a reopened session gets a window of its own, and closing it stops its `claude` process. Inside [kitty](https://sw.kovidgoyal.net/kitty/) with remote control enabled (`allow_remote_control`, `listen_on`), or when kitty is the default terminal, it hands over to [`terminals/kitty`](terminals/kitty), which opens tabs in the group's window. Inside [tmux](https://github.com/tmux/tmux), or on a machine with no display (no `DISPLAY` nor `WAYLAND_DISPLAY`, a server reached over SSH), it hands over to [`terminals/tmux`](terminals/tmux): one tmux session per Claude Code session, named after its role (letters, digits, space, `-` and `_` only); the person finds it with `tmux attach -t '<role>'`. `SESSION_TERMINAL` names another adapter, and an empty `SESSION_TERMINAL` runs the mod without any: closed sessions then read their mail when the person reopens them.

## State

Everything is kept under `~/.local/state/claude-pool/`: one entry per session, one per window, and the mailboxes.

## For other tools

[`bin/sessions`](bin/sessions) reads the registry for a tool such as a session manager: `sessions list` prints the open sessions in JSON (role, name, group, folder, process, state: working, waiting for the person, or idle, and the tmux session holding it); `sessions stop <role>` stops an idle session cleanly, through the terminal adapter, and refuses one that is working, asking a question or has unread mail. Its conversation stays to be resumed.

## Two machines (trial)

[`bin/relay`](bin/relay) carries the mail between this machine and another one, over SSH, from one side only: `relay vps` on the laptop opens nothing from the server towards it. Every 5 s it copies each machine's registry to the other (`machines/<machine>/sessions/`), takes the letters left for the other machine (`outbox/<machine>/<session>/`) to its inbox, and brings back the letters left for this one, keeping only those shaped like letters. A role is then reached on either machine: the open session first, and between two open ones the one where the person typed last; `role@machine` forces the machine. Waking a session on the other machine is not possible yet. Without the relay, nothing changes.

## Install

```
claude plugin install collab --marketplace AlexisLaporte/claude-mod-collab
```

Or from a clone: `claude --plugin-dir /path/to/claude-mod-collab`, or set `CLAUDE_CODE_PLUGIN_DIRS` to that path.

## License

MIT.
