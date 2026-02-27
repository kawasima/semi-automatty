# semi-automatty

A web application for semi-automated command execution following runbooks.

## Project Structure

```text
client/          Frontend (Vite + Vanilla TypeScript)
server/          Backend (Express + WebSocket + node-pty + ssh2)
shared/          Shared type definitions (types.ts, protocol.ts)
scripts/         Utility scripts
data/            SQLite DB files (gitignored)
```

Monorepo layout. `client/` and `server/` each have their own `package.json`. `shared/` is referenced via TypeScript path aliases.

## Development Commands

```bash
npm run dev           # Start server (:3000) + client (:5173) concurrently
npm run build         # Build client then server
npm run screenshots   # Capture screenshots with Playwright (requires npm run dev running)
```

Server only: `cd server && npm run dev`
Client only: `cd client && npm run dev`

## Tech Stack

- **TypeScript** -- `strict: true`, ESM (`"type": "module"`), target ES2022
- **Server**: Express 5, ws, node-pty, ssh2, better-sqlite3
- **Client**: Vite, ghostty-web (terminal), @mediapipe/tasks-vision (hand gesture)
- **DB**: SQLite (WAL mode), `data/semi-automatty.db`
- **Protocol**: REST API (`/api/*`) + 2 WebSockets (`/ws/terminal`, `/ws/control`)

## Coding Conventions

- Server imports must use `.js` extension (required for ESM resolution)
- Frontend uses no framework (Vanilla TS + DOM API)
- UI is built with `document.createElement` + `textContent` (XSS prevention)
- DB access must always use prepared statements
- Server binds to `127.0.0.1` by default (security)

## Key Files

| File | Role |
| --------- | ------ |
| `server/src/command-orchestrator.ts` | Command execution control (prompt detection, step execution) |
| `server/src/ws-handler.ts` | WebSocket connection and session management |
| `server/src/local-shell.ts` | Local PTY shell |
| `server/src/ssh-manager.ts` | SSH connection management |
| `server/src/db.ts` | SQLite CRUD |
| `client/src/main.ts` | Main UI, WebSocket communication, screen navigation |
| `client/src/hand-gesture.ts` | MediaPipe hand gesture detection |
| `shared/types.ts` | Data type definitions |
| `shared/protocol.ts` | WebSocket message type definitions |

## Command List Format

```text
# Comment (shown as section description in confirm bar)
command (one command per line)
***** (password input prompt)
empty lines (ignored)
```

## Notes

- `data/` may contain SSH private keys stored in plaintext. Gitignored but handle with care.
- Single-session design (only one shell session at a time)
- During development, Vite proxies API and WebSocket requests to server (:3000)
