import { AlertTriangle, Clock, Loader2, Send, ShieldCheck } from 'lucide-react';
import type { CommentDto, EngineStateDto, ReelDto } from '../../../../src/shared/types.js';
import { getReelCaptionById } from '../../format.js';
import { formatCountdown, formatRelativeTime } from '../../plainText.js';
import { Badge, Button, EmptyState, Skeleton } from '../index.js';

interface SendQueueProps {
  readonly engineState: EngineStateDto | null;
  readonly sending: readonly CommentDto[] | null;
  readonly queued: readonly CommentDto[] | null;
  readonly totalQueued: number;
  readonly reels: readonly ReelDto[];
  readonly nowMs: number;
  readonly onOpenRules: () => void;
}

function resolveNextSendReadout(
  state: EngineStateDto,
  nowMs: number,
): { readonly label: string; readonly value: string } {
  if (state.status === 'blocked') {
    return { label: 'Next send', value: 'Waiting for manual resume' };
  }
  if (state.status === 'paused') {
    const isFailurePause =
      Boolean(state.lastError?.toLowerCase().includes('consecutive')) ||
      Boolean(state.lastError?.toLowerCase().includes('different comments'));
    return {
      label: 'Next send',
      value: isFailurePause ? 'Paused — needs attention' : 'Paused until sign-in is fixed',
    };
  }
  if (state.status === 'cooldown') {
    return { label: 'Resumes in', value: formatCountdown(state.pausedUntil, nowMs) };
  }
  if (state.running && state.waitingForConnection) {
    return {
      label: 'Waiting for connection — retrying in',
      value: formatCountdown(state.nextReplyAt, nowMs),
    };
  }
  if (!state.running) {
    return {
      label: 'Next send',
      value: state.counts.queued > 0 ? 'Stopped — queue saved' : 'Stopped',
    };
  }
  if (state.counts.sending > 0) {
    return { label: 'Next send', value: 'Sending right now' };
  }
  if (state.counts.queued === 0) {
    return { label: 'Next send', value: 'Nothing queued' };
  }
  if (state.nextReplyAt) {
    const remaining = new Date(state.nextReplyAt).getTime() - nowMs;
    if (remaining > 0) {
      return { label: 'Next send in', value: formatCountdown(state.nextReplyAt, nowMs) };
    }
    return { label: 'Next send', value: 'Any moment' };
  }
  return { label: 'Next send', value: 'Next turn' };
}

