import type { CommentStatus, EngineStateDto } from '../../../../src/shared/types.js';
import { Skeleton } from '../index.js';

interface CountsRowProps {
  readonly engineState: EngineStateDto | null;
  readonly onOpenReview: () => void;
  readonly onOpenComments: (status?: CommentStatus) => void;
}

export function CountsRow({ engineState, onOpenReview, onOpenComments }: CountsRowProps) {
  if (!engineState) {
    return (
      <section className="counts-row" aria-label="Reply counts">
        {Array.from({ length: 5 }, (_, index) => (
          <div key={index} className="count-cell">
            <Skeleton width="72px" height="12px" />
            <Skeleton width="48px" height="28px" />
            <Skeleton width="88px" height="12px" />
          </div>
        ))}
      </section>
    );
  }

  const { counts } = engineState;

  return (
    <section className="counts-row" aria-label="Reply counts">
      <button
        type="button"
        className="count-cell count-cell-btn"
        onClick={() => {
          onOpenComments('replied');
        }}
      >
        <span className="count-label">Sent today</span>
        <span className="count-value">{counts.repliesToday}</span>
        <span className="count-sub tabular">
          {counts.replied} total sent
        </span>
      </button>

      <button
        type="button"
        className="count-cell count-cell-btn"
        onClick={() => {
          onOpenComments('queued');
        }}
      >
        <span className="count-label">Waiting</span>
        <span className="count-value">{counts.queued}</span>
        <span className="count-sub tabular">
          {counts.pending > 0 ? `${String(counts.pending)} sorting` : 'Ready in queue'}
        </span>
      </button>

      <button type="button" className="count-cell count-cell-btn" onClick={onOpenReview}>
        <span className="count-label">Needs review</span>
        <span className="count-value">{counts.needsReview}</span>
        <span className={counts.needsReview > 0 ? 'count-link-label' : 'count-sub'}>
          {counts.needsReview > 0 ? 'Open review' : 'Nothing waiting'}
        </span>
      </button>

      <button
        type="button"
        className="count-cell count-cell-btn"
        onClick={() => {
          onOpenComments('unmatched');
        }}
      >
        <span className="count-label">Unmatched</span>
        <span className="count-value">{counts.unmatched}</span>
        <span className={counts.unmatched > 0 ? 'count-link-label' : 'count-sub'}>
          {counts.unmatched > 0 ? 'View unmatched' : 'No rule matched'}
        </span>
      </button>

      <button
        type="button"
        className="count-cell count-cell-btn"
        onClick={() => {
          onOpenComments('failed');
        }}
      >
        <span className="count-label">Failed</span>
        <span className="count-value">{counts.failed}</span>
        <span className={counts.failed > 0 ? 'count-link-label' : 'count-sub'}>
          {counts.failed > 0 ? 'Retry in comments' : 'No failures'}
        </span>
      </button>
    </section>
  );
}
