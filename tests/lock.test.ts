import { beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client.js';
import { comments, engineState, events, reels, rules, variations } from '../src/db/schema.js';
import { createEngine, type EngineOptions } from '../src/engine/engine.js';
import { acquireEngineLock, LOCK_TTL_MS, releaseEngineLock } from '../src/engine/lock.js';
import type { InstagramClient } from '../src/instagram/client.js';

let location: Parameters<typeof createDb>[0] = ':memory:';

function seeded() {
  const { db } = createDb(location);
  db.insert(reels).values({ id: 'r' }).run();
  db.insert(rules).values({ id: 1, name: 'x', matchType: 'any' }).run();
  db.insert(variations).values({ ruleId: 1, text: 'Please check your DM', position: 0 }).run();
  db.insert(comments)
    .values({ id: 'c1', reelId: 'r', username: 'u', text: 't', commentedAt: new Date(1), status: 'queued', matchedRuleId: 1 })
    .run();
  return db;
}

function fakeClient(posts: string[]): InstagramClient {
  return {
    get: () => Promise.resolve({ data: [] }),
    getUrl: () => Promise.resolve({ data: [] }),
    post: (path: string) => {
      posts.push(path);
      return Promise.resolve({ id: 'reply' });
    },
    debugToken: () => Promise.resolve({ data: { is_valid: true } }),
  } as unknown as InstagramClient;
}

const nap: NonNullable<EngineOptions['sleep']> = () => new Promise((resolve) => setTimeout(resolve, 5));
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
const engineFor = (db: ReturnType<typeof seeded>, posts: string[]) =>
  createEngine({ db, client: fakeClient(posts), igUserId: '1', ownUsername: 'me', dryRun: false, sleep: nap });
const state = (db: ReturnType<typeof seeded>) => db.select().from(engineState).get();

describe.each([
  ['local file driver', ':memory:'],
  ['cloud driver', { url: ':memory:', authToken: '' }],
] as const)('engine lock on the %s', (_name, target) => {
  beforeEach(() => {
    location = target;
  });

  it('allows one owner until released or expired', () => {
    const db = seeded();
    const at = new Date(1_000_000);
    expect(acquireEngineLock(db, 'a', at)).toBe(true);
    expect(acquireEngineLock(db, 'b', at)).toBe(false);
    expect(acquireEngineLock(db, 'a', at)).toBe(true);
    expect(acquireEngineLock(db, 'b', new Date(at.getTime() + LOCK_TTL_MS + 1))).toBe(true);
    releaseEngineLock(db, 'a');
    expect(state(db)?.lockOwner).toBe('b');
  });

  it('sends nothing while another copy holds the lock, then takes over', async () => {
    const db = seeded();
    const posts: string[] = [];
    acquireEngineLock(db, 'other', new Date());
    const engine = engineFor(db, posts);
    await engine.start();
    await settle();
    expect(posts).toHaveLength(0);
    releaseEngineLock(db, 'other');
    await settle();
    expect(posts).toHaveLength(1);
    await engine.stop();
    expect(state(db)?.lockOwner).toBeNull();
  });

  it('resumes after a server restart, but not after the user pressed Stop', async () => {
    const db = seeded();
    const first = engineFor(db, []);
    await first.start();
    await first.shutdown();
    const second = engineFor(db, []);
    await second.autoResume();
    expect(second.isRunning()).toBe(true);
    await second.stop();
    const third = engineFor(db, []);
    await third.autoResume();
    expect(third.isRunning()).toBe(false);
  });

  it('never auto-resumes a paused or blocked engine', async () => {
    for (const status of ['paused', 'blocked'] as const) {
      const db = seeded();
      db.update(engineState).set({ status, shouldRun: true }).run();
      const engine = engineFor(db, []);
      await engine.autoResume();
      expect(engine.isRunning()).toBe(false);
    }
  });

  it('survives a database failure and carries on', async () => {
    const db = seeded();
    const posts: string[] = [];
    let failures = 1;
    const client = fakeClient(posts);
    const engine = createEngine({
      db, client, igUserId: '1', ownUsername: 'me', dryRun: false, sleep: nap,
      now: () => {
        // The first clock read inside the running engine fails, like a lost database call.
        if (failures > 0 && engine.isRunning()) {
          failures -= 1;
          throw new Error('database unreachable');
        }
        return new Date();
      },
    });
    await engine.start();
    await settle();
    expect(failures).toBe(0);
    expect(db.select().from(events).all().some((e) => e.message.startsWith('Engine error'))).toBe(true);
    expect(posts).toHaveLength(1);
    await engine.stop();
  });
});
