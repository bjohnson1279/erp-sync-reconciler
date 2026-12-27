import { buildApp } from './api/app.js';

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
const host = process.env.HOST ?? '0.0.0.0';

const app = buildApp({
  logger: process.env.LOG_LEVEL ? { level: process.env.LOG_LEVEL } : true,
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  app.log.info({ signal }, 'Received shutdown signal; closing server gracefully');
  try {
    await app.close();
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, 'Error while closing server');
    process.exit(1);
  }
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

try {
  await app.listen({ port, host });
} catch (err) {
  app.log.error({ err }, 'Failed to start server');
  process.exit(1);
}
