import { Bell, BellOff, CheckCircle2, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import {
  getNotificationStatus,
  isDesktopNotificationsEnabled,
  requestNotificationPermission,
  sendDesktopNotification,
  setDesktopNotificationsEnabled,
  type NotificationStatus,
} from '../../notifications.js';
import { Badge, Button, Switch, toastError, toastInfo, toastSuccess } from '../index.js';

export function NotificationsCard() {
  const [permission, setPermission] = useState<NotificationStatus>(() => getNotificationStatus());
  const [enabled, setEnabled] = useState<boolean>(() => isDesktopNotificationsEnabled());
  const [requesting, setRequesting] = useState(false);

  const handleToggle = async (nextChecked: boolean) => {
    if (!nextChecked) {
      setDesktopNotificationsEnabled(false);
      setEnabled(false);
      toastInfo('Desktop alerts turned off');
      return;
    }

    if (permission === 'unsupported') {
      toastError(
        'This browser does not support desktop notifications.',
        'Keep the Dashboard tab open to spot safety alerts right away.',
      );
      return;
    }

    if (permission === 'granted') {
      setDesktopNotificationsEnabled(true);
      setEnabled(true);
      toastSuccess('Desktop alerts turned on');
      return;
    }

    setRequesting(true);
    try {
      const result = await requestNotificationPermission();
      setPermission(result);
      if (result === 'granted') {
        setDesktopNotificationsEnabled(true);
        setEnabled(true);
        toastSuccess('Desktop alerts turned on');
      } else if (result === 'denied') {
        setDesktopNotificationsEnabled(false);
        setEnabled(false);
        toastError(
          'Notifications are blocked by your browser.',
          'Allow notifications for this site in your browser address bar, then try again.',
        );
      }
    } finally {
      setRequesting(false);
    }
  };

  const handleSendTest = () => {
    const sent = sendDesktopNotification(
      'Reply Studio',
      'Desktop alerts are working. You will be notified if Instagram blocks replies or your access expires.',
    );
    if (sent) {
      toastSuccess('Test alert sent');
    } else {
      toastError(
        'Could not send the test notification.',
        'Make sure desktop alerts are turned on and allowed in your browser.',
      );
    }
  };

  return (
    <div className="switch-row">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-1)' }}>
        <div className="actions-row" style={{ gap: 'var(--space-2)' }}>
          <span className="switch-row-title">Alert me if something goes wrong</span>
          {permission === 'unsupported' ? (
            <Badge tone="neutral" icon={<BellOff size={12} aria-hidden="true" />}>
              Not supported
            </Badge>
          ) : permission === 'denied' ? (
            <Badge tone="danger" icon={<ShieldAlert size={12} aria-hidden="true" />}>
              Blocked in browser
            </Badge>
          ) : enabled ? (
            <Badge tone="ok" icon={<CheckCircle2 size={12} aria-hidden="true" />}>
              On
            </Badge>
          ) : (
            <Badge tone="neutral" icon={<BellOff size={12} aria-hidden="true" />}>
              Off
            </Badge>
          )}
        </div>
        <span className="switch-row-sub">
          If you turn this on, your computer shows a notification if Instagram restricts replies or
          your sign-in expires.
        </span>
      </div>

      <div className="actions-row">
        {enabled && permission === 'granted' ? (
          <Button variant="secondary" size="sm" onClick={handleSendTest}>
            <Bell size={13} aria-hidden="true" />
            Send test
          </Button>
        ) : null}

        <Switch
          checked={enabled}
          disabled={requesting || permission === 'unsupported' || permission === 'denied'}
          label="Alert me if something goes wrong"
          onCheckedChange={(checked) => {
            void handleToggle(checked);
          }}
        />
      </div>
    </div>
  );
}
