// Daily private scheduled function (vercel.json "schedules"): delete uploaded
// markers older than 24 hours. It has no public URL; only Vercel's scheduler
// can invoke it. Idempotent: re-runs just find nothing left to delete.
import { handleSchedule } from '@vercel/schedules';
import { list, del } from '@vercel/blob';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const POST = handleSchedule(async () => {
  const cutoff = Date.now() - MAX_AGE_MS;
  let cursor;
  let deleted = 0;
  do {
    const page = await list({ prefix: 'markers/', cursor, limit: 1000 });
    const old = page.blobs.filter((b) => new Date(b.uploadedAt).getTime() < cutoff).map((b) => b.url);
    if (old.length) { await del(old); deleted += old.length; }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  console.log(`cleanup: deleted ${deleted} uploads older than 24 h`);
});
