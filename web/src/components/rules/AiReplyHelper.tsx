import { AlertTriangle, Check, Sparkles, XCircle } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  containsAnyDigit,
  validateReplyText,
} from '../../../../src/shared/reply-validator.js';
import { findSimilarVariationPairs } from '../../../../src/shared/similarity.js';
import type { AiGenerateMode } from '../../../../src/shared/types.js';
import { api, formatError } from '../../api.js';
import { explainError } from '../../plainText.js';
import { Button, Select, Textarea, toastError, toastSuccess } from '../index.js';
import { ReplyPreview } from './ReplyPreview.js';

interface AiSuggestionItem {
  readonly id: number;
  text: string;
  selected: boolean;
}

interface AiReplyHelperProps {
  /** Existing written replies in the rule (used as source options and duplicate baseline). */
  readonly existingReplies: readonly string[];
  /** Action label, e.g. "Add selected to replies" (draft) or "Save selected replies" (edit rule). */
  readonly applyLabel: string;
  readonly onApply: (selectedTexts: string[]) => Promise<void> | void;
}

function validateSuggestion(
  text: string,
  comparisonTexts: readonly string[],
): { error: string | null; warning: string | null } {
  const result = validateReplyText(text);
  const issues: string[] = [];
  if (!result.valid) {
    issues.push(...result.issues.map((issue) => issue.message));
  }
  if (containsAnyDigit(text)) {
    issues.push('Remove numbers/digits from AI-generated replies.');
  }
  if (issues.length > 0) {
    return { error: issues.join(' '), warning: null };
  }

  const probeItems = [
    ...comparisonTexts.map((value, idx) => ({ id: idx + 1, text: value })),
    { id: 0, text },
  ];
  const pairs = findSimilarVariationPairs(probeItems);
  const tooSimilar = pairs.some((pair) => pair.firstId === 0 || pair.secondId === 0);
  return {
    error: null,
    warning: tooSimilar ? 'Very similar to another reply. Edit the wording to make it more varied.' : null,
  };
}

