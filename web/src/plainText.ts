import type { EngineStateDto } from '../../src/shared/types.js';

export interface PlainError {
  readonly summary: string;
  readonly action: string;
}

const SCOPE_LABELS: Readonly<Record<string, string>> = {
  instagram_basic: 'Read your reels and profile info',
  instagram_manage_comments: 'Read and reply to comments',
  pages_show_list: 'Access your connected Facebook Page',
  pages_read_engagement: 'Read Page engagement data',
  business_management: 'Read connected business account info',
};

export function describeMatchReason(
  matchedKeyword: string | null,
  matchDistance: number | null,
): string {
  if (!matchedKeyword) {
    return 'Matched a rule for any comment.';
  }
  if (matchDistance === null) {
    return `Matched '${matchedKeyword}'.`;
  }
  if (matchDistance === 0) {
    return `Matched '${matchedKeyword}' exactly.`;
  }
  const letters = matchDistance === 1 ? 'letter' : 'letters';
  return `Looks like '${matchedKeyword}', but the spelling differs by ${String(matchDistance)} ${letters}.`;
}

export function formatPermissionLabel(scope: string): string {
  return SCOPE_LABELS[scope] ?? scope.replaceAll('_', ' ');
}

export function explainError(raw: string): PlainError {
  const lower = raw.toLowerCase();

  if (lower.includes('368') || lower.includes('action block') || lower.includes('temporarily blocked')) {
    return {
      summary: 'Instagram temporarily blocked replies on your account to protect against spam.',
      action:
        'Everything is stopped automatically. Wait for the restriction to clear on Instagram, then click Resume when you are ready (replies will run at a slower, safer pace afterward).',
    };
  }

  if (lower.includes('190') || lower.includes('token') || lower.includes('session expired')) {
    return {
      summary: 'Your Instagram sign-in has expired or is no longer valid.',
      action:
        'Update your access token in the app settings file (.env), restart the server, and click Resume.',
    };
  }

  if (
    lower.includes('rate limit') ||
    /\bcode\s*(?:4|17|32|613|80002)\b/i.test(raw) ||
    lower.includes('too many calls')
  ) {
    return {
      summary: 'Instagram asked us to slow down because too many requests were sent recently.',
      action:
        'No action needed — the app paused automatically and will continue once the cooldown timer finishes.',
    };
  }

  if (lower.includes('timed out') || lower.includes('timeout')) {
    return {
      summary: 'Instagram took too long to respond.',
      action: 'Check your internet connection. The app will verify before retrying any reply so nothing is sent twice.',
    };
  }

  if (
    lower.includes('network') ||
    lower.includes('fetch failed') ||
    lower.includes('socket') ||
    lower.includes('econnreset')
  ) {
    return {
      summary: 'Could not reach Instagram over the internet.',
      action: 'Check your internet connection and click Refresh. No duplicate replies will be sent.',
    };
  }

  if (lower.includes('failed to fetch') || lower.includes('http 5')) {
    return {
      summary: 'The local app server could not be reached right now.',
      action: 'Make sure the server is still running, then click Refresh.',
    };
  }

  const cleaned = raw.replace(/^\[DRY_RUN\]\s*/i, '').trim();
  return {
    summary: cleaned || 'Something unexpected went wrong.',
    action: 'Check Recent activity for details, then try again.',
  };
}

export function formatActivityMessage(raw: string): string {
  const isDryRun = raw.startsWith('[DRY_RUN]');
  const withoutPrefix = raw.replace(/^\[DRY_RUN\]\s*/i, '').trim();

  if (/^simulated reply to comment/i.test(withoutPrefix)) {
    return 'Simulated a reply (test mode — nothing posted to Instagram).';
  }
  if (/^replied to comment/i.test(withoutPrefix)) {
    return 'Sent a reply on Instagram.';
  }
  if (/confirmed existing reply/i.test(withoutPrefix)) {
    return 'Found a reply that had already posted on Instagram and marked it done.';
  }
  if (/could not verify reply/i.test(withoutPrefix)) {
    return 'Could not confirm whether a reply posted. Holding it safely instead of retrying blindly.';
  }
  if (/rate limit hit/i.test(withoutPrefix)) {
    return 'Instagram asked us to slow down. Waiting before sending more replies.';
  }
  if (/action block/i.test(withoutPrefix)) {
    return 'Instagram temporarily blocked replies. Stopped automatically until you choose to resume.';
  }
  if (/token (error|invalid)/i.test(withoutPrefix)) {
    return 'Instagram sign-in needs attention. Update your access token and resume.';
  }
  if (/cooldown finished/i.test(withoutPrefix)) {
    return 'Cooldown finished. Continuing safely at a slower pace.';
  }
  if (/manually resumed after block/i.test(withoutPrefix)) {
    return 'Resumed after Instagram restriction. Using a slower, safer pace.';
  }
  if (/re-queued .* leftover sending/i.test(withoutPrefix)) {
    return 'Put interrupted test replies back in the queue.';
  }
  if (/blocked unsafe reply text/i.test(withoutPrefix)) {
    return 'Stopped a reply from sending because it contained a phone number, link, or invalid text.';
  }

  return isDryRun ? `${withoutPrefix} (test mode)` : withoutPrefix;
}

