import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FlaskConical,
  LayoutDashboard,
  LogOut,
  MessageSquareWarning,
  MessagesSquare,
  Radio,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  WifiOff,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  COMMENT_STATUSES,
  type CommentStatus,
  type EngineStateDto,
} from '../../src/shared/types.js';
import { api, formatError } from './api.js';
import { AppToaster, Badge, ConfirmDialog, Tooltip, TooltipProvider } from './components/index.js';
import { sendDesktopNotification } from './notifications.js';
import { CommentsPage } from './pages/Comments.js';
import { DashboardPage } from './pages/Dashboard.js';
import { ReviewPage } from './pages/Review.js';
import { RulesPage } from './pages/Rules.js';
import { SettingsPage } from './pages/Settings.js';
import { useRefreshOnResume } from './useRefreshOnResume.js';

type Route = 'dashboard' | 'rules' | 'review' | 'comments' | 'settings';

const NAV_ITEMS: ReadonlyArray<{ id: Route; label: string; hash: string; icon: ReactNode }> = [
  { id: 'dashboard', label: 'Dashboard', hash: '#/', icon: <LayoutDashboard size={18} /> },
  { id: 'rules', label: 'Rules', hash: '#/rules', icon: <SlidersHorizontal size={18} /> },
  { id: 'review', label: 'Review', hash: '#/review', icon: <MessageSquareWarning size={18} /> },
  { id: 'comments', label: 'Comments', hash: '#/comments', icon: <MessagesSquare size={18} /> },
  { id: 'settings', label: 'Settings', hash: '#/settings', icon: <Settings size={18} /> },
];

const STATE_POLL_MS = 5_000;

interface ParsedHash {
  readonly route: Route;
  readonly commentsStatus: CommentStatus | '';
}

function parseHashRoute(hash: string): ParsedHash {
  const cleanHash = hash || '#/';
  const queryIdx = cleanHash.indexOf('?');
  const pathPart = queryIdx >= 0 ? cleanHash.slice(0, queryIdx) : cleanHash;
  const queryPart = queryIdx >= 0 ? cleanHash.slice(queryIdx + 1) : '';

  let commentsStatus: CommentStatus | '' = '';
  if (pathPart === '#/comments' && queryPart.length > 0) {
    const rawStatus = new URLSearchParams(queryPart).get('status');
    if (rawStatus && (COMMENT_STATUSES as readonly string[]).includes(rawStatus)) {
      commentsStatus = rawStatus as CommentStatus;
    }
  }

  switch (pathPart) {
    case '#/rules':
      return { route: 'rules', commentsStatus: '' };
    case '#/review':
      return { route: 'review', commentsStatus: '' };
    case '#/comments':
      return { route: 'comments', commentsStatus };
    case '#/settings':
      return { route: 'settings', commentsStatus: '' };
    default:
      return { route: 'dashboard', commentsStatus: '' };
  }
}

function renderSidebarEngineStatus(engineState: EngineStateDto | null) {
  if (!engineState) {
    return (
      <>
        <Clock size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} aria-hidden="true" />
        <span className="sidebar-engine-text">Connecting…</span>
      </>
    );
  }
  switch (engineState.status) {
    case 'running':
      return (
        <>
          <CheckCircle2 size={14} style={{ color: 'var(--ok)', flexShrink: 0 }} aria-hidden="true" />
          <span className="sidebar-engine-text">Running</span>
        </>
      );
    case 'cooldown':
      return (
        <>
          <Clock size={14} style={{ color: 'var(--warn)', flexShrink: 0 }} aria-hidden="true" />
          <span className="sidebar-engine-text">Cooling down</span>
        </>
      );
    case 'paused':
      return (
        <>
          <AlertTriangle size={14} style={{ color: 'var(--warn)', flexShrink: 0 }} aria-hidden="true" />
          <span className="sidebar-engine-text">Needs attention</span>
        </>
      );
    case 'blocked':
      return (
        <>
          <ShieldAlert size={14} style={{ color: 'var(--danger)', flexShrink: 0 }} aria-hidden="true" />
          <span className="sidebar-engine-text">Blocked</span>
        </>
      );
    case 'stopped':
      return (
        <>
          <Square size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} aria-hidden="true" />
          <span className="sidebar-engine-text">Stopped</span>
        </>
      );
  }
}

