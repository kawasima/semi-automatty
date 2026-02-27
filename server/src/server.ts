import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';
import { getAllLists, getList, createList, updateList, deleteList, duplicateList, getAllConnections, getConnection, createConnection, updateConnection, deleteConnection } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp(): express.Express {
  const app = express();

  app.use(express.json());

  // Serve static files from client dist in production
  const clientDist = path.join(__dirname, '../../client/dist');
  app.use(express.static(clientDist));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Command Lists CRUD
  app.get('/api/command-lists', (_req, res) => {
    res.json(getAllLists());
  });

  app.post('/api/command-lists', (req, res) => {
    const { name, content } = req.body;
    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }
    const list = createList(name, content ?? '');
    res.status(201).json(list);
  });

  app.get('/api/command-lists/:id', (req, res) => {
    const list = getList(Number(req.params.id));
    if (!list) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(list);
  });

  app.put('/api/command-lists/:id', (req, res) => {
    const { name, content } = req.body;
    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }
    const list = updateList(Number(req.params.id), name, content ?? '');
    if (!list) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(list);
  });

  app.delete('/api/command-lists/:id', (req, res) => {
    const ok = deleteList(Number(req.params.id));
    if (!ok) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.status(204).end();
  });

  app.post('/api/command-lists/:id/copy', (req, res) => {
    const { name } = req.body;
    const list = duplicateList(Number(req.params.id), name ?? '');
    if (!list) {
      res.status(404).json({ error: 'source not found' });
      return;
    }
    res.status(201).json(list);
  });

  // Connections CRUD
  app.get('/api/connections', (_req, res) => {
    res.json(getAllConnections());
  });

  app.post('/api/connections', (req, res) => {
    const { name, connectionType, host, port, username, authMethod, privateKey, promptPattern, shellPath, workingDir, terminalSkin } = req.body;
    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }
    if (connectionType !== 'local' && (!host || !username)) {
      res.status(400).json({ error: 'host and username are required for SSH connections' });
      return;
    }
    const conn = createConnection(name, connectionType ?? 'ssh', host ?? '', port ?? 22, username ?? '', authMethod ?? 'password', privateKey, promptPattern, shellPath, workingDir, terminalSkin);
    res.status(201).json(conn);
  });

  app.get('/api/connections/:id', (req, res) => {
    const conn = getConnection(Number(req.params.id));
    if (!conn) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(conn);
  });

  app.put('/api/connections/:id', (req, res) => {
    const { name, connectionType, host, port, username, authMethod, privateKey, promptPattern, shellPath, workingDir, terminalSkin } = req.body;
    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }
    if (connectionType !== 'local' && (!host || !username)) {
      res.status(400).json({ error: 'host and username are required for SSH connections' });
      return;
    }
    const conn = updateConnection(Number(req.params.id), name, connectionType ?? 'ssh', host ?? '', port ?? 22, username ?? '', authMethod ?? 'password', privateKey, promptPattern, shellPath, workingDir, terminalSkin);
    if (!conn) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(conn);
  });

  app.delete('/api/connections/:id', (req, res) => {
    const ok = deleteConnection(Number(req.params.id));
    if (!ok) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.status(204).end();
  });

  // SPA fallback (Express v5 syntax)
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });

  return app;
}
