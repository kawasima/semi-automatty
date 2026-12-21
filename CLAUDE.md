# semi-automatty

A web application for semi-automated command execution following runbooks.

## Project Structure

```text
client/          Frontend (Vite + Vanilla TypeScript)
server/          Backend (Express + WebSocket + node-pty + ssh2)
shared/          Shared by client and server (types.ts, protocol.ts, command-parser.ts)
e2e/             Playwright end-to-end tests
scripts/         Utility scripts, and semi.ts (reads and drives a session over HTTP)
data/            SQLite DB files (gitignored)
```

npm workspaces: the root `package.json` lists `client` and `server`. There is one `package-lock.json` and one `.npmrc`, at the root. Install with `npm ci` at the root only. `shared/` is referenced via relative imports.

## Runtime Contract

- Node.js `^24.18.0 || ^26.3.0`, npm `>=11.16.0` (root `engines`; `.node-version` is 26). `.npmrc` sets `engine-strict` and `strict-allow-scripts`.
- Install scripts run only for packages allowed in root `allowScripts` (npm ignores the field in workspaces). A new dependency with an install script makes `npm ci` fail until it is approved or denied.
- `server/src/runtime-check.ts` loads better-sqlite3 and spawns a PTY; it runs after install and at server startup.
- All paths, ports and the data directory come from `server/src/config.ts` (`PORT`, `HOST`, `SEMI_AUTOMATTY_DATA_DIR`, `SEMI_AUTOMATTY_CLIENT_DIST`). Do not build paths from `__dirname` elsewhere: it differs between `src/` (tsx) and `dist/server/src/` (tsc).

## Development Commands

```bash
npm ci                # Install (root only)
npm run dev           # Start server (:3000) + client (:5173) concurrently
npm run build         # Build client then server
npm start             # Run the production build
npm run typecheck     # Type-check everything
npm test              # Unit + integration tests (real PTY, in-process SSH server)
npm run test:e2e      # Build, then Playwright E2E against `npm start`
npm run screenshots   # Capture README screenshots (starts its own server)
```

Tests never use `data/`: unit/integration tests and E2E use temporary data directories.

## Coding Conventions

- Server imports must use `.js` extension (required for ESM resolution)
- Frontend uses no framework (Vanilla TS + DOM API)
- UI is built with `document.createElement` + `textContent` (XSS prevention)
- DB access must always use prepared statements
- Input from outside the process (request origin, REST bodies, WebSocket messages) is parsed in `server/src/input.ts` before use; handlers get typed values or an `InvalidInput`
- The server has no user authentication, so it listens on loopback only: `loadConfig` refuses any other `HOST`

## Key Files

