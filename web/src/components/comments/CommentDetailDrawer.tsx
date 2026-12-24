import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  FlaskConical,
  HelpCircle,
  Loader2,
  MinusCircle,
  Radio,
  RotateCcw,
  Send,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { validateReplyText } from '../../../../src/shared/reply-validator.js';
import type { CommentDto, CommentStatus, ReelDto } from '../../../../src/shared/types.js';
import { api, formatError } from '../../api.js';
import { getReelCaptionById } from '../../format.js';
import { describeMatchReason, explainError, formatFullDateTime } from '../../plainText.js';
import { Badge, Button, Drawer, Textarea, toastError, toastSuccess } from '../index.js';
import { ReplyPreview } from '../rules/ReplyPreview.js';

const MANUAL_REPLY_STATUSES: ReadonlySet<CommentStatus> = new Set([
  'pending',
  'queued',
  'needs_review',
  'unmatched',
  'failed',
]);

export function renderCommentStatusBadge(status: CommentStatus) {
  switch (status) {
    case 'replied':
      return (
        <Badge tone="ok" icon={<CheckCircle2 size={12} aria-hidden="true" />}>
          Replied
        </Badge>
      );
    case 'queued':
      return (
        <Badge tone="accent" icon={<Clock size={12} aria-hidden="true" />}>
          Queued
        </Badge>
      );
    case 'sending':
      return (
        <Badge tone="accent" icon={<Loader2 size={12} className="spin" aria-hidden="true" />}>
          Sending
        </Badge>
      );
    case 'needs_review':
      return (
        <Badge tone="warn" icon={<AlertTriangle size={12} aria-hidden="true" />}>
          Needs review
        </Badge>
      );
    case 'pending':
      return (
        <Badge tone="warn" icon={<Clock size={12} aria-hidden="true" />}>
          Sorting
        </Badge>
      );
    case 'failed':
      return (
        <Badge tone="danger" icon={<XCircle size={12} aria-hidden="true" />}>
          Failed
        </Badge>
      );
    case 'unmatched':
      return (
        <Badge tone="neutral" icon={<HelpCircle size={12} aria-hidden="true" />}>
          Unmatched
        </Badge>
      );
    case 'skipped':
      return (
        <Badge tone="neutral" icon={<MinusCircle size={12} aria-hidden="true" />}>
          Skipped
        </Badge>
      );
  }
}

interface CommentDetailDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly comment: CommentDto | null;
  readonly reels: readonly ReelDto[];
  readonly dryRun?: boolean;
  readonly retrying: boolean;
  readonly onRetry: (id: string) => void;
  readonly onReplied?: () => Promise<void>;
}

