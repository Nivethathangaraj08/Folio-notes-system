import type {AuthResponse, Note, NoteCategory, User} from './types.ts';

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function requestJson<T>(
  url: string,
  options: RequestInit = {},
  token?: string | null,
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(url, {
    ...options,
    headers,
  });

  let payload: unknown = null;
  const text = await response.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const message =
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      typeof (payload as {error?: unknown}).error === 'string'
        ? (payload as {error: string}).error
        : `Request failed with status ${response.status}.`;
    throw new ApiError(message, response.status);
  }

  return payload as T;
}

export async function getAuthStatus(): Promise<{hasUsers: boolean}> {
  return requestJson<{hasUsers: boolean}>('/api/auth/status');
}

export async function registerUser(input: {
  name: string;
  email: string;
  password: string;
}): Promise<AuthResponse> {
  return requestJson<AuthResponse>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function loginUser(input: {
  email: string;
  password: string;
}): Promise<AuthResponse> {
  return requestJson<AuthResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function getCurrentUser(token: string): Promise<{user: User}> {
  return requestJson<{user: User}>('/api/auth/me', {}, token);
}

export async function logoutUser(token: string): Promise<void> {
  await requestJson<{ok: boolean}>(
    '/api/auth/logout',
    {
      method: 'POST',
    },
    token,
  );
}

export async function fetchNotes(
  token: string,
  params?: {q?: string; category?: string},
): Promise<Note[]> {
  const search = new URLSearchParams();
  if (params?.q && params.q.trim()) {
    search.set('q', params.q.trim());
  }
  if (params?.category && params.category !== 'All') {
    search.set('category', params.category);
  }
  const qs = search.toString();
  const data = await requestJson<{notes: Note[]}>(
    qs ? `/api/notes?${qs}` : '/api/notes',
    {},
    token,
  );
  return data.notes;
}

export async function createNote(
  token: string,
  input: {
    title: string;
    content: string;
    category: NoteCategory;
    tags: string[];
    pinned: boolean;
  },
): Promise<Note> {
  const data = await requestJson<{note: Note}>(
    '/api/notes',
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
    token,
  );
  return data.note;
}

export async function updateNote(
  token: string,
  noteId: number,
  input: Partial<{
    title: string;
    content: string;
    category: NoteCategory;
    tags: string[];
    pinned: boolean;
  }>,
): Promise<Note> {
  const data = await requestJson<{note: Note}>(
    `/api/notes/${noteId}`,
    {
      method: 'PUT',
      body: JSON.stringify(input),
    },
    token,
  );
  return data.note;
}

export async function deleteNote(token: string, noteId: number): Promise<void> {
  await requestJson<{deleted: boolean; id: number}>(
    `/api/notes/${noteId}`,
    {
      method: 'DELETE',
    },
    token,
  );
}
