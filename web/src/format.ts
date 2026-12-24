import type { ReelDto } from '../../src/shared/types.js';

export function formatReelLabel(reel: ReelDto): string {
  const caption = reel.caption?.replace(/\s+/g, ' ').trim();
  if (caption && caption.length > 60) {
    return `${caption.slice(0, 60)}…`;
  }
  if (caption && caption.length > 0) {
    return caption;
  }
  return 'Untitled reel';
}

export function formatPublishedDate(iso: string | null): string {
  if (!iso) return 'Unknown date';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown date';
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function formatReelOptionLabel(reel: ReelDto): string {
  const label = formatReelLabel(reel);
  if (!reel.publishedAt) return label;
  return `${label} (${formatPublishedDate(reel.publishedAt)})`;
}

export function getReelCaptionById(reels: readonly ReelDto[], reelId: string | null): string {
  if (reelId === null) {
    return 'All reels (default)';
  }
  const found = reels.find((r) => r.id === reelId);
  return found ? formatReelLabel(found) : 'Untitled reel';
}
