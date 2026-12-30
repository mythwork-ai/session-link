import type { Env } from "../env";
import { log } from "../http";
import { EXPORT_ROWS, DELIVERY_RETENTION_MS, EVENT_RETENTION_MS } from "../safety/limits";

/** Nightly full snapshot to R2 (updates, notes, questions and roster, never tokens). Runs before purge so rows expiring today appear in at least one snapshot. */
export async function exportAll(env: Env, now: number, rowsPerFile = EXPORT_ROWS): Promise<string> {
  const [authors, notes, questions, answers] = await Promise.all([
    env.LEDGER_DB.prepare("SELECT id, display_name, role, created_at, revoked_at FROM authors ORDER BY id").all(),
    env.LEDGER_DB.prepare("SELECT * FROM notes ORDER BY created_at").all(),
    env.LEDGER_DB.prepare("SELECT * FROM questions ORDER BY created_at").all(),
    env.LEDGER_DB.prepare("SELECT * FROM answers ORDER BY answered_at").all(),
  ]);
  const lines = [
    ...authors.results.map((row) => JSON.stringify({ table: "authors", row })),
    ...notes.results.map((row) => JSON.stringify({ table: "notes", row })),
    ...questions.results.map((row) => JSON.stringify({ table: "questions", row })),
    ...answers.results.map((row) => JSON.stringify({ table: "answers", row })),
  ];
  const day = `exports/${new Date(now).toISOString().slice(0, 10)}`;
  const put = (key: string, all: string[]) => env.EXPORTS.put(key, all.join("\n") + "\n", { httpMetadata: { contentType: "application/x-ndjson" } });
  // A year of updates may not fit in the Worker's memory, and the purge waits for this: a file per EXPORT_ROWS of them.
  let after = "";
  for (let file = 1; ; file++) {
    const { results } = await env.LEDGER_DB.prepare("SELECT * FROM updates WHERE id > ? ORDER BY id LIMIT ?").bind(after, rowsPerFile).all<{ id: string }>();
    const updates = results.map((row) => JSON.stringify({ table: "updates", row }));
    if (file === 1) await put(`${day}.jsonl`, [...lines, ...updates]);
    else if (updates.length) await put(`${day}-${file}.jsonl`, updates);
    if (results.length < rowsPerFile) return `${day}.jsonl`;
    after = results.at(-1)!.id;
  }
}

/** Hard-deletes expired rows, events past retention, and old delivery IDs. Filtering alone would keep them forever. */
export async function purge(env: Env, now: number): Promise<{ updates: number; events: number; deliveries: number; notes: number; questions: number }> {
  const [u, e, d, n, , q] = await env.LEDGER_DB.batch([
    env.LEDGER_DB.prepare("DELETE FROM updates WHERE expires_at IS NOT NULL AND expires_at <= ?").bind(now),
    // Access changes are the audit trail for who could see what; keep them.
    env.LEDGER_DB.prepare("DELETE FROM events WHERE created_at < ? AND type != 'access_changed'").bind(now - EVENT_RETENTION_MS),
    env.LEDGER_DB.prepare("DELETE FROM webhook_deliveries WHERE received_at < ?").bind(now - DELIVERY_RETENTION_MS),
    // Expired handoffs and superseded knowledge. Live knowledge has no expiry and is never purged.
    // RETURNING gives a true row count; meta.changes would also count the full-text index's trigger writes.
    env.LEDGER_DB.prepare("DELETE FROM notes WHERE expires_at IS NOT NULL AND expires_at <= ? RETURNING id").bind(now),
    env.LEDGER_DB.prepare("DELETE FROM answers WHERE question_id IN (SELECT id FROM questions WHERE expires_at <= ?)").bind(now),
    env.LEDGER_DB.prepare("DELETE FROM questions WHERE expires_at <= ?").bind(now),
  ]);
  return { updates: u!.meta.changes, events: e!.meta.changes, deliveries: d!.meta.changes, notes: n!.results.length, questions: q!.meta.changes };
}

export async function runDaily(env: Env, now: number): Promise<void> {
  const key = await exportAll(env, now);
  const purged = await purge(env, now);
  log("daily job done", { export: key, purged });
}