export function CommentDetailDrawer({
  open,
  onOpenChange,
  comment,
  reels,
  dryRun = true,
  retrying,
  onRetry,
  onReplied,
}: CommentDetailDrawerProps) {
  const [draft, setDraft] = useState('');
  const [improving, setImproving] = useState(false);
  const [improvedText, setImprovedText] = useState<string | null>(null);
  const [improveMeta, setImproveMeta] = useState<string | null>(null);
  const [improveError, setImproveError] = useState<string | null>(null);
  const [sendingManual, setSendingManual] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  useEffect(() => {
    setDraft('');
    setImprovedText(null);
    setImproveMeta(null);
    setImproveError(null);
    setSendError(null);
  }, [comment?.id, open]);

  if (!comment) return null;

  const isSkippedWithReason = comment.status === 'skipped' && Boolean(comment.error);
  const errorInfo = comment.error && !isSkippedWithReason ? explainError(comment.error) : null;
  const hasMatchInfo = comment.matchedRuleId !== null || comment.matchedKeyword !== null;
  const replySentText = comment.variationText ?? comment.manualReplyText;
  const canSendManual = MANUAL_REPLY_STATUSES.has(comment.status);

  const trimmedDraft = draft.trim();
  const draftValidation = trimmedDraft.length > 0 ? validateReplyText(trimmedDraft) : null;
  const draftError =
    draftValidation && !draftValidation.valid
      ? draftValidation.issues.map((issue) => issue.message).join(' ')
      : null;

  const handleImprove = async () => {
    if (trimmedDraft.length === 0) {
      setImproveError('Write a rough reply first, then click Improve with AI.');
      return;
    }

    setImproving(true);
    setImproveError(null);
    setImprovedText(null);
    setImproveMeta(null);
    try {
      // Strictly send only the creator's drafted reply — never commenter username or comment text.
      const res = await api.improveAiReply(trimmedDraft);
      setImprovedText(res.improved);
      setImproveMeta(`Polished with ${res.providerLabel}. Review before using.`);
    } catch (err) {
      setImproveError(formatError(err));
    } finally {
      setImproving(false);
    }
  };

  const handleSendManual = async () => {
    if (trimmedDraft.length === 0 || draftError !== null) return;

    setSendingManual(true);
    setSendError(null);
    try {
      const res = await api.sendManualReply(comment.id, trimmedDraft);
      if (res.status === 'skipped') {
        toastSuccess(`Skipped: ${res.skippedReason ?? 'Already replied by you'}`);
      } else {
        toastSuccess(res.dryRun ? 'Manual test reply simulated' : 'Manual reply sent');
      }
      setDraft('');
      setImprovedText(null);
      setImproveMeta(null);
      await onReplied?.();
    } catch (err) {
      const msg = formatError(err);
      setSendError(msg);
      const explained = explainError(msg);
      toastError(explained.summary, explained.action);
    } finally {
      setSendingManual(false);
    }
  };

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title={`@${comment.username || 'unknown'}`}
      description={`On ${getReelCaptionById(reels, comment.reelId)}`}
      footer={
        <>
          <Button
            variant="secondary"
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Close
          </Button>
          {comment.status === 'failed' ? (
            <Button
              variant="secondary"
              loading={retrying}
              onClick={() => {
                onRetry(comment.id);
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />
              Retry auto-reply
            </Button>
          ) : null}
        </>
      }
    >
      <div className="detail-section">
        <span className="detail-label">Comment</span>
        <p className="detail-comment">{comment.text}</p>
        <div className="actions-row" style={{ gap: 'var(--space-2)' }}>
          {renderCommentStatusBadge(comment.status)}
          <span className="ui-field-hint tabular">{formatFullDateTime(comment.commentedAt)}</span>
        </div>
      </div>

      {hasMatchInfo ? (
        <div className="detail-section">
          <span className="detail-label">Why it matched</span>
          <p style={{ margin: 0, fontSize: 'var(--text-sm)', color: 'var(--text)' }}>
            {describeMatchReason(comment.matchedKeyword, comment.matchDistance)}
          </p>
        </div>
      ) : null}

      <div className="detail-section">
        <div className="actions-row" style={{ justifyContent: 'space-between' }}>
          <span className="detail-label">
            {comment.status === 'replied' ? 'Reply sent' : 'Selected reply'}
          </span>
          {comment.manualReplyText && !comment.variationText ? (
            <Badge tone="accent">Manual</Badge>
          ) : null}
        </div>
        {replySentText ? (
          <ReplyPreview text={replySentText} boxed />
        ) : (
          <p className="ui-field-hint" style={{ margin: 0 }}>
            No reply has been sent for this comment yet.
          </p>
        )}
      </div>

      {canSendManual ? (
        <div className="detail-section">
          <div className="actions-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <span className="detail-label">Send manual reply</span>
            <Badge
              tone={dryRun ? 'warn' : 'danger'}
              icon={
                dryRun ? (
                  <FlaskConical size={11} aria-hidden="true" />
                ) : (
                  <Radio size={11} aria-hidden="true" />
                )
              }
            >
              {dryRun ? 'DRY RUN (simulated)' : 'LIVE (posts publicly)'}
            </Badge>
          </div>

          <div className="manual-reply-box">
            <Textarea
              label="Your reply"
              placeholder="Write a short, friendly reply…"
              hint="No phone numbers, links, or @mentions. Only your draft text is sent if you use Improve with AI."
              value={draft}
              error={draftError ?? undefined}
              onChange={(event) => {
                setDraft(event.target.value);
                if (sendError) setSendError(null);
              }}
            />

            <div className="actions-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <Button
                variant="secondary"
                size="sm"
                loading={improving}
                disabled={trimmedDraft.length === 0 || sendingManual}
                disabledReason={trimmedDraft.length === 0 ? 'Write a reply first' : undefined}
                onClick={() => {
                  void handleImprove();
                }}
              >
                <Sparkles size={13} aria-hidden="true" />
                Improve with AI
              </Button>

              <Button
                variant="primary"
                size="sm"
                loading={sendingManual}
                disabled={trimmedDraft.length === 0 || draftError !== null || improving}
                disabledReason={
                  trimmedDraft.length === 0
                    ? 'Write a reply first'
                    : draftError !== null
                      ? 'Fix validation error first'
                      : undefined
                }
                onClick={() => {
                  void handleSendManual();
                }}
              >
                <Send size={13} aria-hidden="true" />
                {dryRun ? 'Send test reply' : 'Send reply'}
              </Button>
            </div>

            {improveError ? (
              <div className="banner banner-danger banner-slim" role="alert">
                <div className="banner-lead">
                  <XCircle size={14} className="banner-icon" aria-hidden="true" />
                  <span className="banner-detail" style={{ marginTop: 0, color: 'var(--text)' }}>
                    {improveError}
                  </span>
                </div>
              </div>
            ) : null}

            {improvedText !== null ? (
              <div className="ai-improve-preview">
                <div className="actions-row" style={{ justifyContent: 'space-between' }}>
                  <span className="ui-field-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Sparkles size={13} style={{ color: 'var(--accent)' }} aria-hidden="true" />
                    AI improved preview
                  </span>
                  {improveMeta ? <span className="ui-field-hint">{improveMeta}</span> : null}
                </div>

                <Textarea
                  value={improvedText}
                  onChange={(event) => {
                    setImprovedText(event.target.value);
                  }}
                />

                <ReplyPreview text={improvedText} boxed />

                <div className="actions-row" style={{ justifyContent: 'flex-end' }}>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setImprovedText(null);
                      setImproveMeta(null);
                    }}
                  >
                    Dismiss
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setDraft(improvedText.trim());
                      setImprovedText(null);
                      setImproveMeta(null);
                    }}
                  >
                    <Check size={13} aria-hidden="true" />
                    Use this reply
                  </Button>
                </div>
              </div>
            ) : null}

            {sendError ? (
              <div className="banner banner-danger banner-slim" role="alert">
                <div className="banner-lead">
                  <XCircle size={14} className="banner-icon" aria-hidden="true" />
                  <span className="banner-detail" style={{ marginTop: 0, color: 'var(--text)' }}>
                    {sendError}
                  </span>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {isSkippedWithReason ? (
        <div className="detail-section">
          <div className="banner banner-warn banner-slim" role="status">
            <div className="banner-lead" style={{ alignItems: 'center' }}>
              <MinusCircle size={15} className="banner-icon" style={{ marginTop: 0 }} aria-hidden="true" />
              <div>
                <div className="banner-title">Why it was skipped</div>
                <div className="banner-detail" style={{ marginTop: 0, color: 'var(--text)' }}>
                  {comment.error}
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {errorInfo ? (
        <div className="detail-section">
          <div className="banner banner-danger" role="alert">
            <div className="banner-lead">
              <XCircle size={16} className="banner-icon" aria-hidden="true" />
              <div>
                <div className="banner-title">{errorInfo.summary}</div>
                <div className="banner-detail">{errorInfo.action}</div>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <div className="detail-section">
        <span className="detail-label">Timeline</span>
        <dl className="detail-kv">
          <dt>Commented</dt>
          <dd>{formatFullDateTime(comment.commentedAt)}</dd>
          <dt>Replied</dt>
          <dd>{formatFullDateTime(comment.repliedAt)}</dd>
          <dt>Attempts</dt>
          <dd>{comment.attempts}</dd>
        </dl>
      </div>
    </Drawer>
  );
}
