import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'path';
import {
  getAllLists, getList, createList, updateList, deleteList, duplicateList,
  getAllConnections, getConnection, createConnection, updateConnection, deleteConnection, publicConnection,
} from './db.js';
import {
  InvalidInput, id, listInput, copyInput, connectionInput, isOwnOrigin, programStartInput, programAnswerInput, programIdentity, eventsQuery, sessionId,
} from './input.js';
import { NoSuchSession, Refused, type SessionHub } from './session-hub.js';
import type { ConnectionInput } from '../../shared/types.js';

class NotFound extends Error {}

function found<T>(value: T | undefined): T {
  if (value === undefined) throw new NotFound('not found');
  return value;
}

/** The header a program sends its identity in. */
export const DRIVER_HEADER = 'x-semi-automatty-driver';

/** The identity of the program that drives, or wants to. */
function driver(req: Request): string {
  return programIdentity(req.headers[DRIVER_HEADER]);
}

/** The identity a reader may send, to be told which sessions it opened. */
function reader(req: Request): string {
  return req.headers[DRIVER_HEADER] === undefined ? '' : driver(req);
}

export function createApp(options: { clientDistDir: string; hub: SessionHub }): express.Express {
  const { hub } = options;
  const app = express();
  app.disable('x-powered-by');

  // Requests from another site's page, or under another host name (DNS
  // rebinding), get nothing: not the API, not the page.
  app.use((req, res, next) => {
    if (isOwnOrigin(req)) return next();
    res.status(403).json({ error: 'forbidden origin' });
  });

  app.use(express.json());

  // Serve static files from client dist in production
  const clientDist = options.clientDistDir;
  app.use(express.static(clientDist));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Command Lists CRUD
  app.get('/api/command-lists', (_req, res) => {
    res.json(getAllLists());
  });

  app.post('/api/command-lists', (req, res) => {
    const { name, content } = listInput(req.body);
    res.status(201).json(createList(name, content));
  });

  app.get('/api/command-lists/:id', (req, res) => {
    res.json(found(getList(id(req.params.id))));
  });

  app.put('/api/command-lists/:id', (req, res) => {
    const { name, content } = listInput(req.body);
    res.json(found(updateList(id(req.params.id), name, content)));
  });

  app.delete('/api/command-lists/:id', (req, res) => {
    if (!deleteList(id(req.params.id))) throw new NotFound('not found');
    res.status(204).end();
  });

  app.post('/api/command-lists/:id/copy', (req, res) => {
    const { name } = copyInput(req.body);
    res.status(201).json(found(duplicateList(id(req.params.id), name)));
  });

  // Connections CRUD. The private key is accepted but never returned.
  const requireKey = (input: ConnectionInput, stored: boolean) => {
    if (input.authMethod === 'privateKey' && !input.privateKey && !stored) {
      throw new InvalidInput('privateKey is required for key authentication');
    }
  };

  app.get('/api/connections', (_req, res) => {
    res.json(getAllConnections());
  });

  app.post('/api/connections', (req, res) => {
    const input = connectionInput(req.body);
    requireKey(input, false);
    res.status(201).json(publicConnection(createConnection(input)));
  });

  app.get('/api/connections/:id', (req, res) => {
    res.json(publicConnection(found(getConnection(id(req.params.id)))));
  });

  app.put('/api/connections/:id', (req, res) => {
    const connId = id(req.params.id);
    const input = connectionInput(req.body);
    requireKey(input, found(getConnection(connId)).hasPrivateKey);
    res.json(publicConnection(found(updateConnection(connId, input))));
  });

  app.delete('/api/connections/:id', (req, res) => {
    if (!deleteConnection(id(req.params.id))) throw new NotFound('not found');
    res.status(204).end();
  });

  // Sessions: anyone reads them; a program that sends its identity in the
  // header is told which it opened, and drives those by naming them.
  app.get('/api/session', (req, res) => {
    res.json(hub.current(reader(req)));
  });

  app.get('/api/sessions', (req, res) => {
    res.json(hub.list(reader(req)));
  });

  app.get('/api/sessions/:id/events', async (req, res) => {
    const session = sessionId(req.params.id);
    const { after, waitMs } = eventsQuery(req.query);
    // A client that went away stops the wait.
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    res.json(await hub.events(session, after, waitMs, reader(req), gone.signal));
  });

  app.post('/api/sessions', (req, res) => {
    const identity = driver(req);
    const { connection, list } = programStartInput(req.body);
    res.status(201).json(hub.startForProgram(identity, connection, list));
  });

  app.post('/api/sessions/:id/answer', (req, res) => {
    const identity = driver(req);
    res.json(hub.fromProgram(identity, sessionId(req.params.id), programAnswerInput(req.body)));
  });

  app.delete('/api/sessions/:id', (req, res) => {
    const identity = driver(req);
    hub.fromProgram(identity, sessionId(req.params.id), { type: 'disconnect' });
    res.status(204).end();
  });

  // SPA fallback (Express v5 syntax)
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });

  // Every failure answers with JSON; internals (stack traces) stay in the
  // server's log.
  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof InvalidInput) {
      res.status(400).json({ error: err.message });
    } else if (err instanceof Refused) {
      res.status(409).json({ error: err.message });
    } else if (err instanceof NotFound || err instanceof NoSuchSession) {
      res.status(404).json({ error: err.message });
    } else if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      // From express.json().
      res.status(err.status ?? 400).json({ error: err.message });
    } else {
      console.error('[http]', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  return app;
}
