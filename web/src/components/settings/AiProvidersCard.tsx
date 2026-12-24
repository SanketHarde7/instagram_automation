import { AlertTriangle, CheckCircle2, PlugZap, Save, Sparkles, XCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AiProviderId,
  AiProviderStatusDto,
  AiTestResponseDto,
} from '../../../../src/shared/types.js';
import { api, formatError } from '../../api.js';
import { explainError } from '../../plainText.js';
import {
  Badge,
  Button,
  Input,
  Skeleton,
  Switch,
  toastError,
  toastInfo,
  toastSuccess,
} from '../index.js';

interface ProviderDraft {
  enabled: boolean;
  model: string;
}

interface AiProvidersCardProps {
  readonly reloadKey?: number;
}

export function AiProvidersCard({ reloadKey = 0 }: AiProvidersCardProps) {
  const [providers, setProviders] = useState<AiProviderStatusDto[] | null>(null);
  const [savedDrafts, setSavedDrafts] = useState<Record<string, ProviderDraft>>({});
  const [drafts, setDrafts] = useState<Record<string, ProviderDraft>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<AiProviderId | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<AiProviderId, AiTestResponseDto>>>({});

  const applyServerState = (list: readonly AiProviderStatusDto[]) => {
    const nextDrafts: Record<string, ProviderDraft> = {};
    for (const entry of list) {
      nextDrafts[entry.id] = { enabled: entry.enabled, model: entry.model };
    }
    setProviders([...list]);
    setSavedDrafts(nextDrafts);
    setDrafts(nextDrafts);
  };

  const loadProviders = useCallback(async () => {
    try {
      const res = await api.getAiProviders();
      applyServerState(res.providers);
      setLoadError(null);
    } catch (err) {
      setLoadError(formatError(err));
    }
  }, []);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders, reloadKey]);

  const isDirty = useMemo(() => {
    if (!providers) return false;
    return providers.some((p) => {
      const current = drafts[p.id];
      const saved = savedDrafts[p.id];
      if (!current || !saved) return false;
      return current.enabled !== saved.enabled || current.model !== saved.model;
    });
  }, [providers, drafts, savedDrafts]);

  const updateDraft = (id: AiProviderId, patch: Partial<ProviderDraft>) => {
    setDrafts((prev) => {
      const existing = prev[id] ?? { enabled: false, model: '' };
      return {
        ...prev,
        [id]: { ...existing, ...patch },
      };
    });
    if (fieldErrors[id]) {
      setFieldErrors((prev) =>
        Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id)),
      );
    }
  };

  const handleSave = async () => {
    if (!providers) return;

    const nextErrors: Record<string, string> = {};
    const payload = providers.map((p) => {
      const draft = drafts[p.id] ?? { enabled: false, model: '' };
      const model = draft.model.trim();
      if (draft.enabled && model.length === 0) {
        nextErrors[p.id] = 'Enter a model ID before enabling this provider.';
      }
      return {
        id: p.id,
        enabled: draft.enabled,
        model,
      };
    });

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      return;
    }

    setSaving(true);
    setFieldErrors({});
    try {
      const res = await api.updateAiProviders(payload);
      applyServerState(res.providers);
      toastSuccess('AI provider settings saved');
    } catch (err) {
      const explained = explainError(formatError(err));
      toastError(explained.summary, explained.action);
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (provider: AiProviderStatusDto) => {
    const draft = drafts[provider.id] ?? { enabled: false, model: '' };
    const model = draft.model.trim();
    if (model.length === 0) {
      setFieldErrors((prev) => ({
        ...prev,
        [provider.id]: 'Enter a model ID to test this provider.',
      }));
      return;
    }

    setTestingId(provider.id);
    try {
      const res = await api.testAiProvider({ providerId: provider.id, model });
      setTestResults((prev) => ({ ...prev, [provider.id]: res }));
      if (res.ok) {
        toastSuccess(`${provider.label} connection works`);
      } else {
        toastError(`${provider.label} test failed`, res.error ?? 'Check your model ID and API key.');
      }
      // Refresh key status after a test call.
      const refreshed = await api.getAiProviders();
      setProviders([...refreshed.providers]);
    } catch (err) {
      const explained = explainError(formatError(err));
      toastError(explained.summary, explained.action);
    } finally {
      setTestingId(null);
    }
  };

  return (
    <section className="panel" aria-label="AI reply writer">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">AI reply writer</h2>
          <p className="panel-subtitle">
            Optional providers for generating reply variations inside the rule drawer. API keys live
            only in .env (comma-separated for multiple keys) and are never stored or sent to the UI.
          </p>
        </div>
        <Sparkles size={16} className="muted" aria-hidden="true" />
      </div>

      {loadError ? (
        <div className="banner banner-danger" role="alert">
          <div className="banner-lead">
            <XCircle size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">Could not load AI provider settings</div>
              <div className="banner-detail">{explainError(loadError).action}</div>
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              void loadProviders();
            }}
          >
            Try again
          </Button>
        </div>
      ) : providers === null ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
          <Skeleton height="68px" />
          <Skeleton height="68px" />
        </div>
      ) : (
        <div className="settings-section">
          <div className="ai-providers-list">
            {providers.map((provider) => {
              const draft = drafts[provider.id] ?? { enabled: false, model: '' };
              const testResult = testResults[provider.id];
              const hasKeys = provider.keyCount > 0;

              return (
                <div key={provider.id} className="ai-provider-row">
                  <div className="ai-provider-top">
                    <div className="ai-provider-title-group">
                      <span className="ai-provider-name">{provider.label}</span>
                      {hasKeys ? (
                        <Badge
                          tone={provider.keysOnCooldown === provider.keyCount ? 'warn' : 'ok'}
                          icon={
                            provider.keysOnCooldown === provider.keyCount ? (
                              <AlertTriangle size={12} aria-hidden="true" />
                            ) : (
                              <CheckCircle2 size={12} aria-hidden="true" />
                            )
                          }
                        >
                          {String(provider.keyCount)} key{provider.keyCount === 1 ? '' : 's'} in .env
                          {provider.keysOnCooldown > 0
                            ? ` (${String(provider.keysOnCooldown)} taking a short break)`
                            : ''}
                        </Badge>
                      ) : (
                        <Badge tone="neutral">No keys in .env</Badge>
                      )}
                    </div>

                    <Switch
                      checked={draft.enabled}
                      label={`Enable ${provider.label}`}
                      disabled={!hasKeys && !draft.enabled}
                      onCheckedChange={(checked) => {
                        updateDraft(provider.id, { enabled: checked });
                      }}
                    />
                  </div>

                  <div className="ai-provider-controls">
                    <div className="ai-provider-model">
                      <Input
                        label="Model ID"
                        placeholder="Type the model ID from this provider's docs"
                        hint={
                          hasKeys
                            ? `Uses ${provider.envVar} from .env`
                            : `Add ${provider.envVar} to .env and restart the server`
                        }
                        value={draft.model}
                        error={fieldErrors[provider.id]}
                        onChange={(event) => {
                          updateDraft(provider.id, { model: event.target.value });
                        }}
                      />
                    </div>

                    <Button
                      variant="secondary"
                      size="sm"
                      loading={testingId === provider.id}
                      disabled={!hasKeys}
                      disabledReason={!hasKeys ? `Add ${provider.envVar} to .env first` : undefined}
                      onClick={() => {
                        void handleTest(provider);
                      }}
                    >
                      <PlugZap size={13} aria-hidden="true" />
                      Test connection
                    </Button>
                  </div>

                  {testResult ? (
                    <div
                      className={`ai-test-result ${testResult.ok ? 'ok' : 'error'}`}
                      role={testResult.ok ? 'status' : 'alert'}
                    >
                      {testResult.ok ? (
                        <>
                          <CheckCircle2 size={14} aria-hidden="true" />
                          <span>
                            Connected using key #{String(testResult.keyNumber ?? 1)} of{' '}
                            {String(testResult.totalKeys ?? provider.keyCount)}
                            {testResult.latencyMs !== undefined
                              ? ` (${String(testResult.latencyMs)} ms)`
                              : ''}
                          </span>
                        </>
                      ) : (
                        <>
                          <XCircle size={14} aria-hidden="true" />
                          <span>
                            {testResult.error ?? 'Connection failed.'}
                            {testResult.attempts && testResult.attempts.length > 0
                              ? ` — ${testResult.attempts.join(' | ')}`
                              : ''}
                          </span>
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>

          {isDirty ? (
            <div className="actions-row" style={{ justifyContent: 'flex-end' }}>
              <Button
                variant="secondary"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setDrafts(savedDrafts);
                  setFieldErrors({});
                  toastInfo('AI settings changes discarded');
                }}
              >
                Discard
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={saving}
                onClick={() => {
                  void handleSave();
                }}
              >
                <Save size={14} aria-hidden="true" />
                Save AI settings
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
