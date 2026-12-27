import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { engineState, events } from '../db/schema.js';
import type { InstagramClient } from '../instagram/client.js';
import {
  InstagramActionBlockError,
  InstagramApiError,
  InstagramRateLimitError,
  InstagramTokenError,
} from '../instagram/errors.js';
import { checkToken, type TokenInfo } from '../instagram/token.js';
import {
  applyActionBlock,
  applyFailurePause,
  applyManualResume,
  applyRateLimitCooldown,
  applyTokenPause,
  computeNextGapMs,
  computeTempRetryBackoffMs,
  getEngineState,
  loadEngineSettings,
  MAX_CONSECUTIVE_CHECK_API_FAILURES,
  MAX_CONSECUTIVE_SEND_FAILURES,
  type EngineStateRow,
} from './cooldown.js';
import {
  acquireEngineLock,
  LOCK_HEARTBEAT_MS,
  LOCK_RETRY_MS,
  releaseEngineLock,
} from './lock.js';
import {
  dispatchNextComment,
  matchPendingComments,
  rematchUnmatchedComments,
  resolveSendingComments,
  sendManualReply as runSendManualReply,
  type CheckBackoffMap,
  type ManualReplyResult,
  type MatchBatchResult,
} from './dispatcher.js';
import { ALREADY_REPLIED_REASON, type SyncResultDto } from '../shared/types.js';
import { createPollerState, runPollCycle } from './poller.js';

const DEFAULT_IDLE_CHECK_MS = 5_000;
const DEFAULT_UNCERTAIN_RETRY_MS = 60_000;
const MS_PER_MINUTE = 60_000;

export type SleepFn = (ms: number, signal: AbortSignal) => Promise<void>;

export interface EngineOptions {
  readonly db: Db;
  readonly client: InstagramClient;
  readonly igUserId: string;
  readonly ownUsername: string;
  readonly dryRun: boolean;
  readonly now?: () => Date;
  readonly random?: () => number;
  readonly sleep?: SleepFn;
  readonly idleCheckMs?: number;
  readonly uncertainRetryMs?: number;
}

export interface EngineStatus {
  readonly running: boolean;
  readonly dryRun: boolean;
  readonly state: EngineStateRow;
  readonly tokenInfo: TokenInfo | null;
  readonly nextReplyAt: Date | null;
  readonly failedReelIds: readonly string[];
  readonly waitingForConnection: boolean;
}

/** Sync was refused because Instagram has told the account to back off. */
export class SyncUnavailableError extends Error {}

export interface Engine {
  /** Fetches comments and manual replies from Instagram. Never sends anything. */
  syncNow(): Promise<SyncResultDto>;
  start(): Promise<EngineStatus>;
  stop(): Promise<EngineStatus>;
  /** Stops for a server restart: remembers that the user wants the engine running. */
  shutdown(): Promise<void>;
  /** Starts again after a restart, only if it was running and nothing is holding it. */
  autoResume(): Promise<void>;
  resume(): Promise<EngineStatus>;
  getStatus(): EngineStatus;
  isRunning(): boolean;
  rematchUnmatched(): MatchBatchResult;
  sendManualReply(params: { commentId: string; text: string }): Promise<ManualReplyResult>;
}

export function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function logEvent(db: Db, level: 'info' | 'warn' | 'error', message: string, at: Date): void {
  db.insert(events).values({ level, message, at }).run();
}

