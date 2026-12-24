import { AlertTriangle, Check, X } from 'lucide-react';
import type { CommentDto, ReelDto } from '../../../../src/shared/types.js';
import { getReelCaptionById } from '../../format.js';
import { describeMatchReason, formatFullDateTime, formatRelativeTime } from '../../plainText.js';
import { Button, Tooltip } from '../index.js';
import { ReplyPreview } from '../rules/ReplyPreview.js';

interface ReviewCardProps {
  readonly comment: CommentDto;
  readonly reels: readonly ReelDto[];
  readonly previewReplyText: string | null;
  readonly ruleName: string | null;
  readonly selected: boolean;
  readonly focused: boolean;
  readonly busyAction: 'approve' | 'reject' | null;
  readonly anyBusy: boolean;
  readonly nowMs: number;
  readonly onToggleSelect: (id: string, checked: boolean) => void;
  readonly onFocus: () => void;
  readonly onApprove: (id: string) => void;
  readonly onReject: (id: string) => void;
  readonly onOpenRules: () => void;
}

export function ReviewCard({
  comment,
  reels,
  previewReplyText,
  ruleName,
  selected,
  focused,
  busyAction,
  anyBusy,
  nowMs,
  onToggleSelect,
  onFocus,
  onApprove,
  onReject,
  onOpenRules,
}: ReviewCardProps) {
  const reason = describeMatchReason(comment.matchedKeyword, comment.matchDistance);

  return (
    <article
      className={`review-card${focused ? ' focused' : ''}`}
      onClick={onFocus}
      onFocus={onFocus}
    >
      <div className="review-card-top">
        <div className="review-card-who">
          <input
            type="checkbox"
            className="ui-checkbox"
            style={{ marginTop: 3 }}
            checked={selected}
            aria-label={`Select comment from @${comment.username || 'unknown'}`}
            onClick={(event) => {
              event.stopPropagation();
            }}
            onChange={(event) => {
              onToggleSelect(comment.id, event.target.checked);
            }}
          />
          <div>
            <div className="review-username">@{comment.username || 'unknown'}</div>
            <div className="review-meta">
              On {getReelCaptionById(reels, comment.reelId)}
            </div>
          </div>
        </div>

        <Tooltip content={formatFullDateTime(comment.commentedAt)}>
          <span className="review-meta tabular">
            {formatRelativeTime(comment.commentedAt, nowMs)}
          </span>
        </Tooltip>
      </div>

      <p className="review-comment-text">{comment.text}</p>

      <div className="review-reason">
        <AlertTriangle size={15} className="review-reason-icon" aria-hidden="true" />
        <span>{reason}</span>
      </div>

      <div className="review-preview-block">
        <span className="review-preview-label">
          {ruleName
            ? `Reply that would go out (from "${ruleName}")`
            : 'Reply that would go out'}
        </span>
        {previewReplyText ? (
          <ReplyPreview text={previewReplyText} boxed />
        ) : (
          <div className="ig-preview-box">
            <span className="ui-field-hint">
              No active reply is set up for this rule yet.{' '}
              <button
                type="button"
                className="count-link"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenRules();
                }}
              >
                Add a reply in Rules
              </button>
            </span>
          </div>
        )}
      </div>

      <div className="review-card-actions">
        <span className="kbd-hint">
          {focused ? (
            <>
              <span className="kbd">A</span> approve · <span className="kbd">R</span> reject
            </>
          ) : (
            'Click to focus for keyboard shortcuts'
          )}
        </span>

        <div className="review-decision-btns">
          <Button
            variant="danger"
            className="review-btn-lg"
            loading={busyAction === 'reject'}
            disabled={anyBusy}
            disabledReason={anyBusy && busyAction === null ? 'Another action is running' : undefined}
            onClick={(event) => {
              event.stopPropagation();
              onReject(comment.id);
            }}
          >
            <X size={16} aria-hidden="true" />
            Reject
          </Button>

          <Button
            variant="ok"
            className="review-btn-lg"
            loading={busyAction === 'approve'}
            disabled={anyBusy}
            disabledReason={anyBusy && busyAction === null ? 'Another action is running' : undefined}
            onClick={(event) => {
              event.stopPropagation();
              onApprove(comment.id);
            }}
          >
            <Check size={16} aria-hidden="true" />
            Approve
          </Button>
        </div>
      </div>
    </article>
  );
}
