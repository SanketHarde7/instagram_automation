import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  MessagesSquare,
  RefreshCw,
  RotateCcw,
  Search,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  COMMENT_STATUSES,
  type CommentDto,
  type CommentSort,
  type CommentStatus,
  type ReelCommentGroupSummaryDto,
  type ReelDto,
} from '../../../src/shared/types.js';
import { api, formatError } from '../api.js';
import {
  CommentDetailDrawer,
  renderCommentStatusBadge,
} from '../components/comments/CommentDetailDrawer.js';
import {
  Badge,
  Button,
  EmptyState,
  Input,
  PageHeader,
  Select,
  Skeleton,
  toastError,
  toastSuccess,
  type BadgeTone,
} from '../components/index.js';
import {
  formatPublishedDate,
  formatReelOptionLabel,
  getReelCaptionById,
} from '../format.js';
import { explainError, formatFullDateTime } from '../plainText.js';
import { syncFromInstagram } from '../syncNow.js';
import { useRefreshOnResume } from '../useRefreshOnResume.js';

const PAGE_SIZE = 50;
const COMMENTS_POLL_MS = 10_000;

const STATUS_LABELS: Readonly<Record<CommentStatus, string>> = {
  pending: 'Sorting',
  queued: 'Queued',
  needs_review: 'Needs review',
  unmatched: 'Unmatched',
  sending: 'Sending',
  replied: 'Replied',
  failed: 'Failed',
  skipped: 'Skipped',
};

const STATUS_TONES: Readonly<Record<CommentStatus, BadgeTone>> = {
  pending: 'warn',
  queued: 'accent',
  needs_review: 'warn',
  unmatched: 'neutral',
  sending: 'accent',
  replied: 'ok',
  failed: 'danger',
  skipped: 'neutral',
};

function formatGroupCaption(caption: string | null): string {
  const clean = caption?.replace(/\s+/g, ' ').trim();
  if (!clean) return 'Untitled reel';
  return clean.length > 72 ? `${clean.slice(0, 72)}…` : clean;
}

interface CommentsPageProps {
  readonly initialStatusFilter?: CommentStatus | '';
  readonly dryRun?: boolean;
  readonly onStatusFilterChange?: (status: CommentStatus | '') => void;
  readonly onChanged?: () => void;
}