export function SendQueue({
  engineState,
  sending,
  queued,
  totalQueued,
  reels,
  nowMs,
  onOpenRules,
}: SendQueueProps) {
  const isLoading = engineState === null || sending === null || queued === null;
  const upcoming = queued ? queued.slice(0, 5) : [];
  const hasItems = (sending?.length ?? 0) > 0 || upcoming.length > 0;
  const remainingMore = Math.max(0, totalQueued - upcoming.length);
  const readout = engineState ? resolveNextSendReadout(engineState, nowMs) : null;

  return (
    <section className="panel" aria-label="Send queue">
      <div className="panel-header" style={{ marginBottom: 'var(--space-3)' }}>
        <div>
          <h2 className="panel-title">Send queue</h2>
          <p className="panel-subtitle">
            What the engine will do next, oldest comment first.
          </p>
        </div>
        {engineState && engineState.slowRepliesLeft > 0 ? (
          <Badge tone="warn" icon={<ShieldCheck size={13} aria-hidden="true" />}>
            Slower pace ({engineState.slowRepliesLeft} left)
          </Badge>
        ) : engineState &&
          engineState.blockUntil &&
          new Date(engineState.blockUntil).getTime() > nowMs ? (
          <Badge tone="warn" icon={<ShieldCheck size={13} aria-hidden="true" />}>
            Safe pace active
          </Badge>
        ) : null}
      </div>

      {isLoading || !readout ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
          <Skeleton height="40px" />
          <Skeleton height="56px" />
          <Skeleton height="56px" />
          <Skeleton height="56px" />
        </div>
      ) : (
        <>
          <div className="queue-summary-bar">
            <div className="queue-countdown">
              <Clock size={15} aria-hidden="true" />
              <span>{readout.label}</span>
              <strong>{readout.value}</strong>
            </div>
            <span className="queue-meta tabular">
              {totalQueued === 0
                ? 'Queue is clear'
                : `${String(totalQueued)} ${totalQueued === 1 ? 'reply' : 'replies'} waiting`}
            </span>
          </div>

          {!hasItems ? (
            <EmptyState
              icon={<Send size={16} aria-hidden="true" />}
              title="No replies lined up yet"
              description="New comments matching your rules will appear here in the order they arrived."
              action={
                <Button variant="secondary" size="sm" onClick={onOpenRules}>
                  Check reply rules
                </Button>
              }
            />
          ) : (
            <ol className="queue-timeline">
              {sending.map((comment) => {
                const isActive = engineState.running;
                return (
                  <li key={comment.id} className="queue-step">
                    <div className="queue-rail">
                      <span
                        className={`queue-node ${isActive ? 'sending' : 'warn'}`}
                        aria-hidden="true"
                      >
                        {isActive ? (
                          <Loader2 size={11} className="spin" />
                        ) : (
                          <AlertTriangle size={11} />
                        )}
                      </span>
                      <span className="queue-line" aria-hidden="true" />
                    </div>
                    <div className={`queue-card ${isActive ? 'sending' : 'warn'}`}>
                      <div className="queue-card-top">
                        <div className="queue-card-who">
                          <span className="queue-username">@{comment.username || 'unknown'}</span>
                          {isActive ? (
                            <Badge tone="accent" icon={<Send size={11} aria-hidden="true" />}>
                              {engineState.dryRun ? 'Simulating now' : 'Sending now'}
                            </Badge>
                          ) : (
                            <Badge
                              tone="warn"
                              icon={<AlertTriangle size={11} aria-hidden="true" />}
                            >
                              Waiting to verify
                            </Badge>
                          )}
                          <span className="queue-meta">
                            · {getReelCaptionById(reels, comment.reelId)}
                          </span>
                        </div>
                        <span className="queue-when">
                          {isActive ? 'Now' : formatRelativeTime(comment.commentedAt, nowMs)}
                        </span>
                      </div>
                      <p className="queue-comment">{comment.text}</p>
                    </div>
                  </li>
                );
              })}

              {upcoming.map((comment, index) => {
                const isFirstUpcoming = sending.length === 0 && index === 0;
                return (
                  <li key={comment.id} className="queue-step">
                    <div className="queue-rail">
                      <span
                        className={`queue-node${isFirstUpcoming ? ' next' : ''}`}
                        aria-hidden="true"
                      >
                        {index + 1}
                      </span>
                      <span className="queue-line" aria-hidden="true" />
                    </div>
                    <div className="queue-card">
                      <div className="queue-card-top">
                        <div className="queue-card-who">
                          <span className="queue-username">@{comment.username || 'unknown'}</span>
                          {isFirstUpcoming ? (
                            <Badge tone="ok" icon={<Clock size={11} aria-hidden="true" />}>
                              Up next
                            </Badge>
                          ) : null}
                          <span className="queue-meta">
                            · {getReelCaptionById(reels, comment.reelId)}
                          </span>
                        </div>
                        <span className="queue-when">
                          {formatRelativeTime(comment.commentedAt, nowMs)}
                        </span>
                      </div>
                      <p className="queue-comment">{comment.text}</p>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}

          {remainingMore > 0 ? (
            <p
              className="queue-meta tabular"
              style={{ margin: 'var(--space-2) 0 0', textAlign: 'right' }}
            >
              +{String(remainingMore)} more waiting in line
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