| File | Role |
| --------- | ------ |
| `server/src/command-orchestrator.ts` | Run state machine: approval, execution, unresolved steps |
| `server/src/prompt-detector.ts` | Prompt detection (quiet period, then the last line must match) |
| `server/src/shell-integration.ts` | Starts fish/bash/zsh with a hook that reports each exit status |
| `server/src/terminal-stream.ts` | The one reader of a shell's output: text for the log and prompt detection, OSC strings for the exit-status reader, whatever the chunk boundaries |
| `server/src/exit-status.ts` | Reads those reports (this session's nonce only) from the output |
| `shared/command-parser.ts` | Command list parsing, shared by the run (server) and the preview (client) |
| `server/src/ws-handler.ts` | The `/ws/session` socket of each page |
| `server/src/session-hub.ts` | The session slot (`none`/`connecting`/`open`), its driver and watchers, who may answer what, each session's kept events |
| `scripts/semi.ts` | The command a program reads and drives a session with (`/api/session`, `/api/sessions/:id/events`) |
| `shared/transcript.ts` | Joins output kept in chunks into the lines every reader of the log shows |
| `server/src/local-shell.ts` | Local PTY shell |
| `server/src/ssh-manager.ts` | SSH connection management |
| `server/src/db.ts` | SQLite CRUD |
| `server/src/input.ts` | Origin/Host check and parsers for REST bodies and WebSocket messages |
| `client/src/main.ts` | Main UI, WebSocket communication, screen navigation |
| `client/src/hand-gesture.ts` | MediaPipe gesture recognition (thumbs-up) |
| `client/src/gesture-observation.ts` | Recognizer output to approve / release / uncertain |
| `client/src/approval-gate.ts` | When a recognized gesture becomes an approval |
| `server/src/config.ts` | Paths, port and data directory |
| `server/src/serve.ts` | Starts DB, HTTP and WebSocket (loaded after the runtime check) |
| `server/src/runtime-check.ts` | Native module self-check |
| `shared/types.ts` | Data type definitions |
| `shared/protocol.ts` | WebSocket message type definitions, and the `/api/session` and `/api/sessions` types |

## Command List Format

```text
#!require-exit-status (a directive; an unknown one refuses the list)
# Comment (shown as section description in confirm bar)
command (one command per line)
***** (the password the command above asks for)
empty lines (ignored)
```

## Notes

- `data/` may contain SSH private keys stored in plaintext. Gitignored but handle with care.
- Single-session design (only one shell session at a time), with one driver (`session-hub.ts`). One WebSocket (`/ws/session`) per page carries JSON control messages (text frames) and terminal data (binary frames). A page's session belongs to the socket that created it, and closing that socket ends it. A program's session (`POST /api/sessions`) belongs to the identity the program sends in `X-Semi-Automatty-Driver`, a secret it makes once; the server records which identity opened each session, and a program acts on a session by naming it (`/api/sessions/:id/answer`, `DELETE /api/sessions/:id`), refused unless it opened it and it is open. It ends with no connection: the program ends it, a page replaces it, its shell exits, or its attempt to connect ends (fails, is aborted by a watching page, or a person declines a question). A list or prompt pattern that is wrong whatever the shell is refused by the POST; what only the shell decides fails the run, and the log says why. A page's connect replaces either kind (also while connecting): a person may always take the shell. A program cannot open one while any session is open
- Any other page may `watch` the session: it gets the log, the run's state, the recent terminal output and the pending decision, then everything the driver gets. It answers no decision, and may stop as the driver may: `abort` (Abort Run: nothing more is typed; a command already running goes on; while connecting, the attempt ends), `interrupt` (Stop Command: Ctrl-C to the shell's foreground, refused while a typed command awaits approval or a returned command awaits its exit decision; taken after Abort Run, which may leave a command running) and `end-session` (End Session: the shell closes). Leaving the page or going back stops watching and does nothing to the session. A password, a connection's secret and a host key's trust are a person's: the driving page answers them, or, while a program drives, a watching page; the program's API refuses them. A password still goes to the command above its line, which a program that wrote the list chose and whose output it reads: the password bar names that command (`prompt-password.asker`) for the person to read. The refusal holds for a program that keeps to that API: pages and programs are told apart by how they connect, and a process of the same user can open the socket as a page (it could use the shell directly too). Every question the server asks, the run's and the connection's alike, gets the next number of one hub-wide sequence (`StepId`), and every answer names it (`trust-host-key`, `give-secret` and `decline` too), so a dialog answered late on a second page is refused instead of ending the session the first answer opened, and an answer meant for one session never acts on another. `SessionView.pending` is the one question the session waits on, whichever kind
- The run's state changes in one place (`CommandOrchestrator.transition`). A decision it waits for ends in `settle`: answered; withdrawn (`decision-withdrawn`, to everyone) when the output shows it no longer applies, and on Abort Run and Stop Command; or over with the session, whose `disconnected` tells everyone. `transition` throws on leaving a decision that was neither, so no path drops one silently. Stop Command withdraws a password or unresolved question and watches the command afresh
- Every operation of the run returns a `Refusal`: null when taken, else why it was refused, and it then changed nothing. A password that output followed is refused and the question stays; what the command shows once its output is quiet decides whether it stands. A page keeps a question it answered on screen, its buttons off, until the state moves on or the answer is refused: only the server knows whether the question is over. The hub throws a refusal to the one who asked alone (WebSocket `error`, HTTP 409), and it is not kept. What a taken operation leads to (a list the run cannot carry out fails the run) is the session's: logged, shown to everyone and kept
- Each session keeps its events (every message except `state-update`) numbered from 1, in memory, and is read by its id (a UUID, unique across restarts) after it ended, while among the last 8. `GET /api/sessions/:id/events` returns the events after a number with the session as of the last of them, read at one moment: a reader never joins a state and events from two moments. The state is never kept as an event: it is read whole. Nothing is written to disk
- Output is logged in the chunks it was read in, whitespace and a lone newline included. `shared/transcript.ts` joins it into lines for every reader: the log pane, the downloaded log and `scripts/semi.ts`
- `scripts/semi.ts` is the command a program (an agent) uses: one HTTP request per operation. It never works out locally what the server knows: which sessions are its own, which it opened last and which it drives come from `GET /api/sessions`, and decisions are answered as `<session>:<step>`. Between runs it keeps its identity (`identity`) and, per session, marks that are only added (`sessions/<id>/seq-N`, `asked-N`, `told`, `opened`), a value being the largest of its kind, so overlapping runs never take one back. `wait` decides its exit from the session as read with the events (`pending`), not from the events: a decision the program makes is reported on every run until it is made, a question for someone else once, by the first run that finds it
- A page's session view is reset whole when it opens another (`openExecutionScreen`), and what a session opened on the page (the secret and host-key dialogs, decision bars, gesture detection, speech) is closed when it ends, whatever ended it (`RunSession.end`). What the page shows of the run (its list, whether it is over) comes from `state-update`, never from an event it may not have received
- The client names the connection and command list by id; the server loads them. Saved private keys are never returned by the API
- Requests whose Origin is not the server's own, or whose Host is not this machine, get 403 (cross-site WebSocket hijacking, DNS rebinding)
- An SSH host key other than the trusted one (none on first use) is shown to the operator; the connection waits until it is trusted
- Answers (confirm, skip, password, resolve) carry the step they answer; the server rejects any other. Keystrokes are ignored while a typed command awaits approval
- Each command is typed on a cleared line (Ctrl+E, Ctrl+U: emacs-style line editing or a canonical-mode tty; vi mode is not supported). A command ends at the shell prompt
- A local fish, bash (5.1 or later) or zsh is started with a hook (`shell-integration.ts`: fish `--init-command`, bash `--rcfile` that reads `~/.bashrc` first (bash reads `/etc/bash.bashrc` itself) and adds a `PROMPT_COMMAND` array element, zsh a `ZDOTDIR` of ours whose `.zshenv` hands `ZDOTDIR` back before reading the operator's) that writes `OSC 6973;<nonce>;<status>` before each prompt. The system's and the operator's startup files are read once each, as without the hook, and never edited; ours end with the status the operator's left; the operator's prompt hooks get the status and pipeline statuses they would have had. A test compares the shell's startup trace (`-x`) without and with the hook.
- A prompt and the status reported before it are observations of one state of the shell: whatever the run writes to the shell (`write`: a command, a password, Ctrl-C, a cleared line), and a key of the operator's that makes the shell or the command act (Enter, Ctrl-C, Ctrl-D, Ctrl-Z, Ctrl-\), forgets both, whatever the run's state. No path writes to the shell for the run but `write`. The quiet period is about output arriving (any chunk, text or not), and output ending inside a sequence or character is not at a prompt
- Whether a run checks exit statuses is observed, not assumed from the shell's name: it does if a report came before the prompt it starts from, after the last Enter anyone pressed. A command that exits 0 completes (`basis: 'exit-status'`); any other status, or a prompt without a report, stops the run until the operator answers (`prompt-exit-status`, answered with `resolve`, which keystrokes cannot bypass). Otherwise (other shells, SSH, a hook removed by the operator's files, an older bash) the prompt is all that is observed, and nothing claims success. `#!require-exit-status` refuses a list when no report came. `session-complete.exitStatusesChecked` says whether every command that ran had its status observed
- Nothing is typed into the shell beyond the approved commands and passwords: the exit status comes from the hook, never from a query the run types
- `*****` is input to the command above it: the run asks for it when that command shows a password prompt, then keeps watching the same command. A skipped password sends nothing and does not advance
- A decision is about what was observed when it was asked, and is withdrawn (`decision-withdrawn`) when the output shows that changed: a password request ends when the command prints anything else, and the password is sent only if the prompt is still the last output
- A host key is trusted for the host and port it was seen at; if the connection was edited or deleted meanwhile, nothing is stored and the attempt ends
- A decision takes answers only after it has been shown for 400 ms (client). This lowers the chance that a double click or quick second press answers the next one; it does not prove the operator read it
- `server/src/index.ts` imports nothing that loads a native module; it runs the runtime check, then imports `serve.ts`
- The page's CSP is `default-src 'self'` (plus Wasm and camera); E2E runs every page with other origins blocked and fails on any other CSP violation
- MediaPipe Tasks posts usage metrics to Google unless the CSP blocks it
- During development, Vite proxies API and WebSocket requests to server (:3000)
