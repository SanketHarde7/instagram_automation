import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  AlertTriangle,
  CheckCircle2,
  Film,
  MoreHorizontal,
  Pencil,
  Plus,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { findSimilarVariationPairs } from '../../../../src/shared/similarity.js';
import type { ReelDto, RuleDto, VariationDto } from '../../../../src/shared/types.js';
import { getReelCaptionById } from '../../format.js';
import { Badge, Button, Switch, Tooltip } from '../index.js';
import { ReplyPreview } from './ReplyPreview.js';

interface RuleCardProps {
  readonly rule: RuleDto;
  readonly reels: readonly ReelDto[];
  readonly busy: boolean;
  readonly onToggleRule: (rule: RuleDto, enabled: boolean) => void;
  readonly onEditRule: (rule: RuleDto) => void;
  readonly onDeleteRule: (rule: RuleDto) => void;
  readonly onAddReply: (rule: RuleDto) => void;
  readonly onEditReply: (rule: RuleDto, variation: VariationDto) => void;
  readonly onToggleReply: (rule: RuleDto, variation: VariationDto, enabled: boolean) => void;
  readonly onDeleteReply: (rule: RuleDto, variation: VariationDto) => void;
}

function describeSpellingTolerance(fuzzyLimit: number | null): string | null {
  if (fuzzyLimit === null) return null;
  if (fuzzyLimit === 0) return 'Exact spelling only';
  return `Up to ${String(fuzzyLimit)} letter${fuzzyLimit === 1 ? '' : 's'} off`;
}

