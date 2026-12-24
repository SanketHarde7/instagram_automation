import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Play,
  RotateCcw,
  ShieldAlert,
  Square,
  WifiOff,
} from 'lucide-react';
import type { EngineStateDto } from '../../../../src/shared/types.js';
import { describeEngineNow } from '../../plainText.js';
import { Badge, Button, Skeleton } from '../index.js';

interface StatusPanelProps {
  readonly engineState: EngineStateDto | null;
  readonly nowMs: number;
  readonly busyAction: 'start' | 'stop' | 'resume' | null;
  readonly serverUnreachable: boolean;
  readonly onStartClick: () => void;
  readonly onStopClick: () => void;
  readonly onResumeClick: () => void;
}

function renderStatusBadge(
  status: EngineStateDto['status'],
  label: string,
  waitingForConnection: boolean,
) {
  if (status === 'running' && waitingForConnection) {
    return (
      <Badge tone="warn" icon={<WifiOff size={13} aria-hidden="true" />}>
        {label}
      </Badge>
    );
  }
  switch (status) {
    case 'running':
      return (
        <Badge tone="ok" icon={<CheckCircle2 size={13} aria-hidden="true" />}>
          {label}
        </Badge>
      );
    case 'cooldown':
      return (
        <Badge tone="warn" icon={<Clock size={13} aria-hidden="true" />}>
          {label}
        </Badge>
      );
    case 'paused':
      return (
        <Badge tone="warn" icon={<AlertTriangle size={13} aria-hidden="true" />}>
          {label}
        </Badge>
      );
    case 'blocked':
      return (
        <Badge tone="danger" icon={<ShieldAlert size={13} aria-hidden="true" />}>
          {label}
        </Badge>
      );
    case 'stopped':
      return (
        <Badge tone="neutral" icon={<Square size={12} aria-hidden="true" />}>
          {label}
        </Badge>
      );
  }
}

export function StatusPanel({
  engineState,
  nowMs,
  busyAction,
  serverUnreachable,
  onStartClick,
  onStopClick,
  onResumeClick,
}: StatusPanelProps) {
  if (!engineState) {
    return (
      <section className="panel panel-raised" aria-label="Engine status">
        <div className="status-panel">
          <div className="status-panel-copy">
            <Skeleton width="96px" height="22px" />
            <Skeleton width="260px" height="24px" />
            <Skeleton width="420px" height="16px" />
          </div>
          <Skeleton width="120px" height="36px" />
        </div>
      </section>
    );
  }

  const info = describeEngineNow(engineState, nowMs);
  const canStart = !engineState.running && engineState.status !== 'blocked';
  const showResume =
    !engineState.running &&
    (engineState.status === 'blocked' ||
      engineState.status === 'paused' ||
      engineState.status === 'cooldown');
  const startDisabledReason = serverUnreachable
    ? 'Reconnect to the local server before starting'
    : busyAction !== null
      ? 'Another action is still finishing'
      : undefined;

  return (
    <section className="panel panel-raised" aria-label="Engine status">
      <div className="status-panel">
        <div className="status-panel-copy">
          {renderStatusBadge(engineState.status, info.label, engineState.waitingForConnection)}
          <h2 className="status-panel-headline">{info.headline}</h2>
          <p className="status-panel-detail">{info.detail}</p>
        </div>

        <div className="status-panel-actions">
          {canStart ? (
            <Button
              variant="primary"
              loading={busyAction === 'start'}
              disabled={serverUnreachable || busyAction !== null}
              disabledReason={startDisabledReason}
              onClick={onStartClick}
            >
              <Play size={14} aria-hidden="true" />
              {engineState.dryRun ? 'Start test run' : 'Start live'}
            </Button>
          ) : null}

          {showResume ? (
            <Button
              variant="ok"
              loading={busyAction === 'resume'}
              disabled={serverUnreachable || busyAction !== null}
              disabledReason={
                serverUnreachable ? 'Reconnect to the local server before resuming' : undefined
              }
              onClick={onResumeClick}
            >
              <RotateCcw size={14} aria-hidden="true" />
              Resume
            </Button>
          ) : null}

          {engineState.running ? (
            <Button
              variant="danger"
              loading={busyAction === 'stop'}
              disabled={serverUnreachable || busyAction !== null}
              disabledReason={
                serverUnreachable ? 'Reconnect to the local server before stopping' : undefined
              }
              onClick={onStopClick}
            >
              <Square size={13} aria-hidden="true" />
              Stop
            </Button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
