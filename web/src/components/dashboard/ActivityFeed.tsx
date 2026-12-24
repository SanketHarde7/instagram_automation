import { Activity, AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import type { EventDto, EventLevel } from '../../../../src/shared/types.js';
import { formatActivityMessage, formatFullDateTime, formatRelativeTime } from '../../plainText.js';
import { EmptyState, Skeleton, Tooltip } from '../index.js';

interface ActivityFeedProps {
  readonly events: readonly EventDto[] | null;
  readonly error: string | null;
  readonly nowMs: number;
}

function renderLevelIcon(level: EventLevel) {
  switch (level) {
    case 'error':
      return <XCircle size={15} style={{ color: 'var(--danger)', flexShrink: 0, marginTop: 2 }} aria-label="Error" />;
    case 'warn':
      return <AlertTriangle size={15} style={{ color: 'var(--warn)', flexShrink: 0, marginTop: 2 }} aria-label="Warning" />;
    case 'info':
      return <CheckCircle2 size={15} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 2 }} aria-label="Update" />;
  }
}

export function ActivityFeed({ events, error, nowMs }: ActivityFeedProps) {
  return (
    <section className="panel" aria-label="Recent activity">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Recent activity</h2>
          <p className="panel-subtitle">Latest actions and safety updates.</p>
        </div>
      </div>

      {error ? (
        <div className="banner banner-danger" role="alert">
          <div className="banner-lead">
            <XCircle size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">Could not load activity</div>
              <div className="banner-detail">
                Make sure the local server is still running, then click Refresh.
              </div>
            </div>
          </div>
        </div>
      ) : events === null ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
          <Skeleton height="20px" />
          <Skeleton height="20px" width="88%" />
          <Skeleton height="20px" width="76%" />
        </div>
      ) : events.length === 0 ? (
        <EmptyState
          icon={<Activity size={16} aria-hidden="true" />}
          title="No activity yet"
          description="Actions and safety alerts will show up here once you start the engine."
        />
      ) : (
        <ul className="activity-list">
          {events.map((event) => (
            <li key={event.id} className="activity-item">
              {renderLevelIcon(event.level)}
              <div className="activity-msg">{formatActivityMessage(event.message)}</div>
              <Tooltip content={formatFullDateTime(event.at)}>
                <span className="activity-time">{formatRelativeTime(event.at, nowMs)}</span>
              </Tooltip>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
