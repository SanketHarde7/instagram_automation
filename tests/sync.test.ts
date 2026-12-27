import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client.js';
import { comments, engineState, rules, variations } from '../src/db/schema.js';
import { createEngine, SyncUnavailableError } from '../src/engine/engine.js';
import type { InstagramClient } from '../src/instagram/client.js';
import { InstagramTokenError } from '../src/instagram/errors.js';

function setup(failWith?: Error) {
  const { db } = createDb(':memory:');
  db.insert(rules).values({ id: 1, name: 'price', matchType: 'keywords', keywords: ['price'] }).run();
  db.insert(variations).values({ ruleId: 1, text: 'Please check your DM', position: 0 }).run();

  const posts: string[] = [];
  const answered = new Set<string>();
  let calls = 0;
  const client = {
    get: (path: string) => {
      calls += 1;
      if (failWith) return Promise.reject(failWith);
      if (path.endsWith('/comments')) {
        return Promise.resolve({
          data: ['c1', 'c2'].map((id) => ({
            id,
            text: id === 'c1' ? 'price?' : 'hello',
            username: 'someone',
            timestamp: '2026-01-01T00:00:00+0000',
            replies: { data: answered.has(id) ? [{ id: `r-${id}`, username: 'me' }] : [] },
          })),
        });
      }
      return Promise.resolve({
        data: [{ id: 'reel', media_product_type: 'REELS', comments_count: 2, timestamp: '2026-01-01T00:00:00+0000' }],
      });
    },
    getUrl: () => Promise.resolve({ data: [] }),
    post: (path: string) => {
      posts.push(path);
      return Promise.resolve({ id: 'x' });
    },
  } as unknown as InstagramClient;

  const engine = createEngine({ db, client, igUserId: '1', ownUsername: 'me', dryRun: false });
  const statuses = () =>
    Object.fromEntries(db.select().from(comments).all().map((c) => [c.id, c.status]));
  return { db, engine, posts, answered, statuses, calls: () => calls };
}

describe('manual sync while the engine is stopped', () => {
  it('fetches new comments and manual replies without sending anything', async () => {
    const { engine, posts, answered, statuses } = setup();
    expect((await engine.syncNow()).newComments).toBe(2);
    expect(statuses()).toEqual({ c1: 'queued', c2: 'unmatched' });

    answered.add('c2'); // replied by hand in the Instagram app
    expect((await engine.syncNow()).alreadyAnswered).toBe(1);
    expect(statuses()).toEqual({ c1: 'queued', c2: 'skipped' });
    expect(posts).toHaveLength(0);
    expect(engine.isRunning()).toBe(false);
  });

  it('shares one run when pressed twice', async () => {
    const once = setup();
    await once.engine.syncNow();
    const twice = setup();
    await Promise.all([twice.engine.syncNow(), twice.engine.syncNow()]);
    expect(twice.calls()).toBe(once.calls());
  });

  it('pauses on a token error and refuses while blocked', async () => {
    const broken = setup(new InstagramTokenError('bad token', { code: 190 }));
    await expect(broken.engine.syncNow()).rejects.toThrow('bad token');
    expect(broken.db.select().from(engineState).get()?.status).toBe('paused');

    const blocked = setup();
    blocked.db.update(engineState).set({ status: 'blocked' }).run();
    await expect(blocked.engine.syncNow()).rejects.toBeInstanceOf(SyncUnavailableError);
    expect(blocked.calls()).toBe(0);
  });

  it('does not report running after a restart when nothing is running', () => {
    const { db, engine } = setup();
    db.update(engineState).set({ status: 'running', shouldRun: true }).run();
    expect(engine.getStatus().state.status).toBe('stopped');
  });
});
