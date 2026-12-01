import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

/// Finds attachments no message refers to, uploaded before `olderThan` and not held in a draft
/// since `heldBefore`: those of deleted conversations, uploads never sent, and copies no item or
/// turn's word to the user shows. It reads every item's JSON, seconds
/// on a large database with nothing yet in memory, so it runs on a thread of its own with its own
/// connection (`Store.unusedAttachments`). What is referred to is read once, not for each attachment.
const { path, olderThan, heldBefore } = workerData as { path: string; olderThan: string; heldBefore: string };
const db = new DatabaseSync(path, { readOnly: true });
const rows = db.prepare(`
  SELECT a.data FROM attachments a WHERE a.created_at < ?
    AND COALESCE(json_extract(a.data, '$.heldAt'), '') < ? AND a.id NOT IN (
    SELECT json_extract(j.value, '$.id') FROM items i, json_each(i.data, '$.data.attachments') j
      WHERE i.kind = 'user' AND json_extract(j.value, '$.id') IS NOT NULL
    UNION SELECT json_extract(j.value, '$.id') FROM items i, json_each(i.data, '$.data.media') j
      WHERE json_extract(j.value, '$.id') IS NOT NULL
    UNION SELECT json_extract(j.value, '$.id') FROM turns t, json_each(t.data, '$.alertMedia') j
      WHERE json_extract(j.value, '$.id') IS NOT NULL
    UNION SELECT json_extract(j.value, '$.id') FROM turns t, json_each(t.data, '$.input.attachments') j
      WHERE t.status = 'queued' AND json_extract(j.value, '$.id') IS NOT NULL)`
).all(olderThan, heldBefore);
db.close();
parentPort!.postMessage(rows.map(row => String(row.data)));
