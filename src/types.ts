export const NOTE_CATEGORIES = ['Personal', 'Work', 'Ideas', 'Reading'] as const;

export type NoteCategory = (typeof NOTE_CATEGORIES)[number];

export interface User {
  id: number;
  name: string;
  email: string;
  createdAt: string;
}

export interface Note {
  id: number;
  title: string;
  content: string;
  category: NoteCategory;
  pinned: boolean;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AuthResponse {
  token: string;
  user: User;
}

export type AuthMode = 'login' | 'register';
