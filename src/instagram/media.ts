import { z } from 'zod';
import { fetchAllPages, type InstagramClient } from './client.js';

export const MEDIA_FIELDS =
  'id,caption,media_type,media_product_type,comments_count,permalink,timestamp';
export const MEDIA_PAGE_LIMIT = 100;

const rawMediaSchema = z.object({
  id: z.string().min(1),
  caption: z.string().nullish(),
  media_type: z.string().min(1),
  media_product_type: z.string().nullish(),
  comments_count: z.number().int().nonnegative().optional(),
  permalink: z.string().nullish(),
  timestamp: z.string().min(1),
});

export interface MediaItem {
  id: string;
  caption: string | null;
  mediaType: string;
  mediaProductType: string | null;
  commentsCount: number;
  permalink: string | null;
  timestamp: Date;
}

export async function listMedia(client: InstagramClient, igUserId: string): Promise<MediaItem[]> {
  if (igUserId.trim().length === 0) {
    throw new Error('Instagram user id must not be empty');
  }

  const rows = await fetchAllPages(client, `${encodeURIComponent(igUserId)}/media`, rawMediaSchema, {
    fields: MEDIA_FIELDS,
    limit: String(MEDIA_PAGE_LIMIT),
  });

  return rows.map((row) => ({
    id: row.id,
    caption: row.caption ?? null,
    mediaType: row.media_type,
    mediaProductType: row.media_product_type ?? null,
    commentsCount: row.comments_count ?? 0,
    permalink: row.permalink ?? null,
    timestamp: new Date(row.timestamp),
  }));
}
