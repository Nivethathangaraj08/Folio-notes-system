import {useEffect, useState} from 'react';
import {Loader2} from 'lucide-react';
import {getAuthStatus} from './api.ts';
import {AuthPage} from './components/AuthPage.tsx';
import {NotesWorkspace} from './components/NotesWorkspace.tsx';
import type {AuthResponse, User} from './types.ts';

export default function App() {
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [hasExistingUsers, setHasExistingUsers] = useState<boolean>(true);
  const [initializing, setInitializing] = useState<boolean>(true);

  useEffect(() => {
    let cancelled = false;
    getAuthStatus()
      .then((res) => {
        if (!cancelled) {
          setHasExistingUsers(res.hasUsers);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHasExistingUsers(true);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setInitializing(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleAuthenticated = (auth: AuthResponse) => {
    setToken(auth.token);
    setUser(auth.user);
    setHasExistingUsers(true);
  };

  const handleLogout = () => {
    setToken(null);
    setUser(null);
  };

  if (initializing) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center">
        <div className="flex items-center gap-2.5 text-sm text-slate-600">
          <Loader2 className="w-4 h-4 animate-spin text-blue-600" />
          <span>Loading Folio...</span>
        </div>
      </div>
    );
  }

  if (!token || !user) {
    return (
      <AuthPage
        initialMode={hasExistingUsers ? 'login' : 'register'}
        hasExistingUsers={hasExistingUsers}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  return (
    <NotesWorkspace
      user={user}
      token={token}
      onLogout={handleLogout}
    />
  );
}
