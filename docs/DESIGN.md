# Asterism — a multi-pane terminal wrapper for Claude Code

## Goal
One window, N terminal panes in a chosen layout (columns / rows / grid / main+stack),
each pane typically running its own `claude` instance. Every pane shows a persistent,
unmissable status (working / ready for you / needs permission / exited). Any Claude can
ask the wrapper for the status of the other panes. Linux + Windows.

## Stack
- Electron 44.9.3 (main + one renderer), node-pty 1.1.0 (ConPTY on Windows),
  @xterm/xterm 6 + fit + webgl + web-links addons. No bundler; renderer is plain ES modules,
  xterm loaded from its UMD build.
- No runtime dependency on Node, Python, bash, etc. on the user's machine.

## State detection — Claude Code hooks, never screen scraping
Each pane gets a generated settings file passed via `claude --settings <file>` (merged with the
user's own settings; their global config is never touched). Hook commands are:

    curl -s -m 2 -X POST --data-binary @- -H "Authorization: Bearer <tok>" "http://127.0.0.1:<port>/hook/<paneId>/<Event>" || exit 0

- curl ships with Windows 10+ and every Linux, works from bash, cmd, or pwsh.
- port/pane/token are baked into the file — no env expansion needed (shell-agnostic).
- server replies 204 with empty body so curl prints nothing (stdout could be parsed as hook output).
- `|| exit 0` guarantees we never return exit code 2 (which would block Claude).

Event → state:
| Event | State |
|---|---|
| SessionStart | idle |
| UserPromptSubmit | working (record prompt) |
| PreToolUse | working (record tool) — except AskUserQuestion / ExitPlanMode → `question` |
| PostToolUse | working |
| PermissionRequest, Notification(permission_prompt) | `permission` (amber pulse) |
| Notification(elicitation_dialog) | `question` |
| Notification(idle_prompt) | ready (backup) |
| Stop | `ready` (green, persistent) — read last assistant msg from transcript. Stays `working` while `background_tasks` lists unfinished non-monitor tasks; Claude Code sends another Stop when they finish |
| SessionEnd | `shell` (claude exited, shell still alive) |
| PTY exit | `exited` (red) |

`ready` is "unseen": it stays solid green until you type a key in that pane, then drops to `idle`.
Interrupt fallback: Stop does not fire on Esc/Ctrl+C. If the user presses Esc/Ctrl+C in a
`working` pane and PTY output then goes quiet for 1.5 s → `idle`. Generic fallback: `working` with
no PTY output for 30 s → `ready` flagged `inferred` (Claude's spinner normally repaints constantly).
Both fallbacks, and the idle_prompt backup, are skipped while only background tasks are running:
the main thread is at its prompt and background subagents write almost nothing to the PTY. Instead,
background work that fires no hook event for `backgroundQuietMin` minutes (default 10, 0 = never)
→ `ready` flagged `inferred`. Working subagents keep firing tool hooks; a background dev server
fires none, so this is what releases a pane left running one.

## Pane-to-pane awareness — MCP over HTTP
Main process hosts a minimal Streamable-HTTP MCP endpoint at `/mcp/<paneId>`; each claude gets
`--mcp-config` pointing at it (type http, bearer header). Tools:
- `list_panes` — id, name, state, since, cwd, git branch, last prompt, last reply (truncated),
  current tool, which pane is "you".
- `get_pane_transcript(pane, messages)` — recent user/assistant turns from the transcript JSONL.
- `read_pane_screen(pane, lines)` — visible xterm buffer text (asks the renderer).
No send-to-pane in v1 (deliberate: avoids invisible agent-to-agent chatter).

## Layout
A split tree: `{type:'split', dir:'row'|'col', children, sizes}` / `{type:'pane', id}`.
Presets (columns, rows, grid, main-left, main-top) just rebuild the tree from the pane list.
Drag dividers to resize. Zoom toggles one pane to fill the window.

## UX
- Pane chrome: thin title bar (name, cwd, branch, state chip, last reply one-liner), coloured border;
  clicking the cwd opens it in the file manager.
- Git diff: `±` / Ctrl+Shift+D overlays the pane with `git diff HEAD` (staged + unstaged, untracked by
  name) for the repo containing the pane's cwd, so worktrees each show their own. Read-only, refreshed on
  demand. Opens inset inside the pane; ⛶ expands it over the whole window (one at a time).
- Pull requests: `⇄` / Ctrl+Shift+P opens a panel in the same overlay slot as the diff (one panel per pane;
  both share `overlayHtml` / `wireOverlay`). It lists open PRs for the whole repo, or just the pane's branch, via `gh`
  (main process, `github.js`). Every call passes `-R host/owner/repo`, resolved once with `gh repo view`, so gh
  never guesses from local git state. Diff on a row shows `gh pr diff` inline through the same renderer as the git
  diff, cached per head commit. gh runs with the login-shell PATH and `GH_PROMPT_DISABLED`. A repo
  with no git remote is answered before gh runs. Merge… runs `gh pr ready` (drafts only), `gh pr review --approve`
  (skipped for your own PR, which GitHub refuses, or one already approved) and `gh pr merge --<method>
  --match-head-commit <oid>`. It stops at the first failure. The step list is computed in main and shown in the
  confirm. The head commit the user saw is re-checked first, so a commit pushed in the meantime is never merged
  unseen. Branches are never deleted.
- Browser panes (`kind: 'browser'`, ids `b1`, `b2`…) live only in the renderer: no PTY, no PaneManager
  entry, always grey, never "needs you". Each is a `<webview>` in a fixed `#browser-layer` positioned over
  its pane's `.pane-web` placeholder. It can't live inside the pane, because `renderLayout` moves pane
  elements and moving a webview reloads its page (checked on Electron 44). Main (`browser.js`) hardens every
  guest in `will-attach-webview`: no preload, sandboxed, context isolation, `persist:asterism-browser`
  partition. Only http, https and `about:blank` are allowed, and the partition answers `file:` with a 403, so
  `trusted()` IPC stays limited to our own page. Every permission is denied and pop-ups go to the system
  browser. Guest `before-input-event` sends Asterism's Ctrl+Shift shortcuts and Ctrl+Tab to the renderer as
  `app:hotkey`, and handles F11/F12. MCP tools list terminal panes only, numbered by on-screen position so
  the numbers match the title bars.
- Toolbar: + Claude pane, + shell pane, + browser pane, layout picker, project menu, waiting counter.
- Hotkeys (app-level, so they never collide with Claude's TUI):
  Ctrl+Shift+Space jump to longest-waiting pane · Ctrl+Shift+N new Claude pane ·
  Ctrl+Shift+T new shell pane · Ctrl+Shift+B new browser pane · Ctrl+Shift+W close pane · Ctrl+Shift+Enter zoom ·
  Ctrl+Shift+Arrows move focus · Ctrl+Shift+1..9 focus pane n · Ctrl+Shift+L cycle layout ·
  Ctrl+Shift+E open the pane's folder · Ctrl+Shift+D git diff · Ctrl+Shift+P pull requests · Ctrl+Shift+C / V copy / paste.
- Shift+Enter sends ESC CR so it inserts a newline in Claude's prompt.
- Optional desktop notification + sound when a pane needs you and the window is unfocused.
- Projects: {name, folder, layout}, saved in userData. One project is active per window. Inside it,
  Ctrl+Shift+N opens Claude in the project folder; outside one it asks for a folder. The layout
  (panes, tree, preset, session ids) is saved into the active project as you work, so switching
  projects restores each one's panes and resumes their Claude sessions (`--resume <session_id>`).
  Saved workspaces from earlier versions are converted to projects (folder = the most common pane
  folder). The old global default folder and first-run prompt are gone.

## Sync between PCs
Save points carry a project's conversations and uncommitted code through a server the user owns.

- **Store.** Each synced project has a bare repo in `userData/sync/<id>.git`, and one on the server.
  The user's repos are only read when saving: trees are written with `GIT_OBJECT_DIRECTORY` pointing at
  a temp folder and a copied index, then packed across. They never gain refs, or objects holding
  conversations.
- **Save point.** One commit per folder: `code/` (working tree), `index/` (staged tree), `sessions/`
  (transcripts and side files), `meta.json`. Its first parent is the save point it came from, and HEAD is
  a parent too, so unpushed commits travel. The folder's name is its path from the project folder, limited
  to inside or directly beside it, so a save point can't name any other path.
- **Server refs.** `refs/asterism/folders/<hash>` only fast-forwards, which makes a push a
  compare-and-swap: a save made from an outdated one is refused, and the folder is looked at again.
  Versions the user didn't pick go to `refs/asterism/kept/`.
- **Who is newer.** Judged by content, never clocks. A side has something new when its code isn't the base's,
  isn't the other side's and isn't a clean checkout the other side builds on, or when a conversation's last
  message is missing from the other side. The last message counts, not the file, because Claude Code
  appends bookkeeping lines on every resume. Only theirs is new → Update. Both → ask. Only ours → save over.
- **Loading.** The panes are stopped first so nothing writes to a transcript. Anything unsaved is kept as
  a save point, then a two-way `read-tree -m -u` moves the files. It refuses beforehand if a branch has
  commits only this PC knows about, is open in another worktree, or if an ignored file is in the way
  (`read-tree` would overwrite it silently). Panes reopen with `--resume`, and a system prompt line
  gives the new path if it changed. Keep both copies the conversations under new session ids.
- **Memory.** Claude Code keeps notes per repo in `projects/<main repo path>/memory`, shared by its worktrees.
  Each repo's notes have a ref of their own, `refs/asterism/memory/<hash>`, apart from the code, so they can be
  combined while a pane still waits for a choice. Each note is compared with what both PCs last had. One changed
  on both is asked about: the server keeps the other PC's version and this PC keeps its own until then. `MEMORY.md`
  changes on every PC, so it is combined by line. A memory folder that is missing, empty or at a new path is
  treated as lost, since reading it as "all removed" would empty the other PCs. Only `.md` files are synced.
- **Waking.** Input is dropped in main (`isHeld`) from suspend until the server has been checked, for 20 s at
  most, and while a version waits to be chosen.
- **Connection.** Tailscale only. The address is read from `tailscale status --json` for every connection,
  so it can't leave the tailnet, and proxies are turned off.
- **Asterism Server** (`src/server`) is a separate Electron app that serves the bare repos over git's HTTP
  protocol, by running `git upload-pack` and `receive-pack --stateless-rpc`. It polls Tailscale every 5 s, listens
  only on the machine's own tailnet address, and closes when Tailscale drops. Tailscale encrypts the
  traffic and proves the source address, so the server lets in a machine when its Tailscale user is its own.
  Tagged machines have no user and are refused. Browsers are kept out by a required `x-asterism` header, the
  `Host` check and refusing any `Origin`.
  With `--headless`, `main.js` replaces its own process with plain Node (`execve`) before Electron looks for a
  display, since Electron exits without one. Windows has no `execve` but always has a display, so there it runs in
  the same process without a window. The tray option covers closing as well as minimising, because Wayland often
  doesn't tell an app it was minimised.
- A pane missing from the window is carried over into the next save point. Only closing it on purpose,
  or turning its sync off, drops it.

## Process model
Each pane spawns the user's shell (bash/zsh from $SHELL on Linux; pwsh → powershell on Windows)
in the pane's cwd, then for Claude panes writes the `claude ...` command line once. When Claude
exits you keep a usable shell.
