const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** How far back the team's record goes. */
export const RECORD_DAYS = 365;
/** How long a row is kept, per kind. null = never deleted (decisions; see design.md live dissent). How long it counts as current is a separate matter, below. */
export const TTL_MS = {
  heartbeat: 4 * HOUR,
  push: 30 * DAY,
  pr: RECORD_DAYS * DAY,
  status: RECORD_DAYS * DAY,
  progress: RECORD_DAYS * DAY,
  blocker: RECORD_DAYS * DAY,
  ask: RECORD_DAYS * DAY,
  decision: null,
} as const satisfies Record<string, number | null>;
export type Kind = keyof typeof TTL_MS;
export const INTENT_KINDS = ["status", "progress", "blocker", "decision", "ask"] as const;

export const SUMMARY_MAX = 200;
export const DETAILS_MAX = 1000;
export const PATHS_MAX = 50;
export const PATH_LEN_MAX = 200;
export const BRANCH_MAX = 100;
export const BODY_MAX_BYTES = 64 * 1024;
export const WEBHOOK_BODY_MAX_BYTES = 2 * 1024 * 1024; // GitHub push payloads with 20 commits can exceed 64 KB
export const MAP_MAX_PATHS = 500;
export const DIGEST_REPO_ROWS = 10;
export const DIGEST_OTHER_ROWS = 4;
export const DIGEST_PATHS_PER_ROW = 6;
export const OTHER_REPO_WINDOW_MS = DAY;
/** Someone's latest update still says what they are working on for this long. The age is always shown with it. */
export const CURRENT_MS = 14 * DAY;
/** Rows whose paths feed the edit warnings and the overlap count. Older work is in the record, but no reason to warn. */
export const MAP_WINDOW_MS = 2 * DAY;
export const MAP_PUSH_WINDOW_MS = DAY;
export const EVENT_RETENTION_MS = 30 * DAY;
export const DELIVERY_RETENTION_MS = 7 * DAY;
/** Updates per file of the nightly snapshot. */
export const EXPORT_ROWS = 5000;