export function RuleCard({
  rule,
  reels,
  busy,
  onToggleRule,
  onEditRule,
  onDeleteRule,
  onAddReply,
  onEditReply,
  onToggleReply,
  onDeleteReply,
}: RuleCardProps) {
  const enabledRepliesCount = rule.variations.filter((v) => v.enabled).length;
  const similarPairs = findSimilarVariationPairs(rule.variations);
  const spellingNote = describeSpellingTolerance(rule.fuzzyLimit);
  const canEnableRule = enabledRepliesCount > 0;

  return (
    <article className={`rule-card${rule.enabled ? '' : ' disabled'}`}>
      <div className="rule-card-header">
        <div className="rule-card-info">
          <div className="rule-title-row">
            <h3 className="rule-name">{rule.name}</h3>
            {rule.enabled ? (
              <Badge tone="ok" icon={<CheckCircle2 size={12} aria-hidden="true" />}>
                Active
              </Badge>
            ) : (
              <Badge tone="neutral" icon={<Square size={11} aria-hidden="true" />}>
                Paused
              </Badge>
            )}
          </div>

          <div className="rule-meta-row">
            <span className="rule-meta-item">
              <Film size={13} aria-hidden="true" />
              {getReelCaptionById(reels, rule.reelId)}
            </span>
            {rule.matchType === 'any' ? (
              <span className="rule-meta-item">
                <Sparkles size={13} aria-hidden="true" />
                Replies to any comment
              </span>
            ) : null}
            {spellingNote ? <span>· {spellingNote}</span> : null}
            {rule.priority !== 0 ? (
              <span>· Priority {rule.priority > 0 ? `+${String(rule.priority)}` : rule.priority}</span>
            ) : null}
          </div>

          {rule.matchType === 'keywords' && rule.keywords.length > 0 ? (
            <div className="rule-keywords" aria-label="Trigger words">
              {rule.keywords.map((kw) => (
                <span key={kw} className="rule-keyword-chip">
                  {kw}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div className="rule-card-controls">
          <Tooltip
            content={
              !rule.enabled && !canEnableRule
                ? 'Add at least one active reply before turning this rule on'
                : rule.enabled
                  ? 'Pause this rule'
                  : 'Turn this rule on'
            }
          >
            <span>
              <Switch
                checked={rule.enabled}
                disabled={busy || (!rule.enabled && !canEnableRule)}
                label={`Toggle ${rule.name}`}
                onCheckedChange={(checked) => {
                  onToggleRule(rule, checked);
                }}
              />
            </span>
          </Tooltip>

          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => {
              onEditRule(rule);
            }}
          >
            <Pencil size={13} aria-hidden="true" />
            Edit
          </Button>

          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="icon-btn"
                aria-label={`More actions for ${rule.name}`}
                disabled={busy}
              >
                <MoreHorizontal size={16} aria-hidden="true" />
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="ui-menu" align="end" sideOffset={4}>
                <DropdownMenu.Item
                  className="ui-menu-item"
                  onSelect={() => {
                    onAddReply(rule);
                  }}
                >
                  <Plus size={14} aria-hidden="true" />
                  Add reply
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  className="ui-menu-item"
                  onSelect={() => {
                    onEditRule(rule);
                  }}
                >
                  <Pencil size={14} aria-hidden="true" />
                  Edit rule
                </DropdownMenu.Item>
                <DropdownMenu.Separator className="ui-menu-sep" />
                <DropdownMenu.Item
                  className="ui-menu-item danger"
                  onSelect={() => {
                    onDeleteRule(rule);
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  Delete rule
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      </div>

      <div className="rule-replies-header">
        <span className="rule-replies-title">
          {rule.variations.length} {rule.variations.length === 1 ? 'reply' : 'replies'} · rotates
          automatically
        </span>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => {
            onAddReply(rule);
          }}
        >
          <Plus size={13} aria-hidden="true" />
          Add reply
        </Button>
      </div>

      {similarPairs.length > 0 ? (
        <div className="banner banner-warn banner-slim" role="status">
          <div className="banner-lead" style={{ alignItems: 'center' }}>
            <AlertTriangle
              size={15}
              className="banner-icon"
              style={{ marginTop: 0 }}
              aria-hidden="true"
            />
            <span className="banner-detail" style={{ marginTop: 0, color: 'var(--text)' }}>
              {similarPairs.length === 1
                ? 'Two replies in this rule sound very similar.'
                : `${String(similarPairs.length)} pairs of replies in this rule sound very similar.`}{' '}
              Try varying the wording to keep replies natural.
            </span>
          </div>
        </div>
      ) : null}

      {rule.variations.length === 0 ? (
        <div className="ui-field-hint">
          No replies added yet. Add a reply so this rule can be turned on.
        </div>
      ) : (
        <div className="rule-replies-list">
          {rule.variations.map((variation) => {
            const isLastActiveOnActiveRule =
              rule.enabled && variation.enabled && enabledRepliesCount <= 1;

            return (
              <div
                key={variation.id}
                className={`rule-reply-item${variation.enabled ? '' : ' disabled'}`}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <ReplyPreview
                    text={variation.text}
                    meta={`Used ${String(variation.useCount)} ${variation.useCount === 1 ? 'time' : 'times'}`}
                  />
                  {!variation.enabled ? (
                    <div className="rule-reply-stats">
                      <Badge tone="neutral" icon={<Square size={10} aria-hidden="true" />}>
                        Paused
                      </Badge>
                    </div>
                  ) : null}
                </div>

                <div className="rule-reply-actions">
                  <Tooltip
                    content={
                      isLastActiveOnActiveRule
                        ? 'An active rule needs at least one active reply'
                        : variation.enabled
                          ? 'Pause this reply'
                          : 'Use this reply'
                    }
                  >
                    <span>
                      <Switch
                        checked={variation.enabled}
                        disabled={busy || isLastActiveOnActiveRule}
                        label={`Toggle reply`}
                        onCheckedChange={(checked) => {
                          onToggleReply(rule, variation, checked);
                        }}
                      />
                    </span>
                  </Tooltip>

                  <Tooltip content="Edit reply">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="icon-btn"
                      aria-label="Edit reply"
                      disabled={busy}
                      onClick={() => {
                        onEditReply(rule, variation);
                      }}
                    >
                      <Pencil size={14} aria-hidden="true" />
                    </Button>
                  </Tooltip>

                  {isLastActiveOnActiveRule ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="icon-btn"
                      aria-label="Delete reply"
                      disabled
                      disabledReason="Cannot delete the only active reply on an active rule"
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </Button>
                  ) : (
                    <Tooltip content="Delete reply">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="icon-btn"
                        aria-label="Delete reply"
                        disabled={busy}
                        onClick={() => {
                          onDeleteReply(rule, variation);
                        }}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </Button>
                    </Tooltip>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </article>
  );
}
