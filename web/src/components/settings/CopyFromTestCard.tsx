import { Copy } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { CopyFromTestStatusDto } from '../../../../src/shared/types.js';
import { api, formatError } from '../../api.js';
import { explainError } from '../../plainText.js';
import { Button, ConfirmDialog, toastError, toastSuccess } from '../index.js';

interface CopyFromTestCardProps {
  readonly onCopied: () => Promise<void>;
}

export function CopyFromTestCard({ onCopied }: CopyFromTestCardProps) {
  const [status, setStatus] = useState<CopyFromTestStatusDto | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [copying, setCopying] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      const next = await api.getCopyFromTestStatus();
      setStatus(next);
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  if (!status || status.dryRun || !status.sourceExists || !status.available) {
    return null;
  }

  const handleCopy = async () => {
    setCopying(true);
    try {
      const res = await api.copyFromTest();
      setConfirmOpen(false);
      toastSuccess(
        `Copied ${String(res.copiedRules)} rule${res.copiedRules === 1 ? '' : 's'}, ${String(res.copiedVariations)} repl${res.copiedVariations === 1 ? 'y' : 'ies'}, and ${String(res.copiedSettings)} setting${res.copiedSettings === 1 ? '' : 's'} from test mode.`,
      );
      await Promise.all([loadStatus(), onCopied()]);
    } catch (err) {
      const explained = explainError(formatError(err));
      toastError(explained.summary, explained.action);
    } finally {
      setCopying(false);
    }
  };

  return (
    <section className="panel" aria-label="Copy setup from test mode">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Copy setup from test mode</h2>
          <p className="panel-subtitle">
            Bring over your rules, reply variations, and settings (including AI provider settings)
            from test mode. Comments, activity logs, and engine state are never copied.
          </p>
        </div>
        <Button
          variant="secondary"
          onClick={() => {
            setConfirmOpen(true);
          }}
        >
          <Copy size={14} aria-hidden="true" />
          Copy from test mode
        </Button>
      </div>

      <p className="ui-field-hint" style={{ margin: 0 }}>
        Found {String(status.sourceRulesCount)} rule{status.sourceRulesCount === 1 ? '' : 's'},{' '}
        {String(status.sourceVariationsCount)} repl{status.sourceVariationsCount === 1 ? 'y' : 'ies'},
        and {String(status.sourceSettingsCount)} setting{status.sourceSettingsCount === 1 ? '' : 's'}{' '}
        ready for a one-time copy into LIVE mode.
      </p>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Copy test mode setup to LIVE?"
        description="This one-time action copies your rules, replies, and settings (including AI provider settings) into LIVE mode. No comments, activity logs, or engine blocks are copied."
        confirmLabel="Copy setup"
        loading={copying}
        onConfirm={() => {
          void handleCopy();
        }}
      >
        <div className="confirm-summary">
          <div>
            <div className="confirm-stat-label">Rules</div>
            <div className="confirm-stat-value">{status.sourceRulesCount}</div>
          </div>
          <div>
            <div className="confirm-stat-label">Replies</div>
            <div className="confirm-stat-value">{status.sourceVariationsCount}</div>
          </div>
          <div>
            <div className="confirm-stat-label">Settings</div>
            <div className="confirm-stat-value">{status.sourceSettingsCount}</div>
          </div>
        </div>
      </ConfirmDialog>
    </section>
  );
}
