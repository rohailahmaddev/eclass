import cron from 'node-cron';
import { prisma } from '../db/prisma.js';

export function scheduleIdempotencyCleanup() {
  cron.schedule('0 * * * *', async () => {
    const { count } = await prisma.idempotencyKey.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
    if (count) console.log(`[idempotency] purged ${count} expired keys`);
  });
}
