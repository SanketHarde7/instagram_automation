import { AlertCircle, Save, XCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type SubmitEvent } from 'react';
import type { ReelDto, ReelSort, SettingsDto } from '../../../src/shared/types.js';
import { api, fieldIssueMap, formatError } from '../api.js';
import {
  Button,
  Input,
  PageHeader,
  Skeleton,
  Switch,
  toastError,
  toastInfo,
  toastSuccess,
} from '../components/index.js';
import { AiProvidersCard } from '../components/settings/AiProvidersCard.js';
import { CopyFromTestCard } from '../components/settings/CopyFromTestCard.js';
import { NotificationsCard } from '../components/settings/NotificationsCard.js';
import { ReelsPanel } from '../components/settings/ReelsPanel.js';
import { explainError } from '../plainText.js';
import { useRefreshOnResume } from '../useRefreshOnResume.js';

type ReplySpeedPreset = 'normal' | 'extra_safe';

const REPLY_SPEED_PRESETS: Readonly<
  Record<ReplySpeedPreset, { readonly min: number; readonly max: number }>
> = {
  normal: { min: 30, max: 150 },
  extra_safe: { min: 90, max: 240 },
};

const DEFAULT_DAILY_LIMIT = '50';

interface SettingsFormState {
  replySpeed: ReplySpeedPreset;
  dailyLimitEnabled: boolean;
  dailyLimitValue: string;
  autoDiscover: boolean;
}

function toFormState(dto: SettingsDto): SettingsFormState {
  const isExtraSafe =
    dto.gap_min >= REPLY_SPEED_PRESETS.extra_safe.min ||
    dto.gap_max >= REPLY_SPEED_PRESETS.extra_safe.max;
  return {
    replySpeed: isExtraSafe ? 'extra_safe' : 'normal',
    dailyLimitEnabled: dto.daily_cap !== null,
    dailyLimitValue: dto.daily_cap === null ? DEFAULT_DAILY_LIMIT : String(dto.daily_cap),
    autoDiscover: dto.auto_discover,
  };
}

function isSameForm(a: SettingsFormState, b: SettingsFormState): boolean {
  return (
    a.replySpeed === b.replySpeed &&
    a.dailyLimitEnabled === b.dailyLimitEnabled &&
    (!a.dailyLimitEnabled || a.dailyLimitValue === b.dailyLimitValue) &&
    a.autoDiscover === b.autoDiscover
  );
}

interface SettingsPageProps {
  readonly onDirtyChange: (dirty: boolean) => void;
}