export function AiReplyHelper({ existingReplies, applyLabel, onApply }: AiReplyHelperProps) {
  const cleanExisting = useMemo(
    () => existingReplies.map((entry) => entry.trim()).filter((entry) => entry.length > 0),
    [existingReplies],
  );

  const [mode, setMode] = useState<AiGenerateMode>(
    cleanExisting.length > 0 ? 'variations' : 'write',
  );
  const [sourceText, setSourceText] = useState<string>(cleanExisting[0] ?? '');
  const [count, setCount] = useState('3');
  const [generating, setGenerating] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [metaNote, setMetaNote] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<AiSuggestionItem[]>([]);

  const handleGenerate = async () => {
    const trimmed = sourceText.trim();
    if (trimmed.length === 0) {
      setError(
        mode === 'variations'
          ? 'Type or choose a reply to create variations from.'
          : 'Describe the reply topic or instruction first.',
      );
      return;
    }

    setGenerating(true);
    setError(null);
    setMetaNote(null);
    try {
      const res = await api.generateAiReplies({
        mode,
        sourceText: trimmed,
        count: Number(count),
        existingTexts: cleanExisting,
      });

      const items = res.suggestions.map((text, idx) => ({
        id: idx + 1,
        text,
        // Never auto-select or auto-save: user explicitly chooses which previews to keep.
        selected: false,
      }));
      setSuggestions(items);

      const parts: string[] = [`Generated with ${res.providerLabel}`];
      const filteredTotal = res.filtered.invalid + res.filtered.tooSimilar;
      if (filteredTotal > 0) {
        parts.push(
          `${String(filteredTotal)} filtered out (${String(res.filtered.invalid)} unsafe, ${String(res.filtered.tooSimilar)} too similar)`,
        );
      }
      if (res.attempts && res.attempts.length > 0) {
        parts.push('switched key after a provider error');
      }
      setMetaNote(`${parts.join(' · ')}.`);

      if (items.length === 0) {
        setError(
          'AI responded, but every suggestion was filtered out for safety or similarity. Try again or adjust your input.',
        );
      }
    } catch (err) {
      const msg = formatError(err);
      setError(msg);
      setSuggestions([]);
    } finally {
      setGenerating(false);
    }
  };

  const selectedItems = suggestions.filter((item) => item.selected);
  const hasInvalidSelected = selectedItems.some((item) => {
    const check = validateSuggestion(item.text, cleanExisting);
    return check.error !== null;
  });

  const handleApply = async () => {
    if (selectedItems.length === 0 || hasInvalidSelected) return;
    setApplying(true);
    try {
      await onApply(selectedItems.map((item) => item.text.trim()));
      setSuggestions((prev) => prev.filter((item) => !item.selected));
      toastSuccess(
        selectedItems.length === 1
          ? '1 reply added'
          : `${String(selectedItems.length)} replies added`,
      );
    } catch (err) {
      const explained = explainError(formatError(err));
      toastError(explained.summary, explained.action);
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="ai-helper-card">
      <div className="ai-helper-header">
        <div className="ai-helper-title">
          <Sparkles size={15} style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <span>AI reply helper</span>
        </div>
        <span className="ui-field-hint">
          Never sends commenter names or comments. Nothing saves until you pick it.
        </span>
      </div>

      <div className="ai-mode-tabs" role="tablist" aria-label="AI writing mode">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'variations'}
          className={`step-btn${mode === 'variations' ? ' active' : ''}`}
          onClick={() => {
            setMode('variations');
            if (sourceText.trim().length === 0 && cleanExisting[0]) {
              setSourceText(cleanExisting[0]);
            }
            setError(null);
          }}
        >
          Generate variations
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'write'}
          className={`step-btn${mode === 'write' ? ' active' : ''}`}
          onClick={() => {
            setMode('write');
            setError(null);
          }}
        >
          Write with AI
        </button>
      </div>

      {mode === 'variations' && cleanExisting.length > 1 ? (
        <Select
          label="Start from one of your replies"
          value={cleanExisting.includes(sourceText) ? sourceText : ''}
          onChange={(event) => {
            if (event.target.value) setSourceText(event.target.value);
          }}
        >
          <option value="">Custom text below</option>
          {cleanExisting.map((text, idx) => (
            <option key={idx} value={text}>
              {text.length > 64 ? `${text.slice(0, 64)}…` : text}
            </option>
          ))}
        </Select>
      ) : null}

      <Textarea
        label={
          mode === 'variations'
            ? 'Your reply to create variations from'
            : 'Topic or instruction'
        }
        placeholder={
          mode === 'variations'
            ? 'e.g. Hey! Check your DM, details bhej diye hai.'
            : 'e.g. Friendly Hinglish reply asking them to check DM for clinic website info'
        }
        hint="Matches your language style (Hinglish, Hindi, or English). No numbers, links, or @mentions."
        value={sourceText}
        onChange={(event) => {
          setSourceText(event.target.value);
          if (error) setError(null);
        }}
      />

      <div className="ai-controls-row">
        <div className="ai-count-select">
          <Select
            label="How many"
            value={count}
            onChange={(event) => {
              setCount(event.target.value);
            }}
          >
            {Array.from({ length: 10 }, (_, idx) => idx + 1).map((n) => (
              <option key={n} value={String(n)}>
                {String(n)}
              </option>
            ))}
          </Select>
        </div>

        <Button
          variant="secondary"
          loading={generating}
          onClick={() => {
            void handleGenerate();
          }}
        >
          <Sparkles size={14} aria-hidden="true" />
          {mode === 'variations' ? 'Generate variations' : 'Write with AI'}
        </Button>
      </div>

      {error ? (
        <div className="banner banner-danger banner-slim" role="alert">
          <div className="banner-lead">
            <XCircle size={15} className="banner-icon" aria-hidden="true" />
            <span className="banner-detail" style={{ marginTop: 0, color: 'var(--text)' }}>
              {error}
            </span>
          </div>
        </div>
      ) : null}

      {metaNote ? (
        <p className="ui-field-hint" style={{ margin: 0 }}>
          {metaNote}
        </p>
      ) : null}

      {suggestions.length > 0 ? (
        <div className="ai-suggestions-list">
          <div className="ai-suggestions-toolbar">
            <span className="ui-field-label">
              {String(selectedItems.length)} of {String(suggestions.length)} selected
            </span>
            <div className="actions-row">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  const allSelected = suggestions.every((item) => item.selected);
                  setSuggestions((prev) =>
                    prev.map((item) => ({ ...item, selected: !allSelected })),
                  );
                }}
              >
                {suggestions.every((item) => item.selected) ? 'Clear selection' : 'Select all'}
              </Button>
            </div>
          </div>

          {suggestions.map((item) => {
            const otherTexts = [
              ...cleanExisting,
              ...(mode === 'variations' && sourceText.trim().length > 0 ? [sourceText.trim()] : []),
              ...suggestions
                .filter((other) => other.id !== item.id && other.selected)
                .map((other) => other.text),
            ];
            const check = validateSuggestion(item.text, otherTexts);

            return (
              <div key={item.id} className={`ai-suggestion-card${item.selected ? ' selected' : ''}`}>
                <label className="ai-suggestion-top">
                  <input
                    type="checkbox"
                    className="ui-checkbox"
                    checked={item.selected}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setSuggestions((prev) =>
                        prev.map((entry) =>
                          entry.id === item.id ? { ...entry, selected: checked } : entry,
                        ),
                      );
                    }}
                  />
                  <span>Use suggestion #{String(item.id)}</span>
                  {item.selected && !check.error ? (
                    <Check size={14} style={{ color: 'var(--ok)', marginLeft: 'auto' }} aria-hidden="true" />
                  ) : null}
                </label>

                <Textarea
                  value={item.text}
                  error={check.error ?? undefined}
                  onChange={(event) => {
                    const value = event.target.value;
                    setSuggestions((prev) =>
                      prev.map((entry) =>
                        entry.id === item.id ? { ...entry, text: value } : entry,
                      ),
                    );
                  }}
                />

                {check.warning && !check.error ? (
                  <div className="ai-suggestion-warn">
                    <AlertTriangle size={13} aria-hidden="true" />
                    <span>{check.warning}</span>
                  </div>
                ) : null}

                <ReplyPreview text={item.text} boxed />
              </div>
            );
          })}

          <div className="actions-row" style={{ justifyContent: 'flex-end' }}>
            <Button
              variant="primary"
              size="sm"
              loading={applying}
              disabled={selectedItems.length === 0 || hasInvalidSelected}
              disabledReason={
                selectedItems.length === 0
                  ? 'Select at least one suggestion first'
                  : hasInvalidSelected
                    ? 'Fix validation errors on selected suggestions first'
                    : undefined
              }
              onClick={() => {
                void handleApply();
              }}
            >
              {applyLabel}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
