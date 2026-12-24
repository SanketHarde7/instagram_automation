import { ExternalLink, Film } from 'lucide-react';
import type { ReelDto, ReelSort } from '../../../../src/shared/types.js';
import { formatPublishedDate, formatReelLabel } from '../../format.js';
import { formatFullDateTime, formatRelativeTime } from '../../plainText.js';
import { EmptyState, Select, Skeleton, Switch, Tooltip } from '../index.js';

interface ReelsPanelProps {
  readonly reels: readonly ReelDto[] | null;
  readonly reelSort: ReelSort;
  readonly busyReelId: string | null;
  readonly nowMs: number;
  readonly onReelSortChange: (sort: ReelSort) => void;
  readonly onToggleTracked: (reel: ReelDto, on: boolean) => void;
}

export function ReelsPanel({
  reels,
  reelSort,
  busyReelId,
  nowMs,
  onReelSortChange,
  onToggleTracked,
}: ReelsPanelProps) {
  return (
    <section className="panel" aria-label="Reels">
      <div className="panel-header" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <div>
          <h2 className="panel-title">Reels</h2>
          <p className="panel-subtitle">
            Turn a reel On to reply to its comments, or Off to leave it alone.
          </p>
        </div>

        <div className="actions-row" style={{ alignItems: 'flex-end' }}>
          {reels !== null ? (
            <span className="rules-count" style={{ marginLeft: 0 }}>
              {reels.filter((r) => r.tracked).length} of {reels.length} on
            </span>
          ) : null}
          <div style={{ width: 168 }}>
            <Select
              label="Sort reels"
              value={reelSort}
              onChange={(event) => {
                onReelSortChange(event.target.value as ReelSort);
              }}
            >
              <option value="newest">Newest</option>
              <option value="most_comments">Most comments</option>
            </Select>
          </div>
        </div>
      </div>

      {reels === null ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
          <Skeleton height="44px" />
          <Skeleton height="44px" />
        </div>
      ) : reels.length === 0 ? (
        <EmptyState
          icon={<Film size={16} aria-hidden="true" />}
          title="No reels found yet"
          description="Start the app from the Dashboard once so it can load your Instagram reels."
        />
      ) : (
        <div className="reels-list">
          {reels.map((reel) => (
            <div key={reel.id} className="reel-track-row">
              <div className="reel-track-info">
                <div className="reel-track-title">{formatReelLabel(reel)}</div>
                <div className="reel-track-meta tabular">
                  <span>{formatPublishedDate(reel.publishedAt)}</span>
                  <span>·</span>
                  <span>
                    {reel.commentsCount} {reel.commentsCount === 1 ? 'comment' : 'comments'}
                  </span>
                  <span>·</span>
                  <Tooltip content={formatFullDateTime(reel.lastSyncedAt)}>
                    <span>
                      {reel.lastSyncedAt
                        ? `Checked ${formatRelativeTime(reel.lastSyncedAt, nowMs)}`
                        : 'Not checked yet'}
                    </span>
                  </Tooltip>
                  {reel.permalink ? (
                    <>
                      <span>·</span>
                      <a
                        href={reel.permalink}
                        target="_blank"
                        rel="noreferrer"
                        className="reel-external-link"
                      >
                        View on Instagram
                        <ExternalLink size={11} aria-hidden="true" />
                      </a>
                    </>
                  ) : null}
                </div>
              </div>

              <div className="actions-row" style={{ flexShrink: 0 }}>
                <span className="ui-field-hint">{reel.tracked ? 'On' : 'Off'}</span>
                <Switch
                  checked={reel.tracked}
                  disabled={busyReelId === reel.id}
                  label={`Turn replies ${reel.tracked ? 'off' : 'on'} for ${formatReelLabel(reel)}`}
                  onCheckedChange={(checked) => {
                    onToggleTracked(reel, checked);
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
