import { z } from 'zod';
import { fetchAllPages, type InstagramClient } from './client.js';

export const REPLY_FIELDS = 'id,text,username,timestamp';
export const REPLIES_PAGE_LIMIT = 100;

const sendReplyResponseSchema = z.object({
  id: z.string().min(1),
});

const rawReplySchema = z.object({
  id: z.string().min(1),
  text: z.string().default(''),
  username: z.string().default(''),
  timestamp: z.string().min(1),
});

export interface ReplyResult {
  id: string;
}

export interface ReplyItem {
  id: string;
  text: string;
  username: string;
  timestamp: Date;
}

export async function sendReply(
  client: InstagramClient,
  commentId: string,
  message: string,
): Promise<ReplyResult> {
  if (commentId.trim().length === 0) {
    throw new Error('Instagram comment id must not be empty');
  }
  if (message.trim().length === 0) {
    throw new Error('Reply message must not be empty');
  }

  return client.post(`${encodeURIComponent(commentId)}/replies`, sendReplyResponseSchema, {
    message,
  });
}

/**
 * Reads direct replies on a single comment for pre-send verification (so we
 * never reply twice to manually answered comments) and crash-safety recovery.
 */
export async function listCommentReplies(
  client: InstagramClient,
  commentId: string,
): Promise<ReplyItem[]> {
  if (commentId.trim().length === 0) {
    throw new Error('Instagram comment id must not be empty');
  }

  const rows = await fetchAllPages(
    client,
    `${encodeURIComponent(commentId)}/replies`,
    rawReplySchema,
    {
      fields: REPLY_FIELDS,
      limit: String(REPLIES_PAGE_LIMIT),
    },
  );

  return rows.map((row) => ({
    id: row.id,
    text: row.text,
    username: row.username,
    timestamp: new Date(row.timestamp),
  }));
}