export function SettingsPage({ onDirtyChange }: SettingsPageProps) {
  const [savedForm, setSavedForm] = useState<SettingsFormState | null>(null);
  const [form, setForm] = useState<SettingsFormState | null>(null);
  const [reels, setReels] = useState<ReelDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [busyReelId, setBusyReelId] = useState<string | null>(null);
  const [reelSort, setReelSort] = useState<ReelSort>('newest');
  const [aiReloadKey, setAiReloadKey] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadData = useCallback(async () => {
    try {
      const [settingsData, reelList] = await Promise.all([
        api.getSettings(),
        api.getReels(reelSort),
      ]);
      const initial = toFormState(settingsData);
      setSavedForm((prev) => prev ?? initial);
      setForm((prev) => prev ?? initial);
      setReels(reelList);
      setLoadError(null);
      setNowMs(Date.now());
    } catch (err) {
      setLoadError(formatError(err));
    }
  }, [reelSort]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const isDirty = useMemo(() => {
    if (!form || !savedForm) return false;
    return !isSameForm(form, savedForm);
  }, [form, savedForm]);

  // Pick up changes saved on another device, but never overwrite edits in progress.
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;
  useRefreshOnResume(async () => {
    await loadData();
    try {
      const fresh = toFormState(await api.getSettings());
      if (!isDirtyRef.current) {
        setSavedForm(fresh);
        setForm(fresh);
      }
    } catch (err) {
      setLoadError(formatError(err));
    }
  });

  useEffect(() => {
    onDirtyChange(isDirty);
    return () => {
      onDirtyChange(false);
    };
  }, [isDirty, onDirtyChange]);

  // Warn before closing or reloading the tab with unsaved changes.
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [isDirty]);

  const handleDiscard = () => {
    if (!savedForm) return;
    setForm(savedForm);
    setFieldErrors({});
    toastInfo('Changes discarded');
  };

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form) return;

    const localErrors: Record<string, string> = {};
    let dailyCap: number | null = null;
    if (form.dailyLimitEnabled) {
      const parsedLimit = Number(form.dailyLimitValue);
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
        localErrors.daily_cap = 'Enter a whole number greater than zero.';
      } else {
        dailyCap = parsedLimit;
      }
    }

    if (Object.keys(localErrors).length > 0) {
      setFieldErrors(localErrors);
      return;
    }

    const speed = REPLY_SPEED_PRESETS[form.replySpeed];
    setSaving(true);
    setFieldErrors({});
    try {
      const updated = await api.updateSettings({
        gap_min: speed.min,
        gap_max: speed.max,
        daily_cap: dailyCap,
        auto_discover: form.autoDiscover,
      });
      const nextState = toFormState(updated);
      setSavedForm(nextState);
      setForm(nextState);
      toastSuccess('Settings saved');
    } catch (err) {
      const issues = fieldIssueMap(err);
      if (Object.keys(issues).length > 0) {
        setFieldErrors(issues);
      }
      const explained = explainError(formatError(err));
      toastError(explained.summary, explained.action);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleReel = async (reel: ReelDto, on: boolean) => {
    setBusyReelId(reel.id);
    try {
      const updated = await api.updateReel(reel.id, on);
      setReels((prev) => (prev ? prev.map((r) => (r.id === updated.id ? updated : r)) : prev));
      toastSuccess(on ? 'Replies turned on for this reel' : 'Replies turned off for this reel');
    } catch (err) {
      const explained = explainError(formatError(err));
      toastError(explained.summary, explained.action);
    } finally {
      setBusyReelId(null);
    }
  };

  return (
    <>
      <PageHeader
        title="Settings"
        purpose="Choose how fast replies go out, set simple limits, and decide which reels are On."
      />

      <CopyFromTestCard
        onCopied={async () => {
          const [freshSettings, freshReels] = await Promise.all([
            api.getSettings(),
            api.getReels(reelSort),
          ]);
          const next = toFormState(freshSettings);
          setSavedForm(next);
          setForm(next);
          setReels(freshReels);
          setAiReloadKey((prev) => prev + 1);
        }}
      />

      {loadError ? (
        <div className="banner banner-danger" role="alert">
          <div className="banner-lead">
            <XCircle size={16} className="banner-icon" aria-hidden="true" />
            <div>
              <div className="banner-title">Could not load settings</div>
              <div className="banner-detail">
                Make sure the app is still running, then try again.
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

      {!form && !loadError ? (
        <section className="panel" aria-label="Loading settings">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
            <Skeleton width="180px" height="20px" />
            <div className="settings-grid">
              <Skeleton height="64px" />
              <Skeleton height="64px" />
            </div>
            <Skeleton height="56px" />
            <Skeleton height="56px" />
          </div>
        </section>
      ) : form ? (
        <form
          className="settings-section"
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
        >
          <section className="panel" aria-label="Reply preferences">
            <div className="settings-section">
              {/* 1. Reply speed */}
              <div className="ui-field">
                <span className="switch-row-title">Reply speed</span>
                <span className="switch-row-sub">
                  If you switch to Extra safe, replies go out more slowly to keep your account
                  safer.
                </span>
                <div
                  className="match-type-grid"
                  role="radiogroup"
                  aria-label="Reply speed"
                  style={{ marginTop: 'var(--space-1)' }}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.replySpeed === 'normal'}
                    className={`reel-option${form.replySpeed === 'normal' ? ' selected' : ''}`}
                    onClick={() => {
                      setForm((prev) => (prev ? { ...prev, replySpeed: 'normal' } : prev));
                    }}
                  >
                    <div>
                      <div className="reel-option-title">Normal (default)</div>
                      <div className="reel-option-sub">30–150 seconds between replies</div>
                    </div>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.replySpeed === 'extra_safe'}
                    className={`reel-option${form.replySpeed === 'extra_safe' ? ' selected' : ''}`}
                    onClick={() => {
                      setForm((prev) => (prev ? { ...prev, replySpeed: 'extra_safe' } : prev));
                    }}
                  >
                    <div>
                      <div className="reel-option-title">Extra safe</div>
                      <div className="reel-option-sub">90–240 seconds between replies</div>
                    </div>
                  </button>
                </div>
              </div>

              {/* 2. Daily reply limit */}
              <div className="switch-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--space-3)' }}>
                  <div>
                    <div className="switch-row-title">Daily reply limit</div>
                    <div className="switch-row-sub">
                      If you turn this on, replies pause for the rest of the day once that number
                      is reached.
                    </div>
                  </div>
                  <Switch
                    checked={form.dailyLimitEnabled}
                    label="Daily reply limit"
                    onCheckedChange={(checked) => {
                      setForm((prev) =>
                        prev
                          ? {
                              ...prev,
                              dailyLimitEnabled: checked,
                              dailyLimitValue:
                                checked && prev.dailyLimitValue.trim().length === 0
                                  ? DEFAULT_DAILY_LIMIT
                                  : prev.dailyLimitValue,
                            }
                          : prev,
                      );
                      if (!checked && fieldErrors.daily_cap) {
                        setFieldErrors((prev) =>
                          Object.fromEntries(
                            Object.entries(prev).filter(([entryKey]) => entryKey !== 'daily_cap'),
                          ),
                        );
                      }
                    }}
                  />
                </div>

                {form.dailyLimitEnabled ? (
                  <div style={{ maxWidth: 220, marginTop: 'var(--space-2)' }}>
                    <Input
                      type="number"
                      min="1"
                      step="1"
                      label="Replies per day"
                      value={form.dailyLimitValue}
                      error={fieldErrors.daily_cap}
                      onChange={(event) => {
                        const value = event.target.value;
                        setForm((prev) => (prev ? { ...prev, dailyLimitValue: value } : prev));
                        if (fieldErrors.daily_cap) {
                          setFieldErrors((prev) =>
                            Object.fromEntries(
                              Object.entries(prev).filter(([entryKey]) => entryKey !== 'daily_cap'),
                            ),
                          );
                        }
                      }}
                    />
                  </div>
                ) : null}
              </div>

              {/* 3. Reply on new reels automatically */}
              <div className="switch-row">
                <div>
                  <div className="switch-row-title">Reply on new reels automatically</div>
                  <div className="switch-row-sub">
                    If you turn this off, new reels you post start Off until you switch them On
                    below.
                  </div>
                </div>
                <Switch
                  checked={form.autoDiscover}
                  label="Reply on new reels automatically"
                  onCheckedChange={(checked) => {
                    setForm((prev) => (prev ? { ...prev, autoDiscover: checked } : prev));
                  }}
                />
              </div>

              {/* 4. Alert me if something goes wrong */}
              <NotificationsCard />
            </div>
          </section>

          {/* Sticky save bar — shown ONLY when there are unsaved changes */}
          {isDirty ? (
            <div className="settings-save-bar" role="region" aria-label="Unsaved changes">
              <div className="settings-save-copy">
                <AlertCircle size={16} style={{ color: 'var(--warn)' }} aria-hidden="true" />
                <span>You have unsaved changes</span>
              </div>
              <div className="actions-row">
                <Button variant="secondary" disabled={saving} onClick={handleDiscard}>
                  Discard
                </Button>
                <Button type="submit" variant="primary" loading={saving}>
                  <Save size={14} aria-hidden="true" />
                  Save settings
                </Button>
              </div>
            </div>
          ) : null}
        </form>
      ) : null}

      <AiProvidersCard reloadKey={aiReloadKey} />

      <ReelsPanel
        reels={reels}
        reelSort={reelSort}
        busyReelId={busyReelId}
        nowMs={nowMs}
        onReelSortChange={(nextSort) => {
          setReelSort(nextSort);
        }}
        onToggleTracked={(reel, on) => {
          void handleToggleReel(reel, on);
        }}
      />
    </>
  );
}
