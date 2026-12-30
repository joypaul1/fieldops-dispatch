import { app } from './app.js';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { deliverDueEvents } from './outbox.js';

await migrate();
const server = app.listen(config.PORT, () => console.log(`FieldOps Dispatch on http://localhost:${config.PORT}`));

let stopping = false;
let worker = Promise.resolve();
const { WEBHOOK_URL: url, WEBHOOK_SECRET: secret } = config;
if (url && secret) {
  worker = (async () => {
    while (!stopping) {
      const sent = await deliverDueEvents(url, secret).catch((error) => (console.error('[outbox]', error), 0));
      if (sent === 0) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  })();
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    stopping = true;
    server.close(async () => {
      await worker;
      await pool.end();
    });
  });
}
