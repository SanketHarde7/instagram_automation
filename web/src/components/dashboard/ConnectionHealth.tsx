import { AlertTriangle, CheckCircle2, Shield, ShieldAlert } from 'lucide-react';
import type { EngineStateDto } from '../../../../src/shared/types.js';
import { explainError, formatFullDateTime, formatPermissionLabel } from '../../plainText.js';
import { Badge, EmptyState, Skeleton } from '../index.js';

const EXPIRING_SOON_MS = 7 * 24 * 60 * 60 * 1000;

interface ConnectionHealthProps {
  readonly engineState: EngineStateDto | null;
  readonly nowMs: number;
}

export function ConnectionHealth({ engineState, nowMs }: ConnectionHealthProps) {
  if (!engineState) {
    return (
      <section className="panel" aria-label="Connection health">
        <div className="panel-header">
          <Skeleton width="140px" height="18px" />
          <Skeleton width="84px" height="22px" />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
          <Skeleton height="16px" />
          <Skeleton height="16px" />
          <Skeleton height="16px" />
        </div>
      </section>
    );
  }

  const { token } = engineState;
  const expiresMs = token?.expiresAt ? new Date(token.expiresAt).getTime() : null;
  const expiringSoon =
    token !== null &&
    token.isValid &&
    expiresMs !== null &&
    expiresMs - nowMs <= EXPIRING_SOON_MS;

  return (
    <section className="panel" aria-label="Connection health">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Connection health</h2>
          <p className="panel-subtitle">Instagram access and current pace.</p>
        </div>
        {!token ? (
          <Badge tone="neutral" icon={<Shield size={12} aria-hidden="true" />}>
            Not checked
          </Badge>
        ) : !token.isValid ? (
          <Badge tone="danger" icon={<ShieldAlert size={12} aria-hidden="true" />}>
            Expired
          </Badge>
        ) : !token.expiryKnown ? (
          <Badge tone="warn" icon={<AlertTriangle size={12} aria-hidden="true" />}>
            Expiry unknown
          </Badge>
        ) : expiringSoon ? (
          <Badge tone="warn" icon={<AlertTriangle size={12} aria-hidden="true" />}>
            Expiring soon
          </Badge>
        ) : (
          <Badge tone="ok" icon={<CheckCircle2 size={12} aria-hidden="true" />}>
            Healthy
          </Badge>
        )}
      </div>

      {!token ? (
        <EmptyState
          icon={<Shield size={16} aria-hidden="true" />}
          title="Connection not checked yet"
          description="Click Start above so the app can verify your Instagram access and show when it expires."
        />
      ) : (
        <dl className="health-list">
          <dt>Access expires</dt>
          <dd>
            {!token.expiryKnown
              ? 'Unknown'
              : token.expiresAt
                ? formatFullDateTime(token.expiresAt)
                : token.isValid
                  ? 'Does not expire'
                  : '—'}
          </dd>

          {!token.expiryKnown ? (
            <>
              <dt>How to check</dt>
              <dd className="muted" style={{ fontSize: 'var(--text-xs)' }}>
                Add optional IG_APP_ID and IG_APP_SECRET to .env
              </dd>
            </>
          ) : (
            <>
              <dt>Data access check</dt>
              <dd>{formatFullDateTime(token.dataAccessExpiresAt)}</dd>
            </>
          )}

          <dt>Reply pace</dt>
          <dd className="tabular">
            {engineState.gapMultiplier.toFixed(2)}×{' '}
            <span className="muted">
              {engineState.gapMultiplier > 1 ? '(slower)' : '(normal)'}
            </span>
          </dd>

          <dt>Permissions</dt>
          <dd>
            {token.scopes.length > 0 ? (
              <ul className="health-perms">
                {token.scopes.map((scope) => (
                  <li key={scope}>{formatPermissionLabel(scope)}</li>
                ))}
              </ul>
            ) : (
              '—'
            )}
          </dd>

          {token.errorMessage ? (
            <>
              <dt>Problem</dt>
              <dd style={{ color: 'var(--danger)' }}>
                {explainError(token.errorMessage).summary}
              </dd>
            </>
          ) : null}
        </dl>
      )}
    </section>
  );
}
