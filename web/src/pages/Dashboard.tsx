import {
  AlertTriangle,
  FlaskConical,
  Radio,
  RefreshCw,
  ShieldAlert,
  WifiOff,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type {
  CommentDto,
  CommentStatus,
  EngineStateDto,
  EventDto,
  ReelDto,
  SettingsDto,
} from '../../../src/shared/types.js';
import { api, formatError } from '../api.js';
import { ActivityFeed } from '../components/dashboard/ActivityFeed.js';
import { ConnectionHealth } from '../components/dashboard/ConnectionHealth.js';
import { CountsRow } from '../components/dashboard/CountsRow.js';
import { SendQueue } from '../components/dashboard/SendQueue.js';
import { StatusPanel } from '../components/dashboard/StatusPanel.js';
import { Button, ConfirmDialog, PageHeader, toastError, toastSuccess } from '../components/index.js';
import { explainError, formatFullDateTime } from '../plainText.js';
import { getReelCaptionById } from '../format.js';
import { syncFromInstagram } from '../syncNow.js';
import { useRefreshOnResume } from '../useRefreshOnResume.js';

const DATA_POLL_MS = 5_000;
const TICK_MS = 1_000;
const EXPIRING_SOON_MS = 7 * 24 * 60 * 60 * 1000;

interface DashboardPageProps {
  readonly engineState: EngineStateDto | null;
  readonly stateError: string | null;
  readonly onEngineStateChange: (next: EngineStateDto) => void;
  readonly onRefreshState: () => Promise<void>;
  readonly onNavigate: (
    route: 'rules' | 'review' | 'comments' | 'settings',
    options?: { statusFilter?: CommentStatus },
  ) => void;
}

function formatPaceSummary(settings: SettingsDto | null, multiplier: number): string {
  if (!settings) {
    return `${multiplier.toFixed(2)}× pace`;
  }
  const min = Math.round(settings.gap_min * multiplier);
  const max = Math.min(Math.round(settings.gap_max * multiplier), settings.gap_max_cap);
  return `${String(min)}–${String(max)}s between replies`;
}

export function DashboardPage({
  engineState,
  stateError,
  onEngineStateChange,
  onRefreshState,
  onNavigate,
}: DashboardPageProps) {
  const [events, setEvents] = useState<EventDto[] | null>(null);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [sending, setSending] = useState<CommentDto[] | null>(null);
  const [queued, setQueued] = useState<CommentDto[] | null>(null);
  const [totalQueued, setTotalQueued] = useState(0);
  const [reels, setReels] = useState<ReelDto[]>([]);
  const [settings, setSettings] = useState<SettingsDto | null>(null);
  const [busyAction, setBusyAction] = useState<'start' | 'stop' | 'resume' | null>(null);
  const [confirmLiveOpen, setConfirmLiveOpen] = useState(false);
  const [confirmResumeOpen, setConfirmResumeOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadDashboardData = useCallback(async () => {
    try {
      const [eventItems, sendingList, queuedList, reelList, settingsData] = await Promise.all([
        api.getEvents({ limit: 15 }),
        api.getComments({ status: 'sending', limit: 3 }),
        // Backend orders newest-first, so fetch up to 100 and sort oldest-first to mirror send order.
        api.getComments({ status: 'queued', limit: 100 }),
        api.getReels(),
        api.getSettings(),
      ]);

      const oldestFirst = [...queuedList.items].sort(
        (a, b) => new Date(a.commentedAt).getTime() - new Date(b.commentedAt).getTime(),
      );

      setEvents(eventItems);
      setEventsError(null);
      setSending([...sendingList.items]);
      setQueued(oldestFirst);
      setTotalQueued(queuedList.total);
      setReels(reelList);
      setSettings(settingsData);
    } catch (error) {
      setEventsError(formatError(error));
    }
  }, []);

  useEffect(() => {
    void loadDashboardData();
    const timer = window.setInterval(() => {
      void loadDashboardData();
    }, DATA_POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [loadDashboardData]);
  useRefreshOnResume(loadDashboardData);

  // Tick countdowns and relative timestamps every second locally without extra API requests.
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, TICK_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const performAction = async (action: 'start' | 'stop' | 'resume') => {
    setBusyAction(action);
    try {
      const next =
        action === 'start'
          ? await api.startEngine()
          : action === 'stop'
            ? await api.stopEngine()
            : await api.resumeEngine();
      onEngineStateChange(next);
      setConfirmLiveOpen(false);
      setConfirmResumeOpen(false);

      if (action === 'start') {
        toastSuccess(next.dryRun ? 'Test run started' : 'Engine started');
      } else if (action === 'stop') {
        toastSuccess('Engine stopped');
      } else {
        toastSuccess('Engine resumed');
      }
      await loadDashboardData();
    } catch (error) {
      const explained = explainError(formatError(error));
      toastError(explained.summary, explained.action);
    } finally {
      setBusyAction(null);
    }
  };

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      await syncFromInstagram();
      await Promise.all([onRefreshState(), loadDashboardData()]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleStartClick = () => {
    if (!engineState) return;
    if (!engineState.dryRun) {
      setConfirmLiveOpen(true);
      return;
    }
    void performAction('start');
  };

  const handleResumeClick = () => {
    if (!engineState) return;
    if (engineState.status === 'blocked') {
      setConfirmResumeOpen(true);
      return;
    }
    void performAction('resume');
  };

  const serverUnreachable = stateError !== null;
  const token = engineState?.token ?? null;
  const tokenExpired = token !== null && !token.isValid;
  const tokenExpiresMs = token?.expiresAt ? new Date(token.expiresAt).getTime() : null;
  const tokenExpiringSoon =
    token !== null &&
    token.isValid &&
    token.expiryKnown &&
    tokenExpiresMs !== null &&
    tokenExpiresMs - nowMs <= EXPIRING_SOON_MS;

  const failedReelIds = engineState?.failedReelIds ?? [];
  const neverSyncedTrackedReels = reels.filter(
    (reel) => reel.tracked && reel.lastSyncedAt === null && !failedReelIds.includes(reel.id),
  );
  const failedReelNames = failedReelIds.map((id) => getReelCaptionById(reels, id));

  return (
    <>
      <PageHeader
        title="Dashboard"
        purpose="See if replies are running, what goes out next, and whether your account is safe."
        actions={
          <Button
            variant="ghost"
            loading={refreshing}
            onClick={() => {
              void handleManualRefresh();
            }}
          >
            <RefreshCw size={14} aria-hidden="true" />
            Sync
          </Button>
        }
      />

      {/* Persistent safety & mode banners */}
      {serverUnreachable ? (
        <div className="banner banner-danger" role="alert">
          <div className="banner-lead">
            <WifiOff size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">Cannot reach the local server</div>
              <div className="banner-detail">
                Make sure the app is still running in your terminal, then click Sync.
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {engineState?.status === 'blocked' ? (
        <div className="banner banner-danger" role="alert">
          <div className="banner-lead">
            <ShieldAlert size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">Replies paused by Instagram restriction</div>
              <div className="banner-detail">
                The engine will never restart automatically after a restriction. Wait until
                Instagram lifts it, then resume manually at a slower pace.
              </div>
            </div>
          </div>
          <Button
            variant="ok"
            size="sm"
            disabled={serverUnreachable || busyAction !== null}
            disabledReason={serverUnreachable ? 'Reconnect to the server first' : undefined}
            onClick={handleResumeClick}
          >
            Resume
          </Button>
        </div>
      ) : null}

      {tokenExpired ? (
        <div className="banner banner-danger" role="alert">
          <div className="banner-lead">
            <ShieldAlert size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">Instagram access expired</div>
              <div className="banner-detail">
                Update your access token in the app settings file (.env), restart the server, and
                resume.
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {tokenExpiringSoon && token.expiresAt ? (
        <div className="banner banner-warn" role="status">
          <div className="banner-lead">
            <AlertTriangle size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">
                Instagram access expires {formatFullDateTime(token.expiresAt)}
              </div>
              <div className="banner-detail">
                Renew your token soon so automatic replies keep working without interruption.
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {engineState?.running && engineState.waitingForConnection ? (
        <div className="banner banner-warn" role="status">
          <div className="banner-lead">
            <WifiOff size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">Waiting for connection</div>
              <div className="banner-detail">
                Instagram could not be reached for the pre-send check. All queued comments remain
                safe and nothing was marked failed — sending will retry automatically with growing
                backoff.
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {failedReelIds.length > 0 ? (
        <div className="banner banner-warn" role="alert">
          <div className="banner-lead">
            <AlertTriangle size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">
                {failedReelIds.length === 1
                  ? '1 reel did not finish syncing'
                  : `${String(failedReelIds.length)} reels did not finish syncing`}
              </div>
              <div className="banner-detail">
                {failedReelNames.slice(0, 3).join(', ')}
                {failedReelNames.length > 3 ? ` and ${String(failedReelNames.length - 3)} more` : ''}
                . The app will retry automatically on the next check.
              </div>
            </div>
          </div>
        </div>
      ) : neverSyncedTrackedReels.length > 0 && engineState?.running ? (
        <div className="banner banner-warn" role="status">
          <div className="banner-lead">
            <AlertTriangle size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">
                {neverSyncedTrackedReels.length === 1
                  ? '1 tracked reel has not been checked yet'
                  : `${String(neverSyncedTrackedReels.length)} tracked reels have not been checked yet`}
              </div>
              <div className="banner-detail">
                It will be checked automatically on the next sync cycle.
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {engineState ? (
        <div
          className={`banner banner-slim ${engineState.dryRun ? 'banner-warn' : 'banner-danger'}`}
          role="status"
        >
          <div className="banner-lead" style={{ alignItems: 'center' }}>
            {engineState.dryRun ? (
              <FlaskConical size={15} className="banner-icon" style={{ marginTop: 0 }} aria-hidden="true" />
            ) : (
              <Radio size={15} className="banner-icon" style={{ marginTop: 0 }} aria-hidden="true" />
            )}
            <span className="banner-title">{engineState.dryRun ? 'DRY RUN' : 'LIVE'}</span>
            <span className="banner-detail" style={{ marginTop: 0 }}>
              {engineState.dryRun
                ? 'Test mode is active. Replies are simulated safely and nothing is posted to Instagram.'
                : 'Real replies are active. Starting posts publicly from your Instagram account.'}
            </span>
          </div>
        </div>
      ) : null}

      {/* 1. Status panel with Start/Stop */}
      <StatusPanel
        engineState={engineState}
        nowMs={nowMs}
        busyAction={busyAction}
        serverUnreachable={serverUnreachable}
        onStartClick={handleStartClick}
        onStopClick={() => {
          void performAction('stop');
        }}
        onResumeClick={handleResumeClick}
      />

      {/* 2. Signature element: Send queue timeline */}
      <SendQueue
        engineState={engineState}
        sending={sending}
        queued={queued}
        totalQueued={totalQueued}
        reels={reels}
        nowMs={nowMs}
        onOpenRules={() => {
          onNavigate('rules');
        }}
      />

      {/* 3. Compact single-row counts */}
      <CountsRow
        engineState={engineState}
        onOpenReview={() => {
          onNavigate('review');
        }}
        onOpenComments={(status) => {
          onNavigate('comments', status ? { statusFilter: status } : undefined);
        }}
      />

      {/* 4. Activity and Connection health */}
      <div className="dashboard-grid">
        <ActivityFeed events={events} error={eventsError} nowMs={nowMs} />
        <ConnectionHealth engineState={engineState} nowMs={nowMs} />
      </div>

      {/* Confirm: Start in LIVE mode */}
      {engineState ? (
        <ConfirmDialog
          open={confirmLiveOpen}
          onOpenChange={setConfirmLiveOpen}
          title="Start sending real replies?"
          description="You are in LIVE mode. Replies will be posted publicly from your Instagram account."
          confirmLabel="Start live"
          confirmVariant="danger"
          loading={busyAction === 'start'}
          onConfirm={() => {
            void performAction('start');
          }}
        >
          <div className="confirm-summary">
            <div>
              <div className="confirm-stat-label">Replies queued</div>
              <div className="confirm-stat-value">{engineState.counts.queued}</div>
            </div>
            <div>
              <div className="confirm-stat-label">Current pace</div>
              <div className="confirm-stat-value">
                {formatPaceSummary(settings, engineState.gapMultiplier)}
              </div>
            </div>
          </div>
        </ConfirmDialog>
      ) : null}

      {/* Confirm: Resume after block */}
      {engineState ? (
        <ConfirmDialog
          open={confirmResumeOpen}
          onOpenChange={setConfirmResumeOpen}
          title="Resume after Instagram restriction?"
          description="Only resume once Instagram has lifted the restriction on your account. Replies will stay slowed down afterward to keep your account safe."
          confirmLabel="Resume safely"
          confirmVariant="ok"
          loading={busyAction === 'resume'}
          onConfirm={() => {
            void performAction('resume');
          }}
        >
          <div className="confirm-summary">
            <div>
              <div className="confirm-stat-label">Slower pace</div>
              <div className="confirm-stat-value">
                {settings ? `${String(settings.block_gap_multiplier)}× gap` : 'Elevated gap'}
              </div>
            </div>
            <div>
              <div className="confirm-stat-label">Lasts for</div>
              <div className="confirm-stat-value">
                {settings ? `${String(settings.block_gap_hours)} hours` : '24 hours'}
              </div>
            </div>
          </div>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
