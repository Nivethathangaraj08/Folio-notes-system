import {spawn, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import express, {type Request, type Response} from 'express';
import {handleFallbackApi} from './nodeBackendFallback.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const PYTHON_PORT = Number(process.env.PYTHON_BACKEND_PORT || 5001);
const PYTHON_ORIGIN = `http://127.0.0.1:${PYTHON_PORT}`;
const HAS_DIST = fs.existsSync(path.resolve(__dirname, 'dist', 'index.html'));
const USE_PROD_STATIC =
  process.env.NODE_ENV === 'production' ||
  (HAS_DIST && process.env.NODE_ENV !== 'development');

function resolveWritableDbPath(): string {
  if (process.env.NOTES_DB_PATH) {
    return process.env.NOTES_DB_PATH;
  }
  const localDir = path.resolve(__dirname, 'data');
  try {
    fs.mkdirSync(localDir, {recursive: true});
    fs.accessSync(localDir, fs.constants.W_OK);
    return path.join(localDir, 'notes.db');
  } catch {
    const tmpDir = path.join(os.tmpdir(), 'folio-notes-data');
    fs.mkdirSync(tmpDir, {recursive: true});
    return path.join(tmpDir, 'notes.db');
  }
}

const DB_PATH = resolveWritableDbPath();

let pythonProc: ChildProcess | null = null;
let pythonAvailable = false;
let pythonDisabled = false;
let isShuttingDown = false;

function startPythonBackend(): void {
  if (isShuttingDown || pythonDisabled) {
    return;
  }

  const backendScript = path.resolve(__dirname, 'backend.py');
  if (!fs.existsSync(backendScript)) {
    pythonDisabled = true;
    return;
  }

  const child = spawn('python3', [backendScript], {
    cwd: __dirname,
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      PYTHON_BACKEND_PORT: String(PYTHON_PORT),
      NOTES_DB_PATH: DB_PATH,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  pythonProc = child;

  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString();
    if (text.includes('Python notes backend listening')) {
      pythonAvailable = true;
    }
    process.stdout.write(`[python] ${text}`);
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    process.stderr.write(`[python] ${chunk.toString()}`);
  });

  child.on('error', (err: NodeJS.ErrnoException) => {
    pythonAvailable = false;
    pythonDisabled = true;
    console.warn(`Python backend unavailable (${err.code || err.message}); using built-in SQLite runtime.`);
  });

  child.on('exit', (code, signal) => {
    pythonAvailable = false;
    if (!isShuttingDown && !pythonDisabled) {
      if (code === 127) {
        pythonDisabled = true;
        return;
      }
      console.error(`Python backend exited (code=${code}, signal=${signal}). Restarting...`);
      setTimeout(() => {
        if (!isShuttingDown && !pythonDisabled) {
          startPythonBackend();
        }
      }, 500);
    }
  });
}

async function readRequestBody(req: Request): Promise<Buffer | undefined> {
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  if (!hasBody) {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > 1_048_576) {
      throw new Error('PAYLOAD_TOO_LARGE');
    }
    chunks.push(buf);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

async function waitBrieflyForPython(maxWaitMs = 1500): Promise<boolean> {
  if (pythonAvailable) {
    return true;
  }
  if (pythonDisabled) {
    return false;
  }
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && !pythonDisabled) {
    try {
      const resp = await fetch(`${PYTHON_ORIGIN}/api/health`);
      if (resp.ok) {
        pythonAvailable = true;
        return true;
      }
    } catch {
      // Wait briefly while Python server finishes binding
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return pythonAvailable;
}

async function handleApiRequest(req: Request, res: Response): Promise<void> {
  let bodyBuffer: Buffer | undefined;
  try {
    bodyBuffer = await readRequestBody(req);
  } catch (err) {
    if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
      res.status(413).json({error: 'Request body exceeds 1 MB limit.'});
      return;
    }
    res.status(400).json({error: 'Invalid request body.'});
    return;
  }

  const canUsePython = pythonAvailable || (await waitBrieflyForPython(1500));
  if (canUsePython) {
    const targetUrl = `${PYTHON_ORIGIN}${req.originalUrl}`;
    const headers: Record<string, string> = {};
    if (typeof req.headers['content-type'] === 'string') {
      headers['Content-Type'] = req.headers['content-type'];
    }
    if (typeof req.headers.authorization === 'string') {
      headers.Authorization = req.headers.authorization;
    }

    try {
      const upstream = await fetch(targetUrl, {
        method: req.method,
        headers,
        body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
      });

      const responseText = await upstream.text();
      const contentType = upstream.headers.get('content-type') || 'application/json; charset=utf-8';
      res.status(upstream.status);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.send(responseText);
      return;
    } catch {
      pythonAvailable = false;
    }
  }

  handleFallbackApi(req, res, DB_PATH, bodyBuffer);
}

async function bootstrap(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  const httpServer = http.createServer(app);

  app.use('/api', (req, res) => {
    void handleApiRequest(req, res);
  });

  if (!USE_PROD_STATIC) {
    const {createServer} = await import('vite');
    const vite = await createServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : {server: httpServer},
        ws: process.env.DISABLE_HMR === 'true' ? false : {server: httpServer},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  // Bind HTTP port immediately so Cloud Run startup health checks pass without delay
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Server listening on http://0.0.0.0:${PORT} (mode=${USE_PROD_STATIC ? 'production' : 'development'})`,
    );
  });

  startPythonBackend();

  const shutdown = (): void => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    httpServer.close(() => {
      if (pythonProc && !pythonProc.killed) {
        pythonProc.kill('SIGTERM');
      }
      process.exit(0);
    });
    setTimeout(() => {
      if (pythonProc && !pythonProc.killed) {
        pythonProc.kill('SIGKILL');
      }
      process.exit(0);
    }, 2000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Failed to start application server:', err);
  if (pythonProc && !pythonProc.killed) {
    pythonProc.kill('SIGTERM');
  }
  process.exit(1);
});
