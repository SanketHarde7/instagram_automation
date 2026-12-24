const PREF_KEY = 'reply-studio.desktop-notifications';

export type NotificationStatus = 'unsupported' | NotificationPermission;

export function isNotificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function getNotificationStatus(): NotificationStatus {
  if (!isNotificationSupported()) {
    return 'unsupported';
  }
  return Notification.permission;
}

export function isDesktopNotificationsEnabled(): boolean {
  if (!isNotificationSupported()) {
    return false;
  }
  try {
    return window.localStorage.getItem(PREF_KEY) === 'on' && Notification.permission === 'granted';
  } catch {
    return false;
  }
}

export function setDesktopNotificationsEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(PREF_KEY, enabled ? 'on' : 'off');
  } catch {
    // Ignore storage quota or privacy-mode errors; caller still gets toast feedback.
  }
}

export async function requestNotificationPermission(): Promise<NotificationStatus> {
  if (!isNotificationSupported()) {
    return 'unsupported';
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export function sendDesktopNotification(title: string, body: string): boolean {
  if (!isDesktopNotificationsEnabled()) {
    return false;
  }
  try {
    new Notification(title, { body });
    return true;
  } catch {
    return false;
  }
}
