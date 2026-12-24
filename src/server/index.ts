import { createAiPool } from '../ai/pool.js';
import { loadEnv } from '../config/env.js';
import { createDb, resolveDbPath } from '../db/client.js';
import { createEngine } from '../engine/engine.js';
import { createInstagramClient } from '../instagram/client.js';
import { createApp } from './app.js';

async function main(): Promise<void> {
  const env = loadEnv();
  // DRY_RUN always stays on its own local file so a test can never write to the live database.
  const remote =
    !env.DRY_RUN && env.TURSO_DATABASE_URL && env.TURSO_AUTH_TOKEN
      ? { url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN }
      : null;
  const location = remote ?? resolveDbPath(env.DRY_RUN);
  const { db, close } = createDb(location);

  const client = createInstagramClient({
    accessToken: env.IG_ACCESS_TOKEN,
    apiVersion: env.GRAPH_API_VERSION,
    appId: env.IG_APP_ID,
    appSecret: env.IG_APP_SECRET,
  });

  // Engine never auto-starts on server boot; user clicks Start explicitly.
  const engine = createEngine({
    db,
    client,
    igUserId: env.IG_USER_ID,
    ownUsername: env.IG_USERNAME,
    dryRun: env.DRY_RUN,
  });

  const aiPool = createAiPool({
    keysByProvider: {
      gemini: env.GEMINI_API_KEYS,
      openrouter: env.OPENROUTER_API_KEYS,
      groq: env.GROQ_API_KEYS,
      xai: env.XAI_API_KEYS,
    },
  });

  const app = await createApp({
    db,
    engine,
    aiPool,
    allowedPort: env.PORT,
    password: env.APP_PASSWORD,
    publicUrl: env.PUBLIC_URL,
  });
  // Only a hosted server (password enforced) listens beyond this computer.
  const host = env.PUBLIC_URL ? '0.0.0.0' : '127.0.0.1';

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down cleanly...`);
    try {
      await engine.shutdown();
      await app.close();
      close();
      process.exit(0);
    } catch (error) {
      console.error('Error during shutdown:', error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await app.listen({ host, port: env.PORT });
  if (env.AUTO_RESUME) {
    await engine.autoResume();
  }
  console.log(
    `Server listening on http://${host}:${String(env.PORT)} (DRY_RUN=${String(env.DRY_RUN)}, db=${typeof location === 'string' ? location : 'Turso'})`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
