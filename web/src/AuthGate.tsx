import { useCallback, useEffect, useState, type SyntheticEvent } from 'react';
import type { SessionDto } from '../../src/shared/types.js';
import { api, AUTH_EXPIRED_EVENT, formatError } from './api.js';
import { App } from './App.js';
import { Button, Input } from './components/index.js';

/** Shows the app only with a valid session, so nothing polls the server while logged out. */
export function AuthGate() {
  const [session, setSession] = useState<SessionDto | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);

  const check = useCallback(async () => {
    setCheckError(null);
    try {
      setSession(await api.getSession());
    } catch (error) {
      setCheckError(formatError(error));
    }
  }, []);

  useEffect(() => {
    void check();
    const onExpired = () => {
      setSession({ required: true, authenticated: false });
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => {
      window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
    };
  }, [check]);

  const logout = useCallback(async () => {
    try {
      setSession(await api.logout());
    } catch (error) {
      // The cookie is still set, so say so instead of pretending to be logged out.
      window.alert(`Could not log out. ${formatError(error)}`);
    }
  }, []);

  if (session === null) {
    return (
      <main className="login-screen">
        <div className="login-card">
          {checkError ? (
            <>
              <h1>Can’t reach the server</h1>
              <p>{checkError}</p>
              <Button variant="primary" onClick={() => void check()}>
                Try again
              </Button>
            </>
          ) : (
            <p>Connecting…</p>
          )}
        </div>
      </main>
    );
  }

  if (!session.authenticated) {
    return <LoginForm onLoggedIn={setSession} />;
  }

  return <App onLogout={session.required ? () => void logout() : undefined} />;
}

function LoginForm({ onLoggedIn }: { readonly onLoggedIn: (session: SessionDto) => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onLoggedIn(await api.login(password));
    } catch (failure) {
      setError(formatError(failure));
      setBusy(false);
    }
  };

  return (
    <main className="login-screen">
      <form className="login-card" onSubmit={(event) => void submit(event)}>
        <h1>Reply Studio</h1>
        <Input
          type="password"
          label="Password"
          autoComplete="current-password"
          autoFocus
          required
          value={password}
          error={error ?? undefined}
          onChange={(event) => {
            setPassword(event.target.value);
          }}
        />
        <Button type="submit" variant="primary" loading={busy} disabled={password.length === 0}>
          Log in
        </Button>
      </form>
    </main>
  );
}