export function formatRelativeTime(iso: string | null, nowMs: number): string {
  if (!iso) return '—';
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return '—';

  const diffSec = Math.round((nowMs - target) / 1000);
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${String(diffSec)}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${String(diffMin)}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${String(diffHr)}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function formatFullDateTime(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function formatCountdown(isoTarget: string | null, nowMs: number): string {
  if (!isoTarget) return 'Soon';
  const remainingSec = Math.max(0, Math.ceil((new Date(isoTarget).getTime() - nowMs) / 1000));
  if (remainingSec === 0) return 'Resuming shortly';
  const hours = Math.floor(remainingSec / 3600);
  const minutes = Math.floor((remainingSec % 3600) / 60);
  const seconds = remainingSec % 60;
  if (hours > 0) {
    return `${String(hours)}h ${String(minutes)}m`;
  }
  if (minutes > 0) {
    return `${String(minutes)}m ${String(seconds).padStart(2, '0')}s`;
  }
  return `${String(seconds)}s`;
}

export function describeEngineNow(
  state: EngineStateDto,
  nowMs: number,
): {
  readonly label: string;
  readonly headline: string;
  readonly detail: string;
  readonly nextReplyLabel: string;
  readonly nextReplyValue: string;
  readonly paceNote: string | null;
} {
  const paceNote =
    state.slowRepliesLeft > 0
      ? `Slower pace active for the next ${String(state.slowRepliesLeft)} ${state.slowRepliesLeft === 1 ? 'reply' : 'replies'}`
      : state.blockUntil && new Date(state.blockUntil).getTime() > nowMs
        ? `Extra-safe pace until ${formatFullDateTime(state.blockUntil)}`
        : null;

  if (state.status === 'blocked') {
    return {
      label: 'Blocked',
      headline: 'Paused by Instagram restriction',
      detail:
        'Replies are stopped and will never restart on their own. Wait for the restriction to lift, then resume manually.',
      nextReplyLabel: 'Next reply',
      nextReplyValue: 'Waiting for you',
      paceNote,
    };
  }

  if (state.status === 'paused') {
    const lowerErr = state.lastError?.toLowerCase() ?? '';
    const isCheckApiPause = lowerErr.includes('different comments');
    const isSendFailurePause = lowerErr.includes('consecutive');
    return {
      label: 'Needs attention',
      headline: isCheckApiPause
        ? 'Paused after repeated reply check errors'
        : isSendFailurePause
          ? 'Paused after repeated send failures'
          : 'Paused — sign-in needs attention',
      detail: isCheckApiPause
        ? '3 different comments in a row failed the pre-send reply check with an Instagram API error. Check Recent activity, then click Resume.'
        : isSendFailurePause
          ? 'Replies stopped automatically after 3 failed sends in a row. Check Recent activity, fix the problem, then click Resume.'
          : 'Replies are on hold until your Instagram connection is valid again. Check the connection card below.',
      nextReplyLabel: 'Next reply',
      nextReplyValue: 'On hold',
      paceNote,
    };
  }

  if (state.running && state.status === 'running' && state.waitingForConnection) {
    return {
      label: 'Waiting for connection',
      headline: 'Waiting for connection',
      detail:
        'Could not reach Instagram to verify replies. No comments were marked failed — sending is paused with growing backoff until Instagram responds.',
      nextReplyLabel: 'Retrying in',
      nextReplyValue: formatCountdown(state.nextReplyAt, nowMs),
      paceNote,
    };
  }

  if (state.status === 'cooldown') {
    return {
      label: 'Cooling down',
      headline: 'Taking a breather',
      detail:
        'Instagram asked us to slow down. Replies will pick back up automatically when the timer reaches zero.',
      nextReplyLabel: 'Resumes in',
      nextReplyValue: formatCountdown(state.pausedUntil, nowMs),
      paceNote,
    };
  }

  if (state.running) {
    if (state.counts.sending > 0) {
      return {
        label: 'Running',
        headline: state.dryRun ? 'Simulating a reply' : 'Sending a reply now',
        detail: state.dryRun
          ? 'Test mode is walking through the queue without posting anything to Instagram.'
          : 'Waiting for Instagram to confirm the current reply before pacing the next one.',
        nextReplyLabel: 'Next reply',
        nextReplyValue: 'After this one',
        paceNote,
      };
    }

    if (state.counts.queued > 0) {
      const count = state.counts.queued;
      return {
        label: 'Running',
        headline: state.dryRun ? 'Working through test queue' : 'Replying slowly to your reels',
        detail: `${String(count)} ${count === 1 ? 'comment is' : 'comments are'} waiting. Each reply is spaced out at a random pace to keep your account safe.`,
        nextReplyLabel: 'Next reply',
        nextReplyValue: 'Paced automatically',
        paceNote,
      };
    }

    return {
      label: 'Running',
      headline: 'Watching for new comments',
      detail:
        'Your queue is clear. New comments on tracked reels are checked automatically in the background.',
      nextReplyLabel: 'Next reply',
      nextReplyValue: 'None waiting',
      paceNote,
    };
  }

  return {
    label: 'Stopped',
    headline: 'Ready when you are',
    detail: state.dryRun
      ? 'Test mode is active. Starting will simulate replies safely without posting to Instagram.'
      : 'Nothing is being sent right now. Your queue stays saved until you press Start. Press Sync to fetch new comments and your own replies.',
    nextReplyLabel: 'Next reply',
    nextReplyValue: state.counts.queued > 0 ? `${String(state.counts.queued)} queued` : 'Engine stopped',
    paceNote,
  };
}