export function createEngine(options: EngineOptions): Engine {
  const {
    db,
    client,
    igUserId,
    ownUsername,
    dryRun,
    now = () => new Date(),
    random = Math.random,
    sleep = defaultSleep,
    idleCheckMs = DEFAULT_IDLE_CHECK_MS,
    uncertainRetryMs = DEFAULT_UNCERTAIN_RETRY_MS,
  } = options;

  const lockOwner = randomUUID();
  let loopPromise: Promise<void> | null = null;
  let abortController: AbortController | null = null;
  let tokenInfo: TokenInfo | null = null;
  let tokenExpiryUnavailableLogged = false;
  let nextSendAt: number | null = null;
  let consecutiveSendFailures = 0;
  let connectionOutageHits = 0;
  let waitingForConnection = false;
  const consecutiveCheckApiFailedComments = new Set<string>();
  const checkBackoffMap: CheckBackoffMap = new Map();
  let activePollerState: ReturnType<typeof createPollerState> | null = null;

  function clearConnectionWait(): void {
    waitingForConnection = false;
    connectionOutageHits = 0;
  }

  // After a restart the database can still say `running` although nothing is running here.
  function visibleState(): ReturnType<typeof getEngineState> {
    const state = getEngineState(db);
    return state.status === 'running' && loopPromise === null
      ? { ...state, status: 'stopped' }
      : state;
  }

  function getStatus(): EngineStatus {
    return {
      running: loopPromise !== null,
      dryRun,
      state: visibleState(),
      tokenInfo,
      nextReplyAt: nextSendAt !== null ? new Date(nextSendAt) : null,
      failedReelIds: activePollerState ? [...activePollerState.failedReelIds] : [],
      waitingForConnection,
    };
  }

  function setStatusRunning(): void {
    db.update(engineState)
      .set({ status: 'running', pausedUntil: null })
      .where(eq(engineState.id, 1))
      .run();
  }

  async function verifyTokenBeforeStart(): Promise<'ok' | 'stop'> {
    // Once Meta reports debug_token needs an app access token (#100), do not spam
    // the endpoint or duplicate warning events on every Start/Resume.
    if (tokenExpiryUnavailableLogged) {
      return 'ok';
    }

    try {
      const info = await checkToken(client);
      tokenInfo = info;
      if (!info.isValid) {
        const message = info.errorMessage ?? 'Instagram access token is invalid or expired';
        applyTokenPause(db, { errorMessage: message });
        logEvent(db, 'error', `Token invalid on start: ${message}`, now());
        return 'stop';
      }
      return 'ok';
    } catch (error) {
      if (error instanceof InstagramTokenError) {
        applyTokenPause(db, { errorMessage: error.message });
        logEvent(db, 'error', `Token check failed (190): ${error.message}`, now());
        return 'stop';
      }
      if (error instanceof InstagramActionBlockError) {
        applyActionBlock(db, { errorMessage: error.message });
        logEvent(db, 'error', `Token check hit block (368): ${error.message}`, now());
        return 'stop';
      }
      if (error instanceof InstagramRateLimitError) {
        applyRateLimitCooldown(db, {
          errorMessage: error.message,
          estimatedRegainMin: error.estimatedTimeToRegainAccessMin,
          now: now(),
        });
        logEvent(db, 'warn', `Token check hit rate limit: ${error.message}`, now());
        return 'ok';
      }
      if (error instanceof InstagramApiError && error.code === 100) {
        tokenExpiryUnavailableLogged = true;
        tokenInfo = {
          isValid: true,
          expiryKnown: false,
          expiresAt: null,
          dataAccessExpiresAt: null,
          scopes: [],
          type: null,
          userId: null,
          errorCode: 100,
          errorMessage: null,
        };
        logEvent(
          db,
          'info',
          'Token expiry unknown — add optional IG_APP_ID and IG_APP_SECRET to .env to check expiry.',
          now(),
        );
        return 'ok';
      }
      const message = error instanceof Error ? error.message : String(error);
      logEvent(db, 'warn', `Token check failed with non-fatal error: ${message}`, now());
      return 'ok';
    }
  }

  async function waitCooldownIfNeeded(signal: AbortSignal): Promise<boolean> {
    const current = getEngineState(db);
    if (current.status !== 'cooldown') {
      return true;
    }

    if (current.pausedUntil !== null) {
      const remainingMs = current.pausedUntil.getTime() - now().getTime();
      if (remainingMs > 0) {
        await sleep(remainingMs, signal);
        if (signal.aborted) {
          // Preserve cooldown and pausedUntil across stop/restart.
          return false;
        }
      }
    }

    setStatusRunning();
    logEvent(db, 'info', 'Cooldown finished; resuming engine.', now());
    return true;
  }

  async function runLoop(signal: AbortSignal): Promise<void> {
    // Helper prevents TS from narrowing signal.aborted to `false` across awaits.
    const isAborted = (): boolean => signal.aborted;

    const initial = getEngineState(db);
    if (initial.status === 'cooldown') {
      const resumed = await waitCooldownIfNeeded(signal);
      if (!resumed || isAborted()) {
        return;
      }
    }

    const tokenCheck = await verifyTokenBeforeStart();
    if (tokenCheck === 'stop' || isAborted()) {
      return;
    }

    const postTokenState = getEngineState(db);
    if (postTokenState.status === 'cooldown') {
      const resumed = await waitCooldownIfNeeded(signal);
      if (!resumed || isAborted()) {
        return;
      }
    } else if (postTokenState.status === 'paused') {
      setStatusRunning();
      logEvent(db, 'info', 'Token valid; resuming engine from pause.', now());
    }

    const reconcile = await resolveSendingComments({ db, client, ownUsername, dryRun, now });
    if (reconcile.fatalStatus === 'blocked' || reconcile.fatalStatus === 'paused') {
      return;
    }

    const pollerState = createPollerState();
    activePollerState = pollerState;
    let nextPollAt: number | null = null;
    nextSendAt = null;
    let nextReconcileAt: number | null =
      reconcile.stillSending > 0 ? now().getTime() + uncertainRetryMs : null;

    while (!isAborted()) {
      const state = getEngineState(db);
      if (state.status === 'blocked' || state.status === 'paused') {
        return;
      }
      if (state.status === 'cooldown') {
        const resumed = await waitCooldownIfNeeded(signal);
        if (!resumed || isAborted()) {
          return;
        }
        continue;
      }

      const currentMs = now().getTime();
      if (nextReconcileAt !== null && currentMs >= nextReconcileAt) {
        const retryReconcile = await resolveSendingComments({ db, client, ownUsername, dryRun, now });
        if (retryReconcile.fatalStatus === 'blocked' || retryReconcile.fatalStatus === 'paused') {
          return;
        }
        if (retryReconcile.fatalStatus === 'cooldown') {
          continue;
        }
        nextReconcileAt =
          retryReconcile.stillSending > 0 ? now().getTime() + uncertainRetryMs : null;
      }

      if (nextPollAt === null || now().getTime() >= nextPollAt) {
        try {
          await runPollCycle({
            db,
            client,
            igUserId,
            ownUsername,
            state: pollerState,
            now,
          });
        } catch (error) {
          holdAfterReadError(error);
          if (error instanceof InstagramRateLimitError) {
            continue;
          }
          if (error instanceof InstagramActionBlockError || error instanceof InstagramTokenError) {
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          logEvent(db, 'error', `Poll cycle failed: ${message}`, now());
        }

        const matched = matchPendingComments(db);
        if (matched.processed > 0) {
          logEvent(
            db,
            'info',
            `Sorted ${String(matched.processed)} new comment(s): ${String(matched.queued)} queued, ${String(matched.needsReview)} needs review, ${String(matched.unmatched)} unmatched.`,
            now(),
          );
        }
        const cfgAfterPoll = loadEngineSettings(db);
        nextPollAt = now().getTime() + cfgAfterPoll.pollInterval * MS_PER_MINUTE;
      } else {
        const matched = matchPendingComments(db);
        if (matched.processed > 0) {
          logEvent(
            db,
            'info',
            `Sorted ${String(matched.processed)} new comment(s): ${String(matched.queued)} queued, ${String(matched.needsReview)} needs review, ${String(matched.unmatched)} unmatched.`,
            now(),
          );
        }
      }

      if (isAborted()) {
        return;
      }

      const nowMs = now().getTime();
      if (nextSendAt !== null && nowMs < nextSendAt) {
        const wakeAt = Math.min(
          nextSendAt,
          nextPollAt,
          nextReconcileAt ?? Number.POSITIVE_INFINITY,
        );
        await sleep(Math.max(0, wakeAt - nowMs), signal);
        continue;
      }

      const stateBeforeDispatch = getEngineState(db);
      const outcome = await dispatchNextComment({
        db,
        client,
        ownUsername,
        dryRun,
        now,
        checkBackoffMap,
        confirmLock: () => acquireEngineLock(db, lockOwner, now()),
      });

      // Return to the supervisor, which waits for the lock before doing anything else.
      if (outcome.kind === 'lock_lost') {
        return;
      }

      if (outcome.kind === 'connection_error') {
        waitingForConnection = true;
        connectionOutageHits += 1;
        const backoffMs = computeTempRetryBackoffMs(connectionOutageHits);
        nextSendAt = now().getTime() + backoffMs;
        logEvent(
          db,
          'warn',
          `Waiting for connection before sending; retrying in ${String(Math.round(backoffMs / 1000))}s: ${outcome.error}`,
          now(),
        );
        continue;
      }

      if (outcome.kind === 'replied') {
        clearConnectionWait();
        consecutiveCheckApiFailedComments.clear();
        consecutiveSendFailures = 0;
        const cfg = loadEngineSettings(db);
        // Use pre-reply state so all `postCooldownReplies` (default 10) after cooldown use 2x gap.
        const gapMs = computeNextGapMs(stateBeforeDispatch, cfg, now(), random);
        nextSendAt = now().getTime() + gapMs;
        continue;
      }

      if (outcome.kind === 'retry_scheduled') {
        clearConnectionWait();
        consecutiveCheckApiFailedComments.clear();
        const cfg = loadEngineSettings(db);
        const gapMs = computeNextGapMs(stateBeforeDispatch, cfg, now(), random);
        nextSendAt = now().getTime() + Math.max(gapMs, outcome.retryAfterMs);
        consecutiveSendFailures += 1;
        if (consecutiveSendFailures >= MAX_CONSECUTIVE_SEND_FAILURES) {
          const message = `Paused after ${String(MAX_CONSECUTIVE_SEND_FAILURES)} consecutive send failures. Last error: ${outcome.error}`;
          consecutiveSendFailures = 0;
          applyFailurePause(db, { errorMessage: message });
          logEvent(db, 'error', message, now());
          return;
        }
        continue;
      }

      if (outcome.kind === 'uncertain') {
        clearConnectionWait();
        consecutiveCheckApiFailedComments.clear();
        const cfg = loadEngineSettings(db);
        const gapMs = computeNextGapMs(stateBeforeDispatch, cfg, now(), random);
        nextSendAt = now().getTime() + gapMs;
        nextReconcileAt = now().getTime() + uncertainRetryMs;
        const wakeAt = Math.min(nextPollAt, nextReconcileAt);
        await sleep(Math.max(0, wakeAt - now().getTime()), signal);
        continue;
      }

      if (outcome.kind === 'check_failed') {
        clearConnectionWait();
        consecutiveCheckApiFailedComments.add(outcome.commentId);
        if (consecutiveCheckApiFailedComments.size >= MAX_CONSECUTIVE_CHECK_API_FAILURES) {
          const message = `Paused after ${String(MAX_CONSECUTIVE_CHECK_API_FAILURES)} different comments in a row failed the pre-send reply check. Last error: ${outcome.error}`;
          consecutiveCheckApiFailedComments.clear();
          applyFailurePause(db, { errorMessage: message });
          logEvent(db, 'error', message, now());
          return;
        }
        continue;
      }

      if (outcome.kind === 'rematched' || outcome.kind === 'skipped') {
        if (outcome.kind === 'rematched' || outcome.reason === ALREADY_REPLIED_REASON) {
          clearConnectionWait();
          consecutiveCheckApiFailedComments.clear();
        }
        // No POST was sent; immediately inspect the next eligible queued comment so one bad comment
        // or disabled rule never blocks the rest of the queue.
        continue;
      }

      if (outcome.kind === 'waiting_backoff') {
        const wakeAt = Math.min(
          now().getTime() + outcome.retryAfterMs,
          nextPollAt,
          nextReconcileAt ?? Number.POSITIVE_INFINITY,
        );
        await sleep(Math.max(0, wakeAt - now().getTime()), signal);
        continue;
      }

      if (outcome.kind === 'cooldown') {
        clearConnectionWait();
        continue;
      }

      if (outcome.kind === 'blocked' || outcome.kind === 'token_error') {
        clearConnectionWait();
        return;
      }

      if (outcome.kind === 'failed') {
        if (outcome.checkApiError) {
          clearConnectionWait();
          consecutiveCheckApiFailedComments.add(outcome.commentId);
          if (consecutiveCheckApiFailedComments.size >= MAX_CONSECUTIVE_CHECK_API_FAILURES) {
            const message = `Paused after ${String(MAX_CONSECUTIVE_CHECK_API_FAILURES)} different comments in a row failed the pre-send reply check. Last error: ${outcome.error}`;
            consecutiveCheckApiFailedComments.clear();
            applyFailurePause(db, { errorMessage: message });
            logEvent(db, 'error', message, now());
            return;
          }
        } else if (outcome.attemptedPost) {
          clearConnectionWait();
          consecutiveCheckApiFailedComments.clear();
          const cfg = loadEngineSettings(db);
          const gapMs = computeNextGapMs(stateBeforeDispatch, cfg, now(), random);
          nextSendAt = now().getTime() + gapMs;
          consecutiveSendFailures += 1;
          if (consecutiveSendFailures >= MAX_CONSECUTIVE_SEND_FAILURES) {
            const message = `Paused after ${String(MAX_CONSECUTIVE_SEND_FAILURES)} consecutive send failures. Last error: ${outcome.error}`;
            consecutiveSendFailures = 0;
            applyFailurePause(db, { errorMessage: message });
            logEvent(db, 'error', message, now());
            return;
          }
        }
        continue;
      }

      const wakeAt = Math.min(
        now().getTime() + idleCheckMs,
        nextPollAt,
        nextReconcileAt ?? Number.POSITIVE_INFINITY,
      );
      await sleep(Math.max(0, wakeAt - now().getTime()), signal);
    }
  }

  /**
   * Runs the loop only while holding the lock. An unexpected error (for example the
   * hosted database being unreachable) restarts the loop after a delay, which also
   * re-checks any comment left in `sending`.
   */
  async function supervise(signal: AbortSignal): Promise<void> {
    // Helper prevents TS from narrowing signal.aborted to `false` across awaits.
    const isAborted = (): boolean => signal.aborted;
    let crashes = 0;
    let waitingLogged = false;
    while (!isAborted()) {
      let delayMs: number;
      try {
        if (!acquireEngineLock(db, lockOwner, now())) {
          if (!waitingLogged) {
            logEvent(db, 'warn', 'Another copy of the app is sending. Waiting for it to stop.', now());
            waitingLogged = true;
          }
          await sleep(LOCK_RETRY_MS, signal);
          continue;
        }
        waitingLogged = false;
        const heartbeat = setInterval(() => {
          try {
            acquireEngineLock(db, lockOwner, now());
          } catch {
            // The loop and confirmLock report database trouble; nothing is sent without the lock.
          }
        }, LOCK_HEARTBEAT_MS);
        try {
          await runLoop(signal);
        } finally {
          clearInterval(heartbeat);
        }
        const state = getEngineState(db);
        // A normal return while running means the lock was lost: wait for it again.
        if (isAborted() || state.status !== 'running') {
          return;
        }
        delayMs = LOCK_RETRY_MS;
      } catch (error) {
        crashes += 1;
        delayMs = computeTempRetryBackoffMs(crashes);
        const message = error instanceof Error ? error.message : String(error);
        try {
          logEvent(db, 'error', `Engine error, retrying: ${message}`, new Date());
        } catch {
          console.error(`Engine error, retrying: ${message}`);
        }
      }
      await sleep(delayMs, signal);
    }
  }

  function setShouldRun(shouldRun: boolean): void {
    db.update(engineState).set({ shouldRun }).where(eq(engineState.id, 1)).run();
  }

  async function haltLoop(): Promise<void> {
    const activeLoop = loopPromise;
    abortController?.abort();
    if (activeLoop !== null) {
      await activeLoop;
    }
    releaseEngineLock(db, lockOwner);
  }

  function launchLoop(): void {
    // Synchronous guard ensures calling start() twice never spawns two loops.
    if (loopPromise !== null) {
      return;
    }

    const controller = new AbortController();
    abortController = controller;

    const currentRun = supervise(controller.signal).finally(() => {
      if (abortController === controller) {
        abortController = null;
      }
      if (loopPromise === currentRun) {
        loopPromise = null;
        nextSendAt = null;
        clearConnectionWait();
      }
    });
    loopPromise = currentRun;
  }

  /** Applies the same safety holds whether Instagram refused the loop or a manual sync. */
  function holdAfterReadError(error: unknown): void {
    if (error instanceof InstagramRateLimitError) {
      applyRateLimitCooldown(db, {
        errorMessage: error.message,
        estimatedRegainMin: error.estimatedTimeToRegainAccessMin,
        now: now(),
      });
      logEvent(db, 'warn', `Poll hit rate limit: ${error.message}`, now());
    } else if (error instanceof InstagramActionBlockError) {
      applyActionBlock(db, { errorMessage: error.message });
      logEvent(db, 'error', `Poll hit action block (368): ${error.message}`, now());
    } else if (error instanceof InstagramTokenError) {
      applyTokenPause(db, { errorMessage: error.message });
      logEvent(db, 'error', `Poll hit token error (190): ${error.message}`, now());
    }
  }

  async function runSync(): Promise<SyncResultDto> {
    const state = getEngineState(db);
    if (state.status === 'blocked') {
      throw new SyncUnavailableError('Instagram has blocked replies. Sync is off until you resume.');
    }
    if (state.status === 'cooldown' && state.pausedUntil !== null && state.pausedUntil > now()) {
      throw new SyncUnavailableError('Instagram asked to slow down. Sync again after the wait ends.');
    }
    try {
      const result = await runPollCycle({
        db,
        client,
        igUserId,
        ownUsername,
        forceFullSweep: true,
        now,
      });
      matchPendingComments(db);
      return {
        newComments: result.newComments,
        alreadyAnswered: result.skippedAlreadyReplied,
        failedReels: result.failedReels.length,
      };
    } catch (error) {
      holdAfterReadError(error);
      throw error;
    }
  }

  let activeSync: Promise<SyncResultDto> | null = null;

  const engine: Engine = {
    // Pressing Sync twice shares one run instead of doubling the API calls.
    syncNow(): Promise<SyncResultDto> {
      activeSync ??= runSync().finally(() => {
        activeSync = null;
      });
      return activeSync;
    },

    start(): Promise<EngineStatus> {
      if (loopPromise !== null) {
        return Promise.resolve(getStatus());
      }

      const state = getEngineState(db);
      if (state.status === 'blocked') {
        logEvent(
          db,
          'warn',
          'Engine is blocked (code 368). Manual Resume is required before starting.',
          now(),
        );
        return Promise.resolve(getStatus());
      }

      setShouldRun(true);
      if (state.status === 'stopped') {
        setStatusRunning();
      }
      // Keep 'cooldown' (with pausedUntil) and 'paused' intact until verified or elapsed.
      launchLoop();
      return Promise.resolve(getStatus());
    },

    async stop(): Promise<EngineStatus> {
      setShouldRun(false);
      await haltLoop();

      // Preserve blocked, cooldown, and paused states so stopping cannot bypass safety holds.
      if (getEngineState(db).status === 'running') {
        db.update(engineState).set({ status: 'stopped' }).where(eq(engineState.id, 1)).run();
      }
      return getStatus();
    },

    async shutdown(): Promise<void> {
      await haltLoop();
    },

    async autoResume(): Promise<void> {
      const state = getEngineState(db);
      // Paused and blocked engines need the user; cooldown keeps its own timer.
      if (state.shouldRun && (state.status === 'running' || state.status === 'cooldown')) {
        logEvent(db, 'info', 'Server restarted; resuming the engine.', now());
        await engine.start();
      }
    },

    resume(): Promise<EngineStatus> {
      if (loopPromise !== null) {
        return Promise.resolve(getStatus());
      }

      clearConnectionWait();
      consecutiveSendFailures = 0;
      consecutiveCheckApiFailedComments.clear();

      const { previousStatus, state } = applyManualResume(db, { now: now() });
      if (previousStatus === 'blocked') {
        const cfg = loadEngineSettings(db);
        logEvent(
          db,
          'info',
          `Manually resumed after block; gap x${String(cfg.blockGapMultiplier)} until ${state.blockUntil?.toISOString() ?? 'unknown'}.`,
          now(),
        );
      } else {
        logEvent(db, 'info', `Engine resumed from ${previousStatus}.`, now());
      }

      setShouldRun(true);
      launchLoop();
      return Promise.resolve(getStatus());
    },

    getStatus,

    isRunning(): boolean {
      return loopPromise !== null;
    },

    rematchUnmatched(): MatchBatchResult {
      return rematchUnmatchedComments(db);
    },

    sendManualReply(params: { commentId: string; text: string }): Promise<ManualReplyResult> {
      return runSendManualReply({
        db,
        client,
        commentId: params.commentId,
        text: params.text,
        ownUsername,
        dryRun,
        now,
      });
    },
  };

  return engine;
}