export function App({ onLogout }: { readonly onLogout?: (() => void) | undefined }) {
  const initialHash = parseHashRoute(window.location.hash);
  const [route, setRoute] = useState<Route>(initialHash.route);
  const [commentsStatusFilter, setCommentsStatusFilter] = useState<CommentStatus | ''>(
    initialHash.commentsStatus,
  );
  const [engineState, setEngineState] = useState<EngineStateDto | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [pendingNav, setPendingNav] = useState<{
    route: Route;
    statusFilter?: CommentStatus;
  } | null>(null);

  const prevStatusRef = useRef<EngineStateDto['status'] | null>(null);
  const prevTokenValidRef = useRef<boolean | null>(null);
  const settingsDirtyRef = useRef(false);
  settingsDirtyRef.current = settingsDirty;

  const refreshEngineState = useCallback(async () => {
    try {
      const next = await api.getEngineState();

      // Fire desktop notifications only on transitions into blocked or invalid access.
      if (prevStatusRef.current !== null && prevStatusRef.current !== 'blocked' && next.status === 'blocked') {
        void sendDesktopNotification(
          'Reply Studio — Replies paused',
          'Instagram restricted replies on your account. Open Reply Studio to check status before resuming.',
        );
      }
      const nextTokenValid = next.token?.isValid ?? null;
      if (prevTokenValidRef.current !== false && nextTokenValid === false) {
        void sendDesktopNotification(
          'Reply Studio — Instagram access expired',
          'Your Instagram access token is no longer valid. Update it in .env and restart the server.',
        );
      }
      prevStatusRef.current = next.status;
      prevTokenValidRef.current = nextTokenValid;

      setEngineState(next);
      setStateError(null);
    } catch (error) {
      setStateError(formatError(error));
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseHashRoute(window.location.hash);
      if (settingsDirtyRef.current && parsed.route !== 'settings') {
        // Restore Settings hash and ask before discarding unsaved edits.
        window.history.replaceState(null, '', '#/settings');
        setPendingNav({
          route: parsed.route,
          ...(parsed.commentsStatus ? { statusFilter: parsed.commentsStatus } : {}),
        });
        return;
      }
      setRoute(parsed.route);
      if (parsed.route === 'comments') {
        setCommentsStatusFilter(parsed.commentsStatus);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
    };
  }, []);

  useEffect(() => {
    void refreshEngineState();
    const timer = window.setInterval(() => {
      void refreshEngineState();
    }, STATE_POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [refreshEngineState]);
  useRefreshOnResume(refreshEngineState);

  const navigate = (
    target: Route,
    options?: { statusFilter?: CommentStatus; force?: boolean },
  ) => {
    const force = options?.force ?? false;
    if (!force && settingsDirty && route === 'settings' && target !== 'settings') {
      setPendingNav({
        route: target,
        ...(options?.statusFilter ? { statusFilter: options.statusFilter } : {}),
      });
      return;
    }
    const item = NAV_ITEMS.find((entry) => entry.id === target);
    if (item) {
      const status = target === 'comments' ? (options?.statusFilter ?? '') : '';
      const nextHash =
        target === 'comments' && status ? `${item.hash}?status=${encodeURIComponent(status)}` : item.hash;
      window.location.hash = nextHash;
      setRoute(target);
      if (target === 'comments') {
        setCommentsStatusFilter(status);
      }
    }
  };

  const reviewCount = engineState?.counts.needsReview ?? 0;

  const modeBadge = engineState ? (
    <div className="sidebar-mode-compact">
      <Badge
        tone={engineState.dryRun ? 'warn' : 'danger'}
        icon={
          engineState.dryRun ? (
            <FlaskConical size={12} aria-hidden="true" />
          ) : (
            <Radio size={12} aria-hidden="true" />
          )
        }
      >
        <span className="sidebar-mode-label">{engineState.dryRun ? 'DRY RUN' : 'LIVE'}</span>
      </Badge>
    </div>
  ) : (
    <Badge tone="neutral">
      <span className="sidebar-mode-label">Connecting…</span>
    </Badge>
  );

  return (
    <TooltipProvider>
      <div className="app-shell">
        <header className="mobile-bar">
          <span className="sidebar-brand-mark" aria-hidden="true">
            <MessagesSquare size={15} />
          </span>
          <span className="sidebar-brand-name">Reply Studio</span>
          {engineState ? modeBadge : null}
          <span className="mobile-bar-status">
            {stateError ? (
              <>
                <WifiOff size={14} style={{ color: 'var(--danger)' }} aria-hidden="true" />
                <span>Offline</span>
              </>
            ) : (
              renderSidebarEngineStatus(engineState)
            )}
          </span>
          {onLogout ? (
            <button type="button" className="ui-btn ui-btn-ghost mobile-logout" aria-label="Log out" onClick={onLogout}>
              <LogOut size={18} aria-hidden="true" />
            </button>
          ) : null}
        </header>

        <aside className="sidebar">
          <div className="sidebar-brand">
            <div className="sidebar-brand-row">
              <span className="sidebar-brand-mark" aria-hidden="true">
                <MessagesSquare size={15} />
              </span>
              <span className="sidebar-brand-name">Reply Studio</span>
            </div>

            {modeBadge}
          </div>

          <nav className="sidebar-nav" aria-label="Primary navigation">
            {NAV_ITEMS.map((item) => {
              const labelText =
                item.id === 'review' && reviewCount > 0
                  ? `${item.label} (${String(reviewCount)} waiting)`
                  : item.label;
              return (
                <Tooltip key={item.id} content={labelText} side="right">
                  <a
                    href={item.hash}
                    aria-label={labelText}
                    aria-current={route === item.id ? 'page' : undefined}
                    className={`nav-link${route === item.id ? ' active' : ''}`}
                    onClick={(event) => {
                      event.preventDefault();
                      navigate(item.id);
                    }}
                  >
                    <span className="nav-icon" aria-hidden="true">
                      {item.icon}
                    </span>
                    <span className="nav-label">{item.label}</span>
                    {item.id === 'review' && reviewCount > 0 ? (
                      <span className="nav-count" aria-hidden="true">
                        {reviewCount}
                      </span>
                    ) : null}
                  </a>
                </Tooltip>
              );
            })}
          </nav>

          <div className="sidebar-footer">
            <div className="sidebar-engine-status">
              {renderSidebarEngineStatus(engineState)}
            </div>
            <div className="sidebar-engine-meta">
              {stateError ? 'Server unreachable' : 'Live updates on'}
            </div>
            {onLogout ? (
              <button type="button" className="nav-link nav-logout" aria-label="Log out" onClick={onLogout}>
                <span className="nav-icon" aria-hidden="true">
                  <LogOut size={18} />
                </span>
                <span className="nav-label">Log out</span>
              </button>
            ) : null}
          </div>
        </aside>

        <main className="main-area">
          <div className="content-wrap">
            {route === 'dashboard' ? (
              <DashboardPage
                engineState={engineState}
                stateError={stateError}
                onEngineStateChange={setEngineState}
                onRefreshState={refreshEngineState}
                onNavigate={(target, options) => {
                  navigate(target, options);
                }}
              />
            ) : null}
            {route === 'rules' ? (
              <RulesPage
                onChanged={() => {
                  void refreshEngineState();
                }}
              />
            ) : null}
            {route === 'review' ? (
              <ReviewPage
                onChanged={() => {
                  void refreshEngineState();
                }}
                onOpenRules={() => {
                  navigate('rules');
                }}
              />
            ) : null}
            {route === 'comments' ? (
              <CommentsPage
                initialStatusFilter={commentsStatusFilter}
                dryRun={engineState?.dryRun ?? true}
                onStatusFilterChange={(nextStatus) => {
                  setCommentsStatusFilter(nextStatus);
                  const nextHash = nextStatus
                    ? `#/comments?status=${encodeURIComponent(nextStatus)}`
                    : '#/comments';
                  window.history.replaceState(null, '', nextHash);
                }}
                onChanged={() => {
                  void refreshEngineState();
                }}
              />
            ) : null}
            {route === 'settings' ? (
              <SettingsPage onDirtyChange={setSettingsDirty} />
            ) : null}
          </div>
        </main>
      </div>
      <ConfirmDialog
        open={pendingNav !== null}
        onOpenChange={(open) => {
          if (!open) setPendingNav(null);
        }}
        title="Discard unsaved settings?"
        description="You changed some settings without saving. Leaving this page will lose those changes."
        confirmLabel="Discard changes"
        cancelLabel="Stay on Settings"
        confirmVariant="danger"
        onConfirm={() => {
          const target = pendingNav;
          setPendingNav(null);
          setSettingsDirty(false);
          if (target) {
            navigate(target.route, {
              ...(target.statusFilter ? { statusFilter: target.statusFilter } : {}),
              force: true,
            });
          }
        }}
      />
      <AppToaster />
    </TooltipProvider>
  );
}