export function CommentsPage({
  initialStatusFilter = '',
  dryRun = true,
  onStatusFilterChange,
  onChanged,
}: CommentsPageProps) {
  const [statusFilter, setStatusFilter] = useState<CommentStatus | ''>(initialStatusFilter);
  const [reelFilter, setReelFilter] = useState<string>('');
  const [sortOrder, setSortOrder] = useState<CommentSort>('newest');
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [collapsedReels, setCollapsedReels] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    setStatusFilter(initialStatusFilter);
    setOffset(0);
  }, [initialStatusFilter]);

  const [items, setItems] = useState<CommentDto[] | null>(null);
  const [reelSummaries, setReelSummaries] = useState<ReelCommentGroupSummaryDto[]>([]);
  const [total, setTotal] = useState(0);
  const [reels, setReels] = useState<ReelDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      const [commentList, reelList] = await Promise.all([
        api.getComments({
          ...(statusFilter ? { status: statusFilter } : {}),
          ...(reelFilter ? { reelId: reelFilter } : {}),
          sort: sortOrder,
          groupBy: 'reel',
          limit: PAGE_SIZE,
          offset,
        }),
        api.getReels('newest'),
      ]);
      setItems([...commentList.items]);
      setReelSummaries(commentList.reelSummaries ? [...commentList.reelSummaries] : []);
      setTotal(commentList.total);
      setReels(reelList);
      setError(null);
    } catch (err) {
      setError(formatError(err));
    }
  }, [statusFilter, reelFilter, sortOrder, offset]);

  useEffect(() => {
    void loadData();
    const timer = window.setInterval(() => {
      void loadData();
    }, COMMENTS_POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [loadData]);
  useRefreshOnResume(loadData);

  const filteredItems = useMemo(() => {
    if (!items) return [];
    const query = search.trim().toLowerCase();
    if (query.length === 0) return items;

    return items.filter((comment) => {
      const reelCaption = getReelCaptionById(reels, comment.reelId).toLowerCase();
      return (
        comment.username.toLowerCase().includes(query) ||
        comment.text.toLowerCase().includes(query) ||
        (comment.variationText?.toLowerCase().includes(query) ?? false) ||
        (comment.manualReplyText?.toLowerCase().includes(query) ?? false) ||
        reelCaption.includes(query)
      );
    });
  }, [items, reels, search]);

  const groupedComments = useMemo(() => {
    const summaryMap = new Map(reelSummaries.map((s) => [s.reelId, s]));
    const groups: Array<{
      reelId: string;
      summary: ReelCommentGroupSummaryDto;
      comments: CommentDto[];
    }> = [];
    const groupMap = new Map<string, (typeof groups)[number]>();

    // Preserve the exact server order (reels by publish date newest first, comments per sort).
    for (const comment of filteredItems) {
      let group = groupMap.get(comment.reelId);
      if (!group) {
        const existingSummary = summaryMap.get(comment.reelId);
        const fallbackSummary: ReelCommentGroupSummaryDto = existingSummary ?? {
          reelId: comment.reelId,
          caption: reels.find((r) => r.id === comment.reelId)?.caption ?? null,
          publishedAt: reels.find((r) => r.id === comment.reelId)?.publishedAt ?? null,
          total: 0,
          counts: {
            pending: 0,
            queued: 0,
            needs_review: 0,
            unmatched: 0,
            sending: 0,
            replied: 0,
            failed: 0,
            skipped: 0,
          },
        };
        group = { reelId: comment.reelId, summary: fallbackSummary, comments: [] };
        groupMap.set(comment.reelId, group);
        groups.push(group);
      }
      group.comments.push(comment);
    }

    return groups;
  }, [filteredItems, reelSummaries, reels]);

  const selectedComment = useMemo(
    () => items?.find((entry) => entry.id === selectedCommentId) ?? null,
    [items, selectedCommentId],
  );

  const toggleGroup = (reelId: string) => {
    setCollapsedReels((prev) => {
      const next = new Set(prev);
      if (next.has(reelId)) {
        next.delete(reelId);
      } else {
        next.add(reelId);
      }
      return next;
    });
  };

  const handleRetry = async (id: string) => {
    setBusyId(id);
    try {
      await api.retryComment(id);
      toastSuccess('Retry queued');
      await loadData();
    } catch (err) {
      const explained = explainError(formatError(err));
      toastError(explained.summary, explained.action);
    } finally {
      setBusyId(null);
    }
  };

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      await syncFromInstagram();
      await loadData();
    } finally {
      setRefreshing(false);
    }
  };

  const hasFilters = statusFilter !== '' || reelFilter !== '' || search.trim().length > 0;
  const pageStart = total === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + (items?.length ?? 0), total);

  return (
    <>
      <PageHeader
        title="Comments"
        purpose="Grouped by reel (newest published first). Check what reply went out and retry failures."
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

      {error ? (
        <div className="banner banner-danger" role="alert">
          <div className="banner-lead">
            <XCircle size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">Could not load comments</div>
              <div className="banner-detail">
                Make sure the local server is still running, then click Sync.
              </div>
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              void handleManualRefresh();
            }}
          >
            Try again
          </Button>
        </div>
      ) : null}

      <div className="comments-toolbar">
        <div className="comments-search">
          <Input
            label="Search"
            placeholder="Search @username, comment, reply, or reel…"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
            }}
          />
        </div>

        <div className="comments-filter-status">
          <Select
            label="Status"
            value={statusFilter}
            onChange={(event) => {
              const next = event.target.value as CommentStatus | '';
              setStatusFilter(next);
              setOffset(0);
              onStatusFilterChange?.(next);
            }}
          >
            <option value="">All statuses</option>
            {COMMENT_STATUSES.map((status) => (
              <option key={status} value={status}>
                {STATUS_LABELS[status]}
              </option>
            ))}
          </Select>
        </div>

        <div className="comments-filter-reel">
          <Select
            label="Reel"
            value={reelFilter}
            onChange={(event) => {
              setReelFilter(event.target.value);
              setOffset(0);
            }}
          >
            <option value="">All reels</option>
            {reels.map((reel) => (
              <option key={reel.id} value={reel.id}>
                {formatReelOptionLabel(reel)}
              </option>
            ))}
          </Select>
        </div>

        <div className="comments-filter-sort">
          <Select
            label="Inside each reel"
            value={sortOrder}
            onChange={(event) => {
              setSortOrder(event.target.value as CommentSort);
              setOffset(0);
            }}
          >
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
          </Select>
        </div>
      </div>

      {items === null && !error ? (
        <div className="comments-table-panel">
          <div style={{ padding: 'var(--space-4)', display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
            {Array.from({ length: 5 }, (_, idx) => (
              <Skeleton key={idx} height="28px" />
            ))}
          </div>
        </div>
      ) : groupedComments.length === 0 ? (
        <div className="comments-table-panel">
          <EmptyState
            icon={hasFilters ? <Search size={16} aria-hidden="true" /> : <MessagesSquare size={16} aria-hidden="true" />}
            title={hasFilters ? 'No comments match your filters' : 'No comments fetched yet'}
            description={
              hasFilters
                ? 'Try clearing your search or switching the status or reel filter.'
                : 'Start the engine from the Dashboard to fetch top-level comments from your tracked reels.'
            }
            action={
              hasFilters ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setSearch('');
                    setStatusFilter('');
                    setReelFilter('');
                    setOffset(0);
                    onStatusFilterChange?.('');
                  }}
                >
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="comments-groups">
          {groupedComments.map((group) => {
            const isCollapsed = collapsedReels.has(group.reelId);
            const activeStatusEntries = COMMENT_STATUSES.filter(
              (status) => group.summary.counts[status] > 0,
            );
            const showSliceNote =
              search.trim().length === 0 && group.summary.total > group.comments.length;

            return (
              <section key={group.reelId} className="comments-group">
                <button
                  type="button"
                  className="comments-group-header"
                  aria-expanded={!isCollapsed}
                  onClick={() => {
                    toggleGroup(group.reelId);
                  }}
                >
                  <div className="comments-group-left">
                    {isCollapsed ? (
                      <ChevronRight size={16} className="comments-group-chevron" aria-hidden="true" />
                    ) : (
                      <ChevronDown size={16} className="comments-group-chevron" aria-hidden="true" />
                    )}
                    <div className="comments-group-title-wrap">
                      <span className="comments-group-caption">
                        {formatGroupCaption(group.summary.caption)}
                      </span>
                      <span className="comments-group-meta">
                        {formatPublishedDate(group.summary.publishedAt)}
                        {' · '}
                        {showSliceNote
                          ? `Showing ${String(group.comments.length)} of ${String(group.summary.total)}`
                          : `${String(group.summary.total || group.comments.length)} ${
                              (group.summary.total || group.comments.length) === 1
                                ? 'comment'
                                : 'comments'
                            }`}
                      </span>
                    </div>
                  </div>
                  <div className="comments-group-counts">
                    {activeStatusEntries.map((status) => (
                      <Badge key={status} tone={STATUS_TONES[status]}>
                        {String(group.summary.counts[status])} {STATUS_LABELS[status].toLowerCase()}
                      </Badge>
                    ))}
                  </div>
                </button>

                {!isCollapsed ? (
                  <div className="comments-group-body">
                    <table className="comments-table">
                      <thead>
                        <tr>
                          <th>@username</th>
                          <th>Comment</th>
                          <th>When</th>
                          <th>Status</th>
                          <th>Reply sent</th>
                          <th className="comments-actions-col">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.comments.map((comment) => (
                          <tr
                            key={comment.id}
                            className="comments-row"
                            tabIndex={0}
                            onClick={() => {
                              setSelectedCommentId(comment.id);
                            }}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                setSelectedCommentId(comment.id);
                              }
                            }}
                          >
                            <td className="comments-user">@{comment.username || 'unknown'}</td>
                            <td className="comments-text-cell" title={comment.text}>
                              {comment.text || <span className="muted">—</span>}
                            </td>
                            <td className="comments-date-cell" title={formatFullDateTime(comment.commentedAt)}>
                              {formatFullDateTime(comment.commentedAt)}
                            </td>
                            <td className="comments-status-cell">
                              {renderCommentStatusBadge(comment.status)}
                            </td>
                            <td
                              className="comments-reply-cell"
                              data-empty={
                                !comment.variationText &&
                                !comment.manualReplyText &&
                                !(comment.status === 'skipped' && comment.error)
                              }
                              title={
                                comment.variationText ??
                                comment.manualReplyText ??
                                (comment.status === 'skipped' ? (comment.error ?? undefined) : undefined)
                              }
                            >
                              {comment.variationText ??
                                comment.manualReplyText ??
                                (comment.status === 'skipped' && comment.error ? comment.error : '—')}
                            </td>
                            <td className="comments-actions-col" data-empty={comment.status !== 'failed'}>
                              {comment.status === 'failed' ? (
                                <Button
                                  variant="primary"
                                  size="sm"
                                  loading={busyId === comment.id}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    void handleRetry(comment.id);
                                  }}
                                >
                                  <RotateCcw size={12} aria-hidden="true" />
                                  Retry
                                </Button>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      )}

      {items !== null && total > 0 ? (
        <div className="comments-table-panel">
          <div className="comments-pagination" style={{ borderTop: 'none' }}>
            <span>
              Showing {pageStart}–{pageEnd} of {total}
              {search.trim().length > 0 ? ` (${String(filteredItems.length)} matching search on this page)` : ''}
            </span>
            <div className="actions-row">
              <Button
                variant="secondary"
                size="sm"
                disabled={offset === 0}
                disabledReason={offset === 0 ? 'Already on the first page' : undefined}
                onClick={() => {
                  setOffset((prev) => Math.max(0, prev - PAGE_SIZE));
                }}
              >
                <ChevronLeft size={14} aria-hidden="true" />
                Previous
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={offset + PAGE_SIZE >= total}
                disabledReason={offset + PAGE_SIZE >= total ? 'Already on the last page' : undefined}
                onClick={() => {
                  setOffset((prev) => prev + PAGE_SIZE);
                }}
              >
                Next
                <ChevronRight size={14} aria-hidden="true" />
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <CommentDetailDrawer
        open={selectedComment !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedCommentId(null);
        }}
        comment={selectedComment}
        reels={reels}
        dryRun={dryRun}
        retrying={selectedComment !== null && busyId === selectedComment.id}
        onRetry={(id) => {
          void handleRetry(id);
        }}
        onReplied={async () => {
          await loadData();
          onChanged?.();
        }}
      />
    </>
  );
}
