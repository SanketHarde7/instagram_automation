import { Plus, Search, SlidersHorizontal, XCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReelDto, ReelSort, RuleDto, VariationDto } from '../../../src/shared/types.js';
import { api, formatError } from '../api.js';
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Input,
  PageHeader,
  Select,
  Skeleton,
  toastError,
  toastSuccess,
} from '../components/index.js';
import { ReplyFormDialog } from '../components/rules/ReplyFormDialog.js';
import { RuleCard } from '../components/rules/RuleCard.js';
import { RuleDrawer } from '../components/rules/RuleDrawer.js';
import { formatReelOptionLabel, getReelCaptionById } from '../format.js';
import { explainError } from '../plainText.js';
import { useRefreshOnResume } from '../useRefreshOnResume.js';

interface RulesPageProps {
  readonly onChanged: () => void;
}

const DEFAULT_REEL_FILTER = '__default__';

export function RulesPage({ onChanged }: RulesPageProps) {
  const [rules, setRules] = useState<RuleDto[] | null>(null);
  const [reels, setReels] = useState<ReelDto[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyRuleId, setBusyRuleId] = useState<number | null>(null);

  const [search, setSearch] = useState('');
  const [reelFilter, setReelFilter] = useState('');
  const [reelSort, setReelSort] = useState<ReelSort>('newest');

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<RuleDto | null>(null);

  const [replyDialogOpen, setReplyDialogOpen] = useState(false);
  const [replyDialogRule, setReplyDialogRule] = useState<RuleDto | null>(null);
  const [editingVariation, setEditingVariation] = useState<VariationDto | null>(null);

  const [confirmDeleteRule, setConfirmDeleteRule] = useState<RuleDto | null>(null);
  const [confirmDeleteReply, setConfirmDeleteReply] = useState<{
    rule: RuleDto;
    variation: VariationDto;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadData = useCallback(async () => {
    try {
      const [ruleList, reelList] = await Promise.all([api.getRules(), api.getReels(reelSort)]);
      setRules(ruleList);
      setReels(reelList);
      setLoadError(null);
    } catch (error) {
      setLoadError(formatError(error));
    }
  }, [reelSort]);

  useEffect(() => {
    void loadData();
  }, [loadData]);
  useRefreshOnResume(loadData);

  const handleSaved = async () => {
    await loadData();
    onChanged();
  };

  const filteredRules = useMemo(() => {
    if (!rules) return [];
    const query = search.trim().toLowerCase();

    return rules.filter((rule) => {
      if (reelFilter === DEFAULT_REEL_FILTER && rule.reelId !== null) {
        return false;
      }
      if (reelFilter !== '' && reelFilter !== DEFAULT_REEL_FILTER && rule.reelId !== reelFilter) {
        return false;
      }
      if (query.length === 0) {
        return true;
      }

      const reelCaption = getReelCaptionById(reels, rule.reelId).toLowerCase();
      return (
        rule.name.toLowerCase().includes(query) ||
        reelCaption.includes(query) ||
        rule.keywords.some((kw) => kw.toLowerCase().includes(query)) ||
        rule.variations.some((v) => v.text.toLowerCase().includes(query))
      );
    });
  }, [rules, reels, search, reelFilter]);

  const hasActiveFilters = search.trim().length > 0 || reelFilter !== '';

  const openNewRule = () => {
    setEditingRule(null);
    setDrawerOpen(true);
  };

  const openEditRule = (rule: RuleDto) => {
    setEditingRule(rule);
    setDrawerOpen(true);
  };

  const openAddReply = (rule: RuleDto) => {
    setReplyDialogRule(rule);
    setEditingVariation(null);
    setReplyDialogOpen(true);
  };

  const openEditReply = (rule: RuleDto, variation: VariationDto) => {
    setReplyDialogRule(rule);
    setEditingVariation(variation);
    setReplyDialogOpen(true);
  };

  const handleToggleRule = async (rule: RuleDto, enabled: boolean) => {
    setBusyRuleId(rule.id);
    try {
      const res = await api.updateRule(rule.id, { enabled });
      const matched = res.rematch.queued + res.rematch.needsReview;
      const base = enabled ? 'Rule turned on' : 'Rule paused';
      toastSuccess(
        matched > 0
          ? `${base} (${String(matched)} unmatched comment${matched === 1 ? '' : 's'} matched)`
          : base,
      );
      await handleSaved();
    } catch (error) {
      const explained = explainError(formatError(error));
      toastError(explained.summary, explained.action);
    } finally {
      setBusyRuleId(null);
    }
  };

  const handleToggleReply = async (rule: RuleDto, variation: VariationDto, enabled: boolean) => {
    setBusyRuleId(rule.id);
    try {
      await api.updateVariation(rule.id, variation.id, { enabled });
      toastSuccess(enabled ? 'Reply turned on' : 'Reply paused');
      await handleSaved();
    } catch (error) {
      const explained = explainError(formatError(error));
      toastError(explained.summary, explained.action);
    } finally {
      setBusyRuleId(null);
    }
  };

  const handleConfirmDeleteRule = async () => {
    if (!confirmDeleteRule) return;
    setDeleting(true);
    try {
      await api.deleteRule(confirmDeleteRule.id);
      setConfirmDeleteRule(null);
      toastSuccess('Rule deleted');
      await handleSaved();
    } catch (error) {
      const explained = explainError(formatError(error));
      toastError(explained.summary, explained.action);
    } finally {
      setDeleting(false);
    }
  };

  const handleConfirmDeleteReply = async () => {
    if (!confirmDeleteReply) return;
    setDeleting(true);
    try {
      await api.deleteVariation(confirmDeleteReply.rule.id, confirmDeleteReply.variation.id);
      setConfirmDeleteReply(null);
      toastSuccess('Reply deleted');
      await handleSaved();
    } catch (error) {
      const explained = explainError(formatError(error));
      toastError(explained.summary, explained.action);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Rules"
        purpose="Choose which comments trigger a reply and rotate varied, DM-only responses."
        actions={
          <Button variant="primary" onClick={openNewRule}>
            <Plus size={15} aria-hidden="true" />
            New rule
          </Button>
        }
      />

      {loadError ? (
        <div className="banner banner-danger" role="alert">
          <div className="banner-lead">
            <XCircle size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">Could not load rules</div>
              <div className="banner-detail">
                Make sure the local server is still running, then try again.
              </div>
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              void loadData();
            }}
          >
            Try again
          </Button>
        </div>
      ) : null}

      <div className="rules-toolbar">
        <div className="rules-search">
          <Input
            label="Search rules"
            placeholder="Search by name, word, reply, or reel…"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
            }}
          />
        </div>

        <div className="rules-filter">
          <Select
            label="Filter by reel"
            value={reelFilter}
            onChange={(event) => {
              setReelFilter(event.target.value);
            }}
          >
            <option value="">All rules</option>
            <option value={DEFAULT_REEL_FILTER}>All reels (default rules)</option>
            {reels.map((reel) => (
              <option key={reel.id} value={reel.id}>
                {formatReelOptionLabel(reel)}
              </option>
            ))}
          </Select>
        </div>

        <div className="comments-filter-sort">
          <Select
            label="Sort reels"
            value={reelSort}
            onChange={(event) => {
              setReelSort(event.target.value as ReelSort);
            }}
          >
            <option value="newest">Newest</option>
            <option value="most_comments">Most comments</option>
          </Select>
        </div>

        {rules !== null ? (
          <span className="rules-count">
            {filteredRules.length === rules.length
              ? `${String(rules.length)} ${rules.length === 1 ? 'rule' : 'rules'}`
              : `${String(filteredRules.length)} of ${String(rules.length)}`}
          </span>
        ) : null}
      </div>

      {rules === null && !loadError ? (
        <div className="rules-list" aria-label="Loading rules">
          {Array.from({ length: 2 }, (_, idx) => (
            <div key={idx} className="rule-card">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                <Skeleton width="220px" height="20px" />
                <Skeleton width="340px" height="14px" />
                <Skeleton height="56px" />
                <Skeleton height="56px" />
              </div>
            </div>
          ))}
        </div>
      ) : rules !== null && rules.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon={<SlidersHorizontal size={16} aria-hidden="true" />}
            title="No reply rules yet"
            description="Create your first rule to tell the app which comments should receive a DM-only reply."
            action={
              <Button variant="primary" size="sm" onClick={openNewRule}>
                <Plus size={14} aria-hidden="true" />
                New rule
              </Button>
            }
          />
        </div>
      ) : rules !== null && filteredRules.length === 0 && hasActiveFilters ? (
        <div className="panel">
          <EmptyState
            icon={<Search size={16} aria-hidden="true" />}
            title="No rules match your filter"
            description="Try a different search term or clear the reel filter to see all rules."
            action={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearch('');
                  setReelFilter('');
                }}
              >
                Clear filters
              </Button>
            }
          />
        </div>
      ) : (
        <div className="rules-list">
          {filteredRules.map((rule) => (
            <RuleCard
              key={rule.id}
              rule={rule}
              reels={reels}
              busy={busyRuleId === rule.id}
              onToggleRule={(target, enabled) => {
                void handleToggleRule(target, enabled);
              }}
              onEditRule={openEditRule}
              onDeleteRule={(target) => {
                setConfirmDeleteRule(target);
              }}
              onAddReply={openAddReply}
              onEditReply={openEditReply}
              onToggleReply={(targetRule, targetVariation, enabled) => {
                void handleToggleReply(targetRule, targetVariation, enabled);
              }}
              onDeleteReply={(targetRule, targetVariation) => {
                setConfirmDeleteReply({ rule: targetRule, variation: targetVariation });
              }}
            />
          ))}
        </div>
      )}

      <RuleDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        editingRule={editingRule}
        reels={reels}
        onSaved={handleSaved}
      />

      <ReplyFormDialog
        open={replyDialogOpen}
        onOpenChange={setReplyDialogOpen}
        rule={replyDialogRule}
        editingVariation={editingVariation}
        onSaved={handleSaved}
      />

      <ConfirmDialog
        open={confirmDeleteRule !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDeleteRule(null);
        }}
        title={confirmDeleteRule ? `Delete "${confirmDeleteRule.name}"?` : 'Delete rule?'}
        description="This removes the rule and all of its replies. Comments that already went out stay untouched."
        confirmLabel="Delete rule"
        confirmVariant="danger"
        loading={deleting}
        onConfirm={() => {
          void handleConfirmDeleteRule();
        }}
      />

      <ConfirmDialog
        open={confirmDeleteReply !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDeleteReply(null);
        }}
        title="Delete this reply?"
        description="It will no longer be rotated into future comments for this rule."
        confirmLabel="Delete reply"
        confirmVariant="danger"
        loading={deleting}
        onConfirm={() => {
          void handleConfirmDeleteReply();
        }}
      />
    </>
  );
}
