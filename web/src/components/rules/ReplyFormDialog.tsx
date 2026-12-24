import { AlertTriangle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { validateReplyText } from '../../../../src/shared/reply-validator.js';
import { findSimilarVariationPairs } from '../../../../src/shared/similarity.js';
import type { RuleDto, VariationDto } from '../../../../src/shared/types.js';
import { api, fieldIssueMap, formatError } from '../../api.js';
import { explainError } from '../../plainText.js';
import { Button, Dialog, Textarea, toastError, toastSuccess } from '../index.js';
import { ReplyPreview } from './ReplyPreview.js';

interface ReplyFormDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly rule: RuleDto | null;
  readonly editingVariation: VariationDto | null;
  readonly onSaved: () => Promise<void>;
}

export function ReplyFormDialog({
  open,
  onOpenChange,
  rule,
  editingVariation,
  onSaved,
}: ReplyFormDialogProps) {
  const [text, setText] = useState('');
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setText(editingVariation ? editingVariation.text : '');
      setServerError(null);
    }
  }, [open, editingVariation]);

  if (!rule) return null;

  const isEdit = editingVariation !== null;
  const liveCheck = text.trim().length > 0 ? validateReplyText(text) : null;
  const liveError =
    liveCheck && !liveCheck.valid ? liveCheck.issues.map((i) => i.message).join(' ') : null;
  const shownError = serverError ?? liveError;

  const otherReplies = rule.variations
    .filter((v) => v.id !== (editingVariation?.id ?? -1))
    .map((v) => ({ id: v.id, text: v.text }));
  const tooSimilar =
    text.trim().length > 0 &&
    findSimilarVariationPairs([...otherReplies, { id: -999, text }]).some(
      (pair) => pair.firstId === -999 || pair.secondId === -999,
    );

  const handleSave = async () => {
    const check = validateReplyText(text);
    if (!check.valid) {
      setServerError(check.issues.map((i) => i.message).join(' '));
      return;
    }

    setSaving(true);
    setServerError(null);
    try {
      if (isEdit) {
        const res = await api.updateVariation(rule.id, editingVariation.id, { text });
        const matchedCount = res.rematch.queued + res.rematch.needsReview;
        toastSuccess(
          matchedCount > 0
            ? `Reply saved (${String(matchedCount)} unmatched updated)`
            : 'Reply saved',
        );
      } else {
        const res = await api.createVariation(rule.id, { text, enabled: true });
        const matchedCount = res.rematch.queued + res.rematch.needsReview;
        toastSuccess(
          matchedCount > 0
            ? `Reply added (${String(matchedCount)} unmatched updated)`
            : 'Reply added',
        );
      }
      onOpenChange(false);
      await onSaved();
    } catch (error) {
      const issues = fieldIssueMap(error);
      if (issues.text) {
        setServerError(issues.text);
      } else {
        const explained = explainError(formatError(error));
        toastError(explained.summary, explained.action);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={isEdit ? 'Edit reply' : 'Add reply'}
      description={`For "${rule.name}". Ask them to check their DM — no phone numbers or links.`}
      footer={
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
            disabled={text.trim().length === 0 || liveError !== null}
            disabledReason={
              text.trim().length === 0
                ? 'Write a reply first'
                : liveError !== null
                  ? 'Fix the reply text before saving'
                  : undefined
            }
            onClick={() => {
              void handleSave();
            }}
          >
            {isEdit ? 'Save reply' : 'Add reply'}
          </Button>
        </>
      }
    >
      <div className="drawer-section">
        <Textarea
          label="Reply text"
          placeholder="Just sent you a DM with all the details!"
          value={text}
          error={shownError ?? undefined}
          hint="The app rotates replies automatically so comments stay natural."
          onChange={(event) => {
            setText(event.target.value);
            setServerError(null);
          }}
        />

        {tooSimilar ? (
          <div className="banner banner-warn banner-slim" role="status">
            <div className="banner-lead" style={{ alignItems: 'center' }}>
              <AlertTriangle
                size={15}
                className="banner-icon"
                style={{ marginTop: 0 }}
                aria-hidden="true"
              />
              <span className="banner-detail" style={{ marginTop: 0, color: 'var(--text)' }}>
                This looks very similar to another reply in this rule. Varying the wording helps
                keep your account safe.
              </span>
            </div>
          </div>
        ) : null}

        <div className="ui-field">
          <span className="ui-field-label">Preview</span>
          <ReplyPreview text={text} boxed />
        </div>
      </div>
    </Dialog>
  );
}
