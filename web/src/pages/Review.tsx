import { Check, CheckCircle2, RefreshCw, X, XCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { selectNextVariation } from '../../../src/engine/variations.js';
import type { CommentDto, ReelDto, RuleDto } from '../../../src/shared/types.js';
import { api, formatError } from '../api.js';
import {
  Button,
  EmptyState,
  PageHeader,
  Skeleton,
  toastError,
  toastSuccess,
} from '../components/index.js';
import { ReviewCard } from '../components/review/ReviewCard.js';
import { explainError } from '../plainText.js';
import { useRefreshOnResume } from '../useRefreshOnResume.js';

const REVIEW_POLL_MS = 5_000;
const TICK_MS = 10_000;

interface ReviewPageProps {
  readonly onChanged: () => void;
  readonly onOpenRules: () => void;
}

export function ReviewPage({ onChanged, onOpenRules }: ReviewPageProps) {
  const [items, setItems] = useState<CommentDto[] | null>(null);
  const [reels, setReels] = useState<ReelDto[]>([]);
  const [rules, setRules] = useState<RuleDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [busyCard, setBusyCard] = useState<{ id: string; action: 'approve' | 'reject' } | null>(
    null,
  );
  const [bulkBusy, setBulkBusy] = useState<'approve' | 'reject' | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadData = useCallback(async () => {
    try {
      const [commentList, reelList, ruleList] = await Promise.all([
        api.getComments({ status: 'needs_review', limit: 200 }),
        api.getReels(),
        api.getRules(),
      ]);

      const nextItems = [...commentList.items];
      setItems(nextItems);
      setReels(reelList);
      setRules(ruleList);
      setError(null);

      // Keep selection intact across auto-refresh; drop IDs that are no longer waiting.
      const visibleIds = new Set(nextItems.map((item) => item.id));
      setSelectedIds((prev) => {
        if (prev.size === 0) return prev;
        const filtered = new Set<string>();
        for (const id of prev) {
          if (visibleIds.has(id)) filtered.add(id);
        }
        return filtered.size === prev.size ? prev : filtered;
      });
      setFocusedId((prev) => {
        if (prev !== null && visibleIds.has(prev)) return prev;
        return nextItems[0]?.id ?? null;
      });
    } catch (err) {
      setError(formatError(err));
    }
  }, []);

  useEffect(() => {
    void loadData();
    const timer = window.setInterval(() => {
      void loadData();
    }, REVIEW_POLL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [loadData]);
  useRefreshOnResume(loadData);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, TICK_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const rulesById = useMemo(() => {
    const map = new Map<number, RuleDto>();
    for (const rule of rules) {
      map.set(rule.id, rule);
    }
    return map;
  }, [rules]);

  const anyBusy = busyCard !== null || bulkBusy !== null;

  const handleDecision = useCallback(
    async (id: string, decision: 'approve' | 'reject') => {
      setBusyCard({ id, action: decision });
      try {
        if (decision === 'approve') {
          await api.approveComment(id);
          toastSuccess('Reply approved');
        } else {
          await api.rejectComment(id);
          toastSuccess('Comment rejected');
        }
        await loadData();
        onChanged();
      } catch (err) {
        const explained = explainError(formatError(err));
        toastError(explained.summary, explained.action);
      } finally {
        setBusyCard(null);
      }
    },
    [loadData, onChanged],
  );

  const handleBulkDecision = async (decision: 'approve' | 'reject') => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;

    setBulkBusy(decision);
    let succeeded = 0;
    let failed = 0;

    for (const id of ids) {
      try {
        if (decision === 'approve') {
          await api.approveComment(id);
        } else {
          await api.rejectComment(id);
        }
        succeeded += 1;
      } catch {
        failed += 1;
      }
    }

    setBulkBusy(null);
    setSelectedIds(new Set());

    if (succeeded > 0) {
      const noun = succeeded === 1 ? 'comment' : 'comments';
      toastSuccess(
        decision === 'approve'
          ? `Approved ${String(succeeded)} ${noun}`
          : `Rejected ${String(succeeded)} ${noun}`,
      );
    }
    if (failed > 0) {
      toastError(
        `Could not update ${String(failed)} ${failed === 1 ? 'comment' : 'comments'}.`,
        'Refresh the page and try again.',
      );
    }

    await loadData();
    onChanged();
  };

  // Keyboard shortcuts: A = approve, R = reject, ArrowUp/ArrowDown/J/K = move focus.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!items || items.length === 0 || anyBusy) return;

      const key = event.key.toLowerCase();
      if (key === 'a' || key === 'r') {
        const activeId = focusedId ?? items[0]?.id ?? null;
        if (!activeId) return;
        event.preventDefault();
        void handleDecision(activeId, key === 'a' ? 'approve' : 'reject');
        return;
      }

      if (key === 'arrowdown' || key === 'j' || key === 'arrowup' || key === 'k') {
        const currentIndex = items.findIndex((item) => item.id === focusedId);
        const delta = key === 'arrowdown' || key === 'j' ? 1 : -1;
        const nextIndex =
          currentIndex === -1
            ? 0
            : Math.min(items.length - 1, Math.max(0, currentIndex + delta));
        const nextItem = items[nextIndex];
        if (nextItem) {
          event.preventDefault();
          setFocusedId(nextItem.id);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [items, focusedId, anyBusy, handleDecision]);

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      await loadData();
    } finally {
      setRefreshing(false);
    }
  };

  const allSelected =
    items !== null && items.length > 0 && selectedIds.size === items.length;

  return (
    <>
      <PageHeader
        title="Review"
        purpose="Check close-match comments before sending."
        actions={
          <Button
            variant="ghost"
            loading={refreshing}
            onClick={() => {
              void handleManualRefresh();
            }}
          >
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </Button>
        }
      />

      {error ? (
        <div className="banner banner-danger" role="alert">
          <div className="banner-lead">
            <XCircle size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">Could not load comments for review</div>
              <div className="banner-detail">
                Make sure the local server is still running, then click Refresh.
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

      {items !== null && items.length > 0 ? (
        <div className="review-toolbar">
          <div className="review-toolbar-left">
            <label className="review-select-label">
              <input
                type="checkbox"
                className="ui-checkbox"
                checked={allSelected}
                onChange={(event) => {
                  if (event.target.checked) {
                    setSelectedIds(new Set(items.map((item) => item.id)));
                  } else {
                    setSelectedIds(new Set());
                  }
                }}
              />
              <span className="tabular">
                {selectedIds.size > 0
                  ? `${String(selectedIds.size)} selected`
                  : `Select all (${String(items.length)})`}
              </span>
            </label>

            <span className="kbd-hint">
              <span className="kbd">J</span>/<span className="kbd">K</span> move ·{' '}
              <span className="kbd">A</span> approve · <span className="kbd">R</span> reject
            </span>
          </div>

          <div className="review-toolbar-actions">
            <Button
              variant="danger"
              size="sm"
              loading={bulkBusy === 'reject'}
              disabled={selectedIds.size === 0 || anyBusy}
              disabledReason={selectedIds.size === 0 ? 'Select at least one comment first' : undefined}
              onClick={() => {
                void handleBulkDecision('reject');
              }}
            >
              <X size={14} aria-hidden="true" />
              Reject selected
            </Button>
            <Button
              variant="ok"
              size="sm"
              loading={bulkBusy === 'approve'}
              disabled={selectedIds.size === 0 || anyBusy}
              disabledReason={selectedIds.size === 0 ? 'Select at least one comment first' : undefined}
              onClick={() => {
                void handleBulkDecision('approve');
              }}
            >
              <Check size={14} aria-hidden="true" />
              Approve selected
            </Button>
          </div>
        </div>
      ) : null}

      {items === null && !error ? (
        <div className="review-list" aria-label="Loading review queue">
          {Array.from({ length: 2 }, (_, idx) => (
            <div key={idx} className="review-card">
              <Skeleton width="180px" height="16px" />
              <Skeleton width="60%" height="20px" />
              <Skeleton height="36px" />
              <Skeleton height="54px" />
            </div>
          ))}
        </div>
      ) : items !== null && items.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon={<CheckCircle2 size={16} aria-hidden="true" />}
            title="All caught up"
            description="No comments are waiting for review right now. Close-match comments will appear here until you decide."
            action={
              <Button variant="secondary" size="sm" onClick={onOpenRules}>
                Review reply rules
              </Button>
            }
          />
        </div>
      ) : items !== null ? (
        <div className="review-list">
          {items.map((comment) => {
            const matchedRule =
              comment.matchedRuleId !== null ? rulesById.get(comment.matchedRuleId) ?? null : null;
            const nextSelection = matchedRule
              ? selectNextVariation(matchedRule.variations, matchedRule.rrIndex)
              : null;

            return (
              <ReviewCard
                key={comment.id}
                comment={comment}
                reels={reels}
                ruleName={matchedRule?.name ?? null}
                previewReplyText={nextSelection?.variation.text ?? null}
                selected={selectedIds.has(comment.id)}
                focused={focusedId === comment.id}
                busyAction={busyCard?.id === comment.id ? busyCard.action : null}
                anyBusy={anyBusy}
                nowMs={nowMs}
                onToggleSelect={(id, checked) => {
                  setSelectedIds((prev) => {
                    const next = new Set(prev);
                    if (checked) {
                      next.add(id);
                    } else {
                      next.delete(id);
                    }
                    return next;
                  });
                }}
                onFocus={() => {
                  setFocusedId(comment.id);
                }}
                onApprove={(id) => {
                  void handleDecision(id, 'approve');
                }}
                onReject={(id) => {
                  void handleDecision(id, 'reject');
                }}
                onOpenRules={onOpenRules}
              />
            );
          })}
        </div>
      ) : null}
    </>
  );
}
