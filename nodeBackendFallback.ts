import crypto from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {DatabaseSync} from 'node:sqlite';

const ALLOWED_CATEGORIES = new Set(['Personal', 'Work', 'Ideas', 'Reading']);
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const TAG_SANITIZE_RE = /[^a-z0-9\-_ ]+/g;
const MAX_BODY_BYTES = 1_048_576;
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

interface UserRow {
  id: number;
  name: string;
  email: string;
  password_hash: string;
  created_at: string;
}

interface SessionUserRow {
  id: number;
  name: string;
  email: string;
  created_at: string;
}

interface NoteRow {
  id: number;
  title: string;
  content: string;
  category: string;
  pinned: number;
  created_at: string;
  updated_at: string;
}

let dbInstance: DatabaseSync | null = null;
let initializedDbPath = '';

function getDb(dbPath: string): DatabaseSync {
  if (dbInstance && initializedDbPath === dbPath) {
    return dbInstance;
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Personal',
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE (user_id, name)
    );

    CREATE TABLE IF NOT EXISTS note_tags (
      note_id INTEGER NOT NULL,
      tag_id INTEGER NOT NULL,
      PRIMARY KEY (note_id, tag_id),
      FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE,
      FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);
    CREATE INDEX IF NOT EXISTS idx_notes_user_updated ON notes(user_id, pinned DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tags_user_name ON tags(user_id, name);
  `);
  dbInstance = db;
  initializedDbPath = dbPath;
  return db;
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 32, {N: 16384, r: 8, p: 1});
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const derived = crypto.scryptSync(password, salt, 32, {N: 16384, r: 8, p: 1});
    if (derived.length !== expected.length) {
      return false;
    }
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function normalizeTags(rawTags: unknown): string[] {
  if (rawTags === undefined || rawTags === null) {
    return [];
  }
  if (!Array.isArray(rawTags)) {
    throw new Error('Tags must be a list of strings.');
  }
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const item of rawTags) {
    if (typeof item !== 'string') {
      throw new Error('Each tag must be a string.');
    }
    let text = item.trim().replace(/^#+/, '').toLowerCase();
    text = text.replace(TAG_SANITIZE_RE, '').trim().replace(/\s+/g, '-');
    if (!text) {
      continue;
    }
    if (text.length > 32) {
      text = text.slice(0, 32);
    }
    if (!seen.has(text)) {
      seen.add(text);
      cleaned.push(text);
    }
    if (cleaned.length >= 10) {
      break;
    }
  }
  return cleaned;
}

function syncNoteTags(db: DatabaseSync, userId: number, noteId: number, tagNames: string[]): void {
  db.prepare('DELETE FROM note_tags WHERE note_id = ?').run(noteId);
  const insertTag = db.prepare('INSERT OR IGNORE INTO tags (user_id, name) VALUES (?, ?)');
  const selectTag = db.prepare('SELECT id FROM tags WHERE user_id = ? AND name = ?');
  const insertNoteTag = db.prepare('INSERT OR IGNORE INTO note_tags (note_id, tag_id) VALUES (?, ?)');

  for (const tagName of tagNames) {
    insertTag.run(userId, tagName);
    const row = selectTag.get(userId, tagName) as {id: number} | undefined;
    if (row) {
      insertNoteTag.run(noteId, row.id);
    }
  }
  db.prepare(
    'DELETE FROM tags WHERE user_id = ? AND id NOT IN (SELECT DISTINCT tag_id FROM note_tags)',
  ).run(userId);
}

function fetchNoteById(db: DatabaseSync, userId: number, noteId: number) {
  const row = db
    .prepare(
      'SELECT id, title, content, category, pinned, created_at, updated_at FROM notes WHERE id = ? AND user_id = ?',
    )
    .get(noteId, userId) as NoteRow | undefined;
  if (!row) {
    return null;
  }
  const tagRows = db
    .prepare(
      `SELECT t.name
       FROM tags t
       INNER JOIN note_tags nt ON nt.tag_id = t.id
       WHERE nt.note_id = ?
       ORDER BY t.name ASC`,
    )
    .all(noteId) as unknown as Array<{name: string}>;
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    category: row.category,
    pinned: Boolean(row.pinned),
    tags: tagRows.map((t) => t.name),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(body);
}

function parseJsonBody(rawBody?: Buffer): Record<string, unknown> {
  if (!rawBody || rawBody.length === 0) {
    return {};
  }
  if (rawBody.length > MAX_BODY_BYTES) {
    throw new Error('Request body exceeds 1 MB limit.');
  }
  const parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON payload must be an object.');
  }
  return parsed as Record<string, unknown>;
}

function authenticate(req: IncomingMessage, db: DatabaseSync): {user: {id: number; name: string; email: string; createdAt: string}; tokenDigest: string} | null {
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  if (!authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return null;
  }
  const tokenDigest = hashToken(token);
  const nowTs = Math.floor(Date.now() / 1000);
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowTs);
  const row = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.created_at
       FROM sessions s
       INNER JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .get(tokenDigest, nowTs) as SessionUserRow | undefined;
  if (!row) {
    return null;
  }
  return {
    user: {
      id: row.id,
      name: row.name,
      email: row.email,
      createdAt: row.created_at,
    },
    tokenDigest,
  };
}

export function handleFallbackApi(
  req: IncomingMessage,
  res: ServerResponse,
  dbPath: string,
  rawBody?: Buffer,
): void {
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', 'http://localhost');
  const pathname = `/api${url.pathname === '/' ? '' : url.pathname}`;
  const db = getDb(dbPath);

  try {
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {ok: true, engine: 'node-sqlite'});
      return;
    }

    if (method === 'GET' && pathname === '/api/auth/status') {
      const row = db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as {cnt: number};
      sendJson(res, 200, {hasUsers: Boolean(row && row.cnt > 0)});
      return;
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      const auth = authenticate(req, db);
      if (!auth) {
        sendJson(res, 401, {error: 'Authentication required.'});
        return;
      }
      sendJson(res, 200, {user: auth.user});
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/register') {
      const body = parseJsonBody(rawBody);
      const name = body.name;
      const email = body.email;
      const password = body.password;

      if (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 80) {
        sendJson(res, 400, {error: 'Full name must be 1 to 80 characters.'});
        return;
      }
      if (typeof email !== 'string' || !EMAIL_RE.test(email.trim().toLowerCase()) || email.trim().length > 160) {
        sendJson(res, 400, {error: 'Please enter a valid email address.'});
        return;
      }
      if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
        sendJson(res, 400, {error: 'Password must be 8 to 128 characters.'});
        return;
      }

      const cleanName = name.trim();
      const cleanEmail = email.trim().toLowerCase();
      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail);
      if (existing) {
        sendJson(res, 409, {error: 'An account with this email already exists.'});
        return;
      }

      const nowIso = new Date().toISOString();
      const pwHash = hashPassword(password);
      const rawToken = crypto.randomBytes(32).toString('base64url');
      const tokenDigest = hashToken(rawToken);
      const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;

      const info = db
        .prepare('INSERT INTO users (name, email, password_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(cleanName, cleanEmail, pwHash, nowIso);
      const userId = Number(info.lastInsertRowid);
      db.prepare('INSERT INTO sessions (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
        userId,
        tokenDigest,
        expiresAt,
        nowIso,
      );

      sendJson(res, 201, {
        token: rawToken,
        user: {
          id: userId,
          name: cleanName,
          email: cleanEmail,
          createdAt: nowIso,
        },
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = parseJsonBody(rawBody);
      const email = body.email;
      const password = body.password;
      if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
        sendJson(res, 400, {error: 'Email and password are required.'});
        return;
      }

      const cleanEmail = email.trim().toLowerCase();
      const userRow = db
        .prepare('SELECT id, name, email, password_hash, created_at FROM users WHERE email = ?')
        .get(cleanEmail) as UserRow | undefined;

      if (!userRow || !verifyPassword(password, userRow.password_hash)) {
        sendJson(res, 401, {error: 'Invalid email or password.'});
        return;
      }

      const rawToken = crypto.randomBytes(32).toString('base64url');
      const tokenDigest = hashToken(rawToken);
      const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
      const nowIso = new Date().toISOString();

      db.prepare('INSERT INTO sessions (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
        userRow.id,
        tokenDigest,
        expiresAt,
        nowIso,
      );

      sendJson(res, 200, {
        token: rawToken,
        user: {
          id: userRow.id,
          name: userRow.name,
          email: userRow.email,
          createdAt: userRow.created_at,
        },
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const auth = authenticate(req, db);
      if (auth) {
        db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(auth.tokenDigest);
      }
      sendJson(res, 200, {ok: true});
      return;
    }

    if (method === 'GET' && pathname === '/api/notes') {
      const auth = authenticate(req, db);
      if (!auth) {
        sendJson(res, 401, {error: 'Authentication required.'});
        return;
      }
      const query = (url.searchParams.get('q') || '').trim();
      const category = (url.searchParams.get('category') || '').trim();
      if (category && category !== 'All' && !ALLOWED_CATEGORIES.has(category)) {
        sendJson(res, 400, {error: 'Invalid category filter.'});
        return;
      }

      let sql = `
        SELECT DISTINCT n.id, n.title, n.content, n.category, n.pinned, n.created_at, n.updated_at
        FROM notes n
        LEFT JOIN note_tags nt ON nt.note_id = n.id
        LEFT JOIN tags t ON t.id = nt.tag_id
        WHERE n.user_id = ?
      `;
      const params: Array<string | number> = [auth.user.id];

      if (category && category !== 'All') {
        sql += ' AND n.category = ?';
        params.push(category);
      }
      if (query) {
        const pattern = `%${query.toLowerCase()}%`;
        sql += " AND (LOWER(n.title) LIKE ? OR LOWER(COALESCE(t.name, '')) LIKE ?)";
        params.push(pattern, pattern);
      }
      sql += ' ORDER BY n.pinned DESC, n.updated_at DESC, n.id DESC';

      const rows = db.prepare(sql).all(...params) as unknown as NoteRow[];
      const notes = rows.map((row) => {
        const tagRows = db
          .prepare(
            `SELECT t.name
             FROM tags t
             INNER JOIN note_tags nt ON nt.tag_id = t.id
             WHERE nt.note_id = ?
             ORDER BY t.name ASC`,
          )
          .all(row.id) as unknown as Array<{name: string}>;
        return {
          id: row.id,
          title: row.title,
          content: row.content,
          category: row.category,
          pinned: Boolean(row.pinned),
          tags: tagRows.map((t) => t.name),
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      });

      sendJson(res, 200, {notes});
      return;
    }

    if (method === 'POST' && pathname === '/api/notes') {
      const auth = authenticate(req, db);
      if (!auth) {
        sendJson(res, 401, {error: 'Authentication required.'});
        return;
      }
      const body = parseJsonBody(rawBody);
      const title = body.title;
      const content = body.content;
      const category = body.category ?? 'Personal';
      const pinned = body.pinned ?? false;

      if (typeof title !== 'string' || title.trim().length < 1 || title.trim().length > 160) {
        sendJson(res, 400, {error: 'Title must be 1 to 160 characters.'});
        return;
      }
      if (typeof content !== 'string' || content.trim().length < 1 || content.trim().length > 20000) {
        sendJson(res, 400, {error: 'Note content must be 1 to 20,000 characters.'});
        return;
      }
      if (typeof category !== 'string' || !ALLOWED_CATEGORIES.has(category)) {
        sendJson(res, 400, {error: 'Category must be Personal, Work, Ideas, or Reading.'});
        return;
      }
      if (typeof pinned !== 'boolean') {
        sendJson(res, 400, {error: 'Pinned must be a boolean.'});
        return;
      }
      const cleanTags = normalizeTags(body.tags ?? []);
      const nowIso = new Date().toISOString();

      const info = db
        .prepare(
          'INSERT INTO notes (user_id, title, content, category, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(auth.user.id, title.trim(), content.trim(), category, pinned ? 1 : 0, nowIso, nowIso);
      const noteId = Number(info.lastInsertRowid);
      syncNoteTags(db, auth.user.id, noteId, cleanTags);
      const created = fetchNoteById(db, auth.user.id, noteId);
      sendJson(res, 201, {note: created});
      return;
    }

    if (pathname.startsWith('/api/notes/')) {
      const noteIdStr = pathname.slice('/api/notes/'.length).replace(/\/+$/, '');
      if (!/^\d+$/.test(noteIdStr)) {
        sendJson(res, 400, {error: 'Invalid note ID.'});
        return;
      }
      const noteId = Number(noteIdStr);
      const auth = authenticate(req, db);
      if (!auth) {
        sendJson(res, 401, {error: 'Authentication required.'});
        return;
      }

      if (method === 'PUT') {
        const existing = fetchNoteById(db, auth.user.id, noteId);
        if (!existing) {
          sendJson(res, 404, {error: 'Note not found.'});
          return;
        }
        const body = parseJsonBody(rawBody);
        const title = body.title ?? existing.title;
        const content = body.content ?? existing.content;
        const category = body.category ?? existing.category;
        const pinned = body.pinned ?? existing.pinned;
        const cleanTags = normalizeTags(body.tags ?? existing.tags);

        if (typeof title !== 'string' || title.trim().length < 1 || title.trim().length > 160) {
          sendJson(res, 400, {error: 'Title must be 1 to 160 characters.'});
          return;
        }
        if (typeof content !== 'string' || content.trim().length < 1 || content.trim().length > 20000) {
          sendJson(res, 400, {error: 'Note content must be 1 to 20,000 characters.'});
          return;
        }
        if (typeof category !== 'string' || !ALLOWED_CATEGORIES.has(category)) {
          sendJson(res, 400, {error: 'Category must be Personal, Work, Ideas, or Reading.'});
          return;
        }
        if (typeof pinned !== 'boolean') {
          sendJson(res, 400, {error: 'Pinned must be a boolean.'});
          return;
        }

        const nowIso = new Date().toISOString();
        db.prepare(
          'UPDATE notes SET title = ?, content = ?, category = ?, pinned = ?, updated_at = ? WHERE id = ? AND user_id = ?',
        ).run(title.trim(), content.trim(), category, pinned ? 1 : 0, nowIso, noteId, auth.user.id);
        syncNoteTags(db, auth.user.id, noteId, cleanTags);
        const updated = fetchNoteById(db, auth.user.id, noteId);
        sendJson(res, 200, {note: updated});
        return;
      }

      if (method === 'DELETE') {
        const info = db
          .prepare('DELETE FROM notes WHERE id = ? AND user_id = ?')
          .run(noteId, auth.user.id);
        db.prepare(
          'DELETE FROM tags WHERE user_id = ? AND id NOT IN (SELECT DISTINCT tag_id FROM note_tags)',
        ).run(auth.user.id);
        if (Number(info.changes) === 0) {
          sendJson(res, 404, {error: 'Note not found.'});
          return;
        }
        sendJson(res, 200, {deleted: true, id: noteId});
        return;
      }
    }

    sendJson(res, 404, {error: 'Endpoint not found.'});
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unexpected server error.';
    if (msg.includes('JSON') || msg.includes('Tags') || msg.includes('tag') || msg.includes('1 MB')) {
      sendJson(res, 400, {error: msg});
    } else {
      sendJson(res, 500, {error: 'Unexpected server error.'});
    }
  }
}
