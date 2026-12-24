import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Plus,
  Trash2,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { validateReplyText } from '../../../../src/shared/reply-validator.js';
import { findSimilarVariationPairs } from '../../../../src/shared/similarity.js';
import type { MatchType, ReelDto, RuleDto } from '../../../../src/shared/types.js';
import { api, fieldIssueMap, formatError } from '../../api.js';
import { formatPublishedDate, formatReelLabel } from '../../format.js';
import { explainError } from '../../plainText.js';
import {
  Button,
  Drawer,
  Input,
  Select,
  Switch,
  Textarea,
  toastError,
  toastSuccess,
} from '../index.js';
import { AiReplyHelper } from './AiReplyHelper.js';
import { ReplyPreview } from './ReplyPreview.js';

type Step = 1 | 2 | 3;

interface RuleDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly editingRule: RuleDto | null;
  readonly reels: readonly ReelDto[];
  readonly onSaved: () => Promise<void>;
}

function parseKeywords(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function RuleDrawer({
  open,
  onOpenChange,
  editingRule,
  reels,
  onSaved,
}: RuleDrawerProps) {
  const isEdit = editingRule !== null;

  const [step, setStep] = useState<Step>(1);
  const [name, setName] = useState('');
  const [reelId, setReelId] = useState<string>('');
  const [matchType, setMatchType] = useState<MatchType>('keywords');
  const [keywordsRaw, setKeywordsRaw] = useState('');
  const [fuzzyLimit, setFuzzyLimit] = useState('');
  const [priority, setPriority] = useState('0');
  const [enabled, setEnabled] = useState(true);
  const [draftReplies, setDraftReplies] = useState<string[]>(['']);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (editingRule) {
      setStep(2);
      setName(editingRule.name);
      setReelId(editingRule.reelId ?? '');
      setMatchType(editingRule.matchType);
      setKeywordsRaw(editingRule.keywords.join(', '));
      setFuzzyLimit(editingRule.fuzzyLimit === null ? '' : String(editingRule.fuzzyLimit));
      setPriority(String(editingRule.priority));
      setEnabled(editingRule.enabled);
      setDraftReplies(['']);
      setAdvancedOpen(editingRule.priority !== 0 || editingRule.fuzzyLimit !== null);
    } else {
      setStep(1);
      setName('');
      setReelId('');
      setMatchType('keywords');
      setKeywordsRaw('');
      setFuzzyLimit('');
      setPriority('0');
      setEnabled(true);
      setDraftReplies(['']);
      setAdvancedOpen(false);
    }
    setErrors({});
  }, [open, editingRule]);

  const parsedKeywords = parseKeywords(keywordsRaw);

  const nonEmptyDrafts = draftReplies
    .map((text, index) => ({ id: index, text }))
    .filter((item) => item.text.trim().length > 0);
  const similarDraftPairs = findSimilarVariationPairs(nonEmptyDrafts);

  const validateStep2 = (): boolean => {
    const next: Record<string, string> = {};
    if (name.trim().length === 0) {
      next.name = 'Give this rule a short name so you can recognize it.';
    }
    if (matchType === 'keywords' && parsedKeywords.length === 0) {
      next.keywords = 'Add at least one word to watch for, or choose Any comment.';
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const handleNext = () => {
    if (step === 1) {
      setStep(2);
      return;
    }
    if (step === 2) {
      if (!validateStep2()) return;
      setStep(3);
    }
  };

  const handleSubmit = async () => {
    if (!validateStep2()) {
      setStep(2);
      return;
    }

    const nextErrors: Record<string, string> = {};
    if (!isEdit) {
      for (const item of nonEmptyDrafts) {
        const result = validateReplyText(item.text);
        if (!result.valid) {
          nextErrors[`reply_${String(item.id)}`] = result.issues
            .map((issue) => issue.message)
            .join(' ');
        }
      }
      if (enabled && nonEmptyDrafts.length === 0) {
        nextErrors.replies =
          'Add at least one reply, or turn off "Active immediately" to save as a draft.';
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      setStep(3);
      return;
    }

    setSaving(true);
    setErrors({});
    try {
      const numericPriority = Number.isFinite(Number(priority)) ? Math.trunc(Number(priority)) : 0;
      const resolvedFuzzy = fuzzyLimit.trim().length === 0 ? null : Number(fuzzyLimit);

      if (isEdit) {
        const res = await api.updateRule(editingRule.id, {
          name: name.trim(),
          reelId: reelId.length === 0 ? null : reelId,
          matchType,
          keywords: matchType === 'keywords' ? parsedKeywords : [],
          fuzzyLimit: resolvedFuzzy,
          priority: numericPriority,
          enabled,
        });
        const matched = res.rematch.queued + res.rematch.needsReview;
        toastSuccess(
          matched > 0
            ? `Rule saved (${String(matched)} unmatched comment${matched === 1 ? '' : 's'} matched)`
            : 'Rule saved',
        );
      } else {
        const res = await api.createRule({
          name: name.trim(),
          reelId: reelId.length === 0 ? null : reelId,
          matchType,
          keywords: matchType === 'keywords' ? parsedKeywords : [],
          fuzzyLimit: resolvedFuzzy,
          priority: numericPriority,
          enabled,
          ...(nonEmptyDrafts.length > 0
            ? { variations: nonEmptyDrafts.map((item) => ({ text: item.text, enabled: true })) }
            : {}),
        });
        const matched = res.rematch.queued + res.rematch.needsReview;
        toastSuccess(
          matched > 0
            ? `Rule created (${String(matched)} unmatched comment${matched === 1 ? '' : 's'} matched)`
            : 'Rule created',
        );
      }

      onOpenChange(false);
      await onSaved();
    } catch (error) {
      const issues = fieldIssueMap(error);
      if (Object.keys(issues).length > 0) {
        const mapped: Record<string, string> = {};
        for (const [key, value] of Object.entries(issues)) {
          if (key === 'name' || key === 'keywords') {
            mapped[key] = value;
          } else if (key === 'variations') {
            mapped.replies = value;
          } else if (key.startsWith('variations.')) {
            const idx = key.split('.')[1] ?? '0';
            mapped[`reply_${idx}`] = value;
          } else {
            mapped._form = value;
          }
        }
        setErrors(mapped);
        if (mapped._form) {
          const explained = explainError(mapped._form);
          toastError(explained.summary, explained.action);
        }
      } else {
        const explained = explainError(formatError(error));
        toastError(explained.summary, explained.action);
      }
    } finally {
      setSaving(false);
    }
  };

  const renderReelStep = () => (
    <div className="drawer-section">
      <div className="reel-option-list" role="radiogroup" aria-label="Choose a reel">
        <button
          type="button"
          role="radio"
          aria-checked={reelId === ''}
          className={`reel-option${reelId === '' ? ' selected' : ''}`}
          onClick={() => {
            setReelId('');
          }}
        >
          <div>
            <div className="reel-option-title">All reels (default)</div>
            <div className="reel-option-sub">
              Used when a reel does not have its own more specific rule.
            </div>
          </div>
          {reelId === '' ? <Check size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} /> : null}
        </button>

        {reels.map((reel) => {
          const selected = reelId === reel.id;
          return (
            <button
              key={reel.id}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`reel-option${selected ? ' selected' : ''}`}
              onClick={() => {
                setReelId(reel.id);
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div className="reel-option-title">{formatReelLabel(reel)}</div>
                <div className="reel-option-sub tabular">
                  {formatPublishedDate(reel.publishedAt)} · {reel.commentsCount} comment
                  {reel.commentsCount === 1 ? '' : 's'} · {reel.tracked ? 'Tracked' : 'Not tracked'}
                </div>
              </div>
              {selected ? (
                <Check size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              ) : null}
            </button>
          );
        })}

        {reels.length === 0 ? (
          <p className="ui-field-hint" style={{ margin: 'var(--space-1) 0 0' }}>
            No reels have been found yet. You can create a rule for all reels now and attach
            specific reels later.
          </p>
        ) : null}
      </div>
    </div>
  );

  const renderConditionStep = () => (
    <div className="drawer-section">
      <Input
        label="Rule name"
        placeholder="e.g. Price inquiry"
        value={name}
        error={errors.name}
        onChange={(event) => {
          setName(event.target.value);
          if (errors.name) setErrors((prev) => ({ ...prev, name: '' }));
        }}
      />

      <div className="ui-field">
        <span className="ui-field-label">When should this rule reply?</span>
        <div className="match-type-grid" role="radiogroup" aria-label="When to reply">
          <button
            type="button"
            role="radio"
            aria-checked={matchType === 'keywords'}
            className={`reel-option${matchType === 'keywords' ? ' selected' : ''}`}
            onClick={() => {
              setMatchType('keywords');
            }}
          >
            <div>
              <div className="reel-option-title">Specific words</div>
              <div className="reel-option-sub">Match words like price or details.</div>
            </div>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={matchType === 'any'}
            className={`reel-option${matchType === 'any' ? ' selected' : ''}`}
            onClick={() => {
              setMatchType('any');
            }}
          >
            <div>
              <div className="reel-option-title">Any comment</div>
              <div className="reel-option-sub">Catch everything else on the reel.</div>
            </div>
          </button>
        </div>
      </div>

      {matchType === 'keywords' ? (
        <div className="ui-field">
          <Textarea
            label="Words to watch for"
            placeholder="price, cost, details"
            hint="Separate words or phrases with commas or new lines."
            value={keywordsRaw}
            error={errors.keywords}
            onChange={(event) => {
              setKeywordsRaw(event.target.value);
              if (errors.keywords) setErrors((prev) => ({ ...prev, keywords: '' }));
            }}
          />
          {parsedKeywords.length > 0 ? (
            <div className="rule-keywords">
              {parsedKeywords.map((kw, index) => (
                <span key={`${kw}-${String(index)}`} className="rule-keyword-chip">
                  {kw}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {isEdit ? (
        <div className="switch-row">
          <div>
            <div className="switch-row-title">Rule active</div>
            <div className="switch-row-sub">Turn off to pause matching for this rule.</div>
          </div>
          <Switch
            checked={enabled}
            label="Rule active"
            onCheckedChange={(checked) => {
              setEnabled(checked);
            }}
          />
        </div>
      ) : null}

      <div className="advanced-box">
        <button
          type="button"
          className="advanced-toggle"
          aria-expanded={advancedOpen}
          onClick={() => {
            setAdvancedOpen((prev) => !prev);
          }}
        >
          <span>Advanced</span>
          {advancedOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>

        {advancedOpen ? (
          <div className="advanced-body">
            <Input
              label="Priority"
              type="number"
              hint="Higher numbers win when two rules are at the same level."
              value={priority}
              onChange={(event) => {
                setPriority(event.target.value);
              }}
            />

            <Select
              label="Spelling tolerance"
              hint="Controls how close a misspelled comment must be before matching automatically."
              value={fuzzyLimit}
              onChange={(event) => {
                setFuzzyLimit(event.target.value);
              }}
            >
              <option value="">Automatic (recommended)</option>
              <option value="0">Strict — exact spelling only</option>
              <option value="1">Allow up to 1 letter difference</option>
              <option value="2">Allow up to 2 letters difference</option>
              <option value="3">Allow up to 3 letters difference</option>
            </Select>
          </div>
        ) : null}
      </div>
    </div>
  );

  const renderRepliesStep = () => (
    <div className="drawer-section">
      <p className="ui-field-hint" style={{ margin: 0 }}>
        Add one or more replies. The app rotates through them in order so your account stays
        natural. No phone numbers or links allowed — just ask people to check their DM.
      </p>

      {similarDraftPairs.length > 0 ? (
        <div className="banner banner-warn banner-slim" role="status">
          <div className="banner-lead" style={{ alignItems: 'center' }}>
            <AlertTriangle
              size={15}
              className="banner-icon"
              style={{ marginTop: 0 }}
              aria-hidden="true"
            />
            <span className="banner-detail" style={{ marginTop: 0, color: 'var(--text)' }}>
              Two of your replies are very similar. Try varying the wording so replies look natural.
            </span>
          </div>
        </div>
      ) : null}

      {draftReplies.map((text, index) => {
        const live = text.trim().length > 0 ? validateReplyText(text) : null;
        const liveErr =
          live && !live.valid ? live.issues.map((issue) => issue.message).join(' ') : null;
        const shownErr = errors[`reply_${String(index)}`] ?? liveErr ?? undefined;

        return (
          <div key={index} className="draft-reply-card">
            <div className="draft-reply-header">
              <span className="ui-field-label">Reply {index + 1}</span>
              {draftReplies.length > 1 ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="icon-btn"
                  aria-label={`Remove reply ${String(index + 1)}`}
                  onClick={() => {
                    setDraftReplies((prev) => prev.filter((_, idx) => idx !== index));
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </Button>
              ) : null}
            </div>

            <Textarea
              placeholder="Just sent you a DM with the details!"
              value={text}
              error={shownErr}
              onChange={(event) => {
                const value = event.target.value;
                setDraftReplies((prev) =>
                  prev.map((entry, idx) => (idx === index ? value : entry)),
                );
                if (errors.replies || errors[`reply_${String(index)}`]) {
                  setErrors((prev) => ({ ...prev, replies: '', [`reply_${String(index)}`]: '' }));
                }
              }}
            />

            <ReplyPreview text={text} boxed />
          </div>
        );
      })}

      {errors.replies ? (
        <span className="ui-field-error" role="alert">
          {errors.replies}
        </span>
      ) : null}

      <Button
        variant="secondary"
        size="sm"
        style={{ width: 'fit-content' }}
        onClick={() => {
          setDraftReplies((prev) => [...prev, '']);
        }}
      >
        <Plus size={14} aria-hidden="true" />
        Add another reply
      </Button>

      <AiReplyHelper
        existingReplies={draftReplies}
        applyLabel="Add selected to replies"
        onApply={(selectedTexts) => {
          setDraftReplies((prev) => {
            const kept = prev.filter((entry) => entry.trim().length > 0);
            return [...kept, ...selectedTexts];
          });
          setErrors((prev) => ({ ...prev, replies: '' }));
        }}
      />

      <div className="switch-row">
        <div>
          <div className="switch-row-title">Active immediately</div>
          <div className="switch-row-sub">
            Start matching comments right away (turn off to save as a draft).
          </div>
        </div>
        <Switch
          checked={enabled}
          label="Active immediately"
          onCheckedChange={(checked) => {
            setEnabled(checked);
          }}
        />
      </div>
    </div>
  );

  const renderEditAiStep = () => {
    if (!editingRule) return null;
    return (
      <div className="drawer-section">
        <p className="ui-field-hint" style={{ margin: 0 }}>
          Generate fresh variations from your saved replies or write new replies from a topic.
          Nothing is saved until you select previews and click Save selected replies.
        </p>

        <AiReplyHelper
          existingReplies={editingRule.variations.map((v) => v.text)}
          applyLabel="Save selected replies"
          onApply={async (selectedTexts) => {
            for (const text of selectedTexts) {
              await api.createVariation(editingRule.id, { text, enabled: true });
            }
            await onSaved();
          }}
        />
      </div>
    );
  };

  const footer = isEdit ? (
    <>
      <Button
        variant="secondary"
        disabled={saving}
        onClick={() => {
          onOpenChange(false);
        }}
      >
        Cancel
      </Button>
      <Button
        variant="primary"
        loading={saving}
        onClick={() => {
          void handleSubmit();
        }}
      >
        Save rule
      </Button>
    </>
  ) : (
    <>
      {step > 1 ? (
        <Button
          variant="secondary"
          disabled={saving}
          onClick={() => {
            setStep((prev) => (prev === 3 ? 2 : 1));
          }}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          Back
        </Button>
      ) : (
        <Button
          variant="secondary"
          disabled={saving}
          onClick={() => {
            onOpenChange(false);
          }}
        >
          Cancel
        </Button>
      )}
      {step < 3 ? (
        <Button variant="primary" onClick={handleNext}>
          Next
          <ArrowRight size={14} aria-hidden="true" />
        </Button>
      ) : (
        <Button
          variant="primary"
          loading={saving}
          onClick={() => {
            void handleSubmit();
          }}
        >
          Create rule
        </Button>
      )}
    </>
  );

  const drawerDescription = isEdit
    ? step === 3
      ? 'Draft and choose AI reply suggestions to add to this rule.'
      : 'Update which reel, trigger words, or advanced options this rule uses.'
    : step === 1
      ? 'Choose which reel this rule applies to.'
      : step === 2
        ? 'Decide which comments should trigger this rule.'
        : 'Write varied replies asking commenters to check their DM.';

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title={isEdit ? `Edit "${editingRule.name}"` : 'New rule'}
      description={drawerDescription}
      footer={footer}
    >
      {!isEdit ? (
        <div className="step-bar" role="tablist" aria-label="Rule setup steps">
          {(
            [
              { num: 1 as Step, label: 'Which reel' },
              { num: 2 as Step, label: 'When to reply' },
              { num: 3 as Step, label: 'Replies' },
            ] as const
          ).map((item) => (
            <button
              key={item.num}
              type="button"
              role="tab"
              aria-selected={step === item.num}
              className={`step-btn${step === item.num ? ' active' : step > item.num ? ' done' : ''}`}
              onClick={() => {
                if (item.num <= step || (step === 2 && validateStep2()) || step === 1) {
                  setStep(item.num);
                }
              }}
            >
              <span className="step-num">
                {step > item.num ? <Check size={11} /> : item.num}
              </span>
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="step-bar" style={{ gridTemplateColumns: '1fr 1fr 1fr' }}>
          <button
            type="button"
            className={`step-btn${step === 1 ? ' active' : ''}`}
            onClick={() => {
              setStep(1);
            }}
          >
            <span>Which reel</span>
          </button>
          <button
            type="button"
            className={`step-btn${step === 2 ? ' active' : ''}`}
            onClick={() => {
              setStep(2);
            }}
          >
            <span>When to reply</span>
          </button>
          <button
            type="button"
            className={`step-btn${step === 3 ? ' active' : ''}`}
            onClick={() => {
              setStep(3);
            }}
          >
            <span>AI replies</span>
          </button>
        </div>
      )}

      {step === 1 ? renderReelStep() : null}
      {step === 2 ? renderConditionStep() : null}
      {!isEdit && step === 3 ? renderRepliesStep() : null}
      {isEdit && step === 3 ? renderEditAiStep() : null}
    </Drawer>
  );
}
