import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  Loader2,
  LogOut,
  Pencil,
  Pin,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  ApiError,
  createNote,
  deleteNote,
  fetchNotes,
  logoutUser,
  updateNote,
} from '../api.ts';
import {
  NOTE_CATEGORIES,
  type Note,
  type NoteCategory,
  type User,
} from '../types.ts';

interface NotesWorkspaceProps {
  user: User;
  token: string;
  onLogout: () => void;
}

function formatTimestamp(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) {
    return 0;
  }
  return trimmed.split(/\s+/).length;
}

function sanitizeTagInput(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9\-_ ]+/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 32);
}

export function NotesWorkspace({user, token, onLogout}: NotesWorkspaceProps) {
  const [notes, setNotes] = useState<Note[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Composer / Editor state
  const [editingNoteId, setEditingNoteId] = useState<number | null>(null);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [category, setCategory] = useState<NoteCategory>('Personal');
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [pinned, setPinned] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);

  // Search & filter state
  const [searchQuery, setSearchQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState<'All' | NoteCategory>(
    'All',
  );
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [busyNoteId, setBusyNoteId] = useState<number | null>(null);

  const loadUserNotes = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const list = await fetchNotes(token);
      setNotes(list);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onLogout();
        return;
      }
      setLoadError(
        err instanceof ApiError
          ? err.message
          : 'Could not load notes from the server.',
      );
    } finally {
      setLoading(false);
    }
  }, [token, onLogout]);

  useEffect(() => {
    void loadUserNotes();
  }, [loadUserNotes]);

  useEffect(() => {
    if (!saveFeedback) {
      return;
    }
    const timer = window.setTimeout(() => setSaveFeedback(null), 3500);
    return () => window.clearTimeout(timer);
  }, [saveFeedback]);

  const resetComposer = () => {
    setEditingNoteId(null);
    setTitle('');
    setContent('');
    setCategory('Personal');
    setTags([]);
    setTagDraft('');
    setPinned(false);
    setFormError(null);
  };

  const addTagFromDraft = (rawValue?: string) => {
    const raw = rawValue ?? tagDraft;
    const parts = raw
      .split(',')
      .map(sanitizeTagInput)
      .filter(Boolean);
    if (parts.length === 0) {
      setTagDraft('');
      return;
    }
    setTags((prev) => {
      const next = [...prev];
      for (const tag of parts) {
        if (!next.includes(tag) && next.length < 10) {
          next.push(tag);
        }
      }
      return next;
    });
    setTagDraft('');
  };

  const handleTagKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTagFromDraft();
    } else if (e.key === 'Backspace' && !tagDraft && tags.length > 0) {
      setTags((prev) => prev.slice(0, -1));
    }
  };

  const removeTag = (tagToRemove: string) => {
    setTags((prev) => prev.filter((t) => t !== tagToRemove));
  };

  const handleSaveSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    setFormError(null);
    setSaveFeedback(null);

    const trimmedTitle = title.trim();
    const trimmedContent = content.trim();

    if (!trimmedTitle) {
      setFormError('Please enter a title for your note.');
      return;
    }
    if (!trimmedContent) {
      setFormError('Please write some content before saving.');
      return;
    }

    // Include any pending tag typed into the tag input before clicking Save
    let finalTags = [...tags];
    if (tagDraft.trim()) {
      const pending = tagDraft
        .split(',')
        .map(sanitizeTagInput)
        .filter(Boolean);
      for (const t of pending) {
        if (!finalTags.includes(t) && finalTags.length < 10) {
          finalTags.push(t);
        }
      }
    }

    setSaving(true);
    try {
      if (editingNoteId !== null) {
        const updated = await updateNote(token, editingNoteId, {
          title: trimmedTitle,
          content: trimmedContent,
          category,
          tags: finalTags,
          pinned,
        });
        setNotes((prev) => {
          const replaced = prev.map((n) => (n.id === updated.id ? updated : n));
          return [...replaced].sort((a, b) => {
            if (a.pinned !== b.pinned) {
              return a.pinned ? -1 : 1;
            }
            return b.updatedAt.localeCompare(a.updatedAt);
          });
        });
        resetComposer();
        setSaveFeedback(`Updated "${updated.title}"`);
      } else {
        const created = await createNote(token, {
          title: trimmedTitle,
          content: trimmedContent,
          category,
          tags: finalTags,
          pinned,
        });
        setNotes((prev) => {
          const next = [created, ...prev];
          return next.sort((a, b) => {
            if (a.pinned !== b.pinned) {
              return a.pinned ? -1 : 1;
            }
            return b.updatedAt.localeCompare(a.updatedAt);
          });
        });
        resetComposer();
        setSaveFeedback(`Saved "${created.title}"`);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onLogout();
        return;
      }
      setFormError(
        err instanceof ApiError
          ? err.message
          : 'Failed to save note to the server.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSaveSubmit();
    }
  };

  const startEditing = (note: Note) => {
    setEditingNoteId(note.id);
    setTitle(note.title);
    setContent(note.content);
    setCategory(note.category);
    setTags(note.tags);
    setTagDraft('');
    setPinned(note.pinned);
    setFormError(null);
    setSaveFeedback(null);
  };

  const handleTogglePin = async (note: Note) => {
    setBusyNoteId(note.id);
    try {
      const updated = await updateNote(token, note.id, {pinned: !note.pinned});
      setNotes((prev) => {
        const replaced = prev.map((n) => (n.id === updated.id ? updated : n));
        return [...replaced].sort((a, b) => {
          if (a.pinned !== b.pinned) {
            return a.pinned ? -1 : 1;
          }
          return b.updatedAt.localeCompare(a.updatedAt);
        });
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onLogout();
      } else {
        setLoadError(
          err instanceof ApiError ? err.message : 'Unable to update pin state.',
        );
      }
    } finally {
      setBusyNoteId(null);
    }
  };

  const handleDelete = async (noteId: number) => {
    setBusyNoteId(noteId);
    try {
      await deleteNote(token, noteId);
      setNotes((prev) => prev.filter((n) => n.id !== noteId));
      setConfirmDeleteId(null);
      if (editingNoteId === noteId) {
        resetComposer();
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onLogout();
      } else {
        setLoadError(
          err instanceof ApiError ? err.message : 'Unable to delete note.',
        );
      }
    } finally {
      setBusyNoteId(null);
    }
  };

  const handleSignOut = async () => {
    try {
      await logoutUser(token);
    } catch {
      // Clear local session regardless of network outcome
    }
    onLogout();
  };

  // All distinct tags used by the user's notes (for quick suggestions)
  const knownTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of notes) {
      for (const tag of note.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([name]) => name);
  }, [notes]);

  // Filter displayed notes by category AND search bar (title or tag)
  const filteredNotes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase().replace(/^#+/, '');
    return notes.filter((note) => {
      if (activeCategory !== 'All' && note.category !== activeCategory) {
        return false;
      }
      if (!q) {
        return true;
      }
      const titleMatch = note.title.toLowerCase().includes(q);
      const tagMatch = note.tags.some((t) => t.toLowerCase().includes(q));
      return titleMatch || tagMatch;
    });
  }, [notes, activeCategory, searchQuery]);

  const pinnedCount = useMemo(
    () => filteredNotes.filter((n) => n.pinned).length,
    [filteredNotes],
  );

  const wordCount = countWords(content);

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
      {/* Three-Zone Top Bar Contract */}
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveCategory('All');
              setSearchQuery('');
            }}
            className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            Folio
          </a>

          <nav
            aria-label="Category filter"
            className="hidden md:flex items-center gap-6 text-sm font-medium"
          >
            {(['All', ...NOTE_CATEGORIES] as const).map((cat) => {
              const isActive = activeCategory === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setActiveCategory(cat)}
                  className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 cursor-pointer ${
                    isActive
                      ? 'text-slate-900 border-blue-600'
                      : 'text-slate-500 border-transparent hover:text-slate-900'
                  }`}
                >
                  {cat === 'All' ? 'All Notes' : cat}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-4 shrink-0">
            <span
              className="hidden sm:inline-block text-sm text-slate-600 truncate max-w-[200px]"
              title={user.email}
            >
              {user.name}
            </span>
            <button
              type="button"
              onClick={handleSignOut}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 hover:text-slate-900 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-6xl mx-auto px-6 py-8">
        {/* Mobile category bar */}
        <div className="flex md:hidden items-center gap-1 p-1 bg-slate-100 rounded-lg mb-6 overflow-x-auto">
          {(['All', ...NOTE_CATEGORIES] as const).map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setActiveCategory(cat)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeCategory === cat
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {cat === 'All' ? 'All Notes' : cat}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          {/* Left Column: Quick Note Composer */}
          <section
            aria-label={editingNoteId !== null ? 'Edit note' : 'Write a note'}
            className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6"
          >
            <div className="flex items-center justify-between gap-4 mb-5">
              <div>
                <h1 className="font-display text-lg font-semibold text-slate-900">
                  {editingNoteId !== null ? 'Edit Note' : 'New Note'}
                </h1>
                <p className="text-xs text-slate-500 mt-0.5">
                  {editingNoteId !== null
                    ? 'Update your note and save changes to the database.'
                    : 'Write a quick note, assign a category, and add tags.'}
                </p>
              </div>
              {editingNoteId !== null && (
                <button
                  type="button"
                  onClick={resetComposer}
                  className="text-xs font-medium text-slate-500 hover:text-slate-900 underline underline-offset-4 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Cancel Edit
                </button>
              )}
            </div>

            {formError && (
              <div
                role="alert"
                className="mb-4 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
              >
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                <span>{formError}</span>
              </div>
            )}

            {saveFeedback && (
              <div
                role="status"
                className="mb-4 flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800"
              >
                <Check className="w-4 h-4 shrink-0" />
                <span className="truncate">{saveFeedback}</span>
              </div>
            )}

            <form onSubmit={handleSaveSubmit} className="space-y-4">
              <div>
                <label
                  htmlFor="note-title"
                  className="block text-sm font-medium text-slate-700 mb-1.5"
                >
                  Title
                </label>
                <input
                  id="note-title"
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Meeting takeaways, architecture sketch, book quote..."
                  maxLength={160}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                />
              </div>

              <div>
                <span className="block text-sm font-medium text-slate-700 mb-1.5">
                  Category
                </span>
                <div
                  className="grid grid-cols-4 gap-1 p-1 bg-slate-100 rounded-lg"
                  role="radiogroup"
                  aria-label="Note category"
                >
                  {NOTE_CATEGORIES.map((cat) => {
                    const selected = category === cat;
                    return (
                      <button
                        key={cat}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setCategory(cat)}
                        className={`py-1.5 px-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          selected
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {cat}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label
                  htmlFor="note-tags"
                  className="block text-sm font-medium text-slate-700 mb-1.5"
                >
                  Tags
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="note-tags"
                    type="text"
                    value={tagDraft}
                    onChange={(e) => setTagDraft(e.target.value)}
                    onKeyDown={handleTagKeyDown}
                    placeholder="Add tag and press Enter (e.g. sprint, api)"
                    maxLength={40}
                    className="flex-1 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                  />
                  <button
                    type="button"
                    onClick={() => addTagFromDraft()}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add</span>
                  </button>
                </div>

                {tags.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono text-slate-700">
                    {tags.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1"
                      >
                        <span>#{tag}</span>
                        <button
                          type="button"
                          onClick={() => removeTag(tag)}
                          aria-label={`Remove tag ${tag}`}
                          className="text-slate-400 hover:text-red-600 p-0.5 rounded cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {knownTags.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500">
                    <span>Existing tags:</span>
                    {knownTags
                      .filter((t) => !tags.includes(t))
                      .slice(0, 5)
                      .map((suggested) => (
                        <button
                          key={suggested}
                          type="button"
                          onClick={() => addTagFromDraft(suggested)}
                          className="font-mono text-slate-600 hover:text-blue-600 underline underline-offset-2 cursor-pointer"
                        >
                          +{suggested}
                        </button>
                      ))}
                  </div>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="note-content"
                    className="block text-sm font-medium text-slate-700"
                  >
                    Note
                  </label>
                  <span className="font-mono text-xs text-slate-400 tabular-nums">
                    {wordCount} {wordCount === 1 ? 'word' : 'words'}
                  </span>
                </div>
                <textarea
                  id="note-content"
                  rows={7}
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  placeholder="Write your note here... (Ctrl/Cmd + Enter to save)"
                  maxLength={20000}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 leading-relaxed resize-y focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                />
              </div>

              <div className="flex items-center justify-between gap-4 pt-1">
                <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={pinned}
                    onChange={(e) => setPinned(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  <span>Pin to top</span>
                </label>

                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {saving ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <span>
                      {editingNoteId !== null ? 'Update Note' : 'Save Note'}
                    </span>
                  )}
                </button>
              </div>
            </form>
          </section>

          {/* Right Column: Search & Saved Notes List */}
          <section
            aria-label="Saved notes"
            className="lg:col-span-7 space-y-5"
          >
            <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
              <div className="relative">
                <label htmlFor="notes-search" className="sr-only">
                  Search notes by title or tag
                </label>
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="notes-search"
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search notes by title or tag..."
                  className="w-full rounded-lg border border-slate-300 bg-white pl-10 pr-10 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Clear search"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 rounded cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500">
                <div className="flex items-center gap-2 font-mono tabular-nums">
                  <span>
                    {filteredNotes.length}{' '}
                    {filteredNotes.length === 1 ? 'note' : 'notes'}
                  </span>
                  {pinnedCount > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{pinnedCount} pinned</span>
                    </>
                  )}
                  {activeCategory !== 'All' && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Category: {activeCategory}</span>
                    </>
                  )}
                </div>

                {(searchQuery || activeCategory !== 'All') && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setActiveCategory('All');
                    }}
                    className="text-blue-600 hover:text-blue-700 font-medium cursor-pointer"
                  >
                    Clear filters
                  </button>
                )}
              </div>
            </div>

            {loadError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
              >
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{loadError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void loadUserNotes()}
                  className="text-xs font-semibold underline underline-offset-2 whitespace-nowrap cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}

            {loading ? (
              <div className="space-y-4" aria-label="Loading notes">
                {[1, 2, 3].map((item) => (
                  <div
                    key={item}
                    className="bg-white border border-slate-200 rounded-xl p-5 animate-pulse space-y-3"
                  >
                    <div className="h-5 w-1/3 bg-slate-200 rounded" />
                    <div className="h-3 w-1/2 bg-slate-100 rounded" />
                    <div className="h-12 w-full bg-slate-100 rounded" />
                  </div>
                ))}
              </div>
            ) : filteredNotes.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-xl p-10 text-center">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  {notes.length === 0
                    ? 'No saved notes yet'
                    : 'No matching notes'}
                </h2>
                <p className="mt-1.5 text-sm text-slate-500 max-w-md mx-auto">
                  {notes.length === 0
                    ? 'Write your first note in the editor on the left and click Save Note to store it in your personal database.'
                    : 'No notes matched your current title, tag, or category filter.'}
                </p>
                {notes.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setActiveCategory('All');
                    }}
                    className="mt-4 inline-flex items-center rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    Show All Notes
                  </button>
                )}
              </div>
            ) : (
              <ul className="space-y-4">
                {filteredNotes.map((note) => {
                  const isEditing = editingNoteId === note.id;
                  const isBusy = busyNoteId === note.id;
                  const isConfirmingDelete = confirmDeleteId === note.id;

                  return (
                    <li
                      key={note.id}
                      className={`bg-white border rounded-xl p-5 transition-colors ${
                        isEditing
                          ? 'border-blue-600 ring-1 ring-blue-600'
                          : 'border-slate-200'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-4">
                        <div className="min-w-0">
                          <h2 className="font-display text-base font-semibold text-slate-900 break-words">
                            {note.title}
                          </h2>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                            <button
                              type="button"
                              onClick={() => setActiveCategory(note.category)}
                              className="font-medium text-slate-700 hover:text-blue-600 cursor-pointer"
                            >
                              {note.category}
                            </button>
                            {note.pinned && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-medium text-blue-600">
                                  Pinned
                                </span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {formatTimestamp(note.updatedAt)}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleTogglePin(note)}
                            aria-label={
                              note.pinned ? 'Unpin note' : 'Pin note'
                            }
                            title={note.pinned ? 'Unpin' : 'Pin to top'}
                            className={`p-2 rounded-lg transition-colors cursor-pointer ${
                              note.pinned
                                ? 'text-blue-600 bg-blue-50 hover:bg-blue-100'
                                : 'text-slate-400 hover:text-slate-700 hover:bg-slate-100'
                            }`}
                          >
                            <Pin className="w-4 h-4" />
                          </button>

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => startEditing(note)}
                            aria-label={`Edit ${note.title}`}
                            title="Edit note"
                            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
                          >
                            <Pencil className="w-4 h-4" />
                          </button>

                          {!isConfirmingDelete ? (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(note.id)}
                              aria-label={`Delete ${note.title}`}
                              title="Delete note"
                              className="p-2 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          ) : (
                            <div className="flex items-center gap-1 ml-1">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleDelete(note.id)}
                                className="px-2.5 py-1 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700 transition-colors whitespace-nowrap cursor-pointer"
                              >
                                Delete
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => setConfirmDeleteId(null)}
                                className="px-2 py-1 rounded-md border border-slate-200 text-slate-600 text-xs font-medium hover:bg-slate-50 transition-colors whitespace-nowrap cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          )}
                        </div>
                      </div>

                      <p className="mt-3 text-sm text-slate-700 leading-relaxed whitespace-pre-wrap break-words">
                        {note.content}
                      </p>

                      {note.tags.length > 0 && (
                        <div className="mt-3 pt-3 border-t border-slate-100 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono text-slate-500">
                          {note.tags.map((tag) => (
                            <button
                              key={tag}
                              type="button"
                              onClick={() => setSearchQuery(tag)}
                              className="hover:text-blue-600 transition-colors cursor-pointer"
                              title={`Filter notes by tag #${tag}`}
                            >
                              #{tag}
                            </button>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
