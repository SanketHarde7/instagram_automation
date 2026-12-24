import { z } from 'zod';
import { fetchAllPages, type InstagramClient } from './client.js';
import { InstagramResponseError } from './errors.js';

export const COMMENT_FIELDS = 'id,text,username,timestamp,replies.limit(100){id,username}';
export const COMMENTS_PAGE_LIMIT = 100;

const rawInlineReplySchema = z.object({
  id: z.string().min(1),
  username: z.string().optional(),
  from: z
    .object({
      username: z.string().optional(),
    })
    .optional(),
});

const rawRepliesPageSchema = z.object({
  data: z.array(rawInlineReplySchema),
  paging: z
    .object({
      next: z.string().optional(),
    })
    .optional(),
});

const rawCommentSchema = z.object({
  id: z.string().min(1),
  text: z.string().default(''),
  username: z.string().default(''),
  timestamp: z.string().min(1),
  replies: rawRepliesPageSchema.optional(),
});

export interface CommentReplyRef {
  id: string;
  username: string;
}

export interface CommentItem {
  id: string;
  text: string;
  username: string;
  timestamp: Date;
  replies: CommentReplyRef[];
  repliesNextUrl: string | null;
}

function normalizeInlineReply(row: z.infer<typeof rawInlineReplySchema>): CommentReplyRef {
  return {
    id: row.id,
    username: row.username ?? row.from?.username ?? '',
  };
}

/**
 * Fetches top-level comments on a media item with field-expanded `replies` so
 * the poller can detect comments already answered by IG_USERNAME without extra
 * API calls in the common case (SPEC.md section 2 & 3).
 */
export async function listComments(
  client: InstagramClient,
  mediaId: string,
): Promise<CommentItem[]> {
  if (mediaId.trim().length === 0) {
    throw new Error('Instagram media id must not be empty');
  }

  const rows = await fetchAllPages(
    client,
    `${encodeURIComponent(mediaId)}/comments`,
    rawCommentSchema,
    {
      fields: COMMENT_FIELDS,
      limit: String(COMMENTS_PAGE_LIMIT),
    },
  );

  return rows.map((row) => ({
    id: row.id,
    text: row.text,
    username: row.username,
    timestamp: new Date(row.timestamp),
    replies: row.replies ? row.replies.data.map(normalizeInlineReply) : [],
    repliesNextUrl: row.replies?.paging?.next ?? null,
  }));
}

/**
 * Checks whether a comment already has a reply by `normalizedOwnUsername`,
 * following `replies.paging.next` only when needed and stopping early on match.
 */
export async function hasReplyByUsername(
  client: InstagramClient,
  comment: Pick<CommentItem, 'replies' | 'repliesNextUrl'>,
  normalizedOwnUsername: string,
): Promise<boolean> {
  if (
    comment.replies.some(
      (reply) => reply.username.trim().toLowerCase() === normalizedOwnUsername,
    )
  ) {
    return true;
  }

  let nextUrl = comment.repliesNextUrl;
  const seenNextUrls = new Set<string>();

  while (nextUrl) {
    if (seenNextUrls.has(nextUrl)) {
      throw new InstagramResponseError('Instagram replies pagination loop detected');
    }
    seenNextUrls.add(nextUrl);

    const page = await client.getUrl(nextUrl, rawRepliesPageSchema);
    const found = page.data.some((row) => {
      const username = row.username ?? row.from?.username ?? '';
      return username.trim().toLowerCase() === normalizedOwnUsername;
    });
    if (found) {
      return true;
    }
    nextUrl = page.paging?.next ?? null;
  }

  return false;
}
