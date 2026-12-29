import type { Env } from "./env";
import { HttpError } from "./http";
import { cleanBody } from "./notes";
import { isAllowed, loadAllowlist } from "./safety/allowlist";
import { findSecret } from "./safety/redact";
import { sanitizeLine } from "./safety/text";
import { tellSlack, type SlackState } from "./slack";

const DAY = 86_400_000;
export const QUESTION_MAX = 200;
export const LABEL_MAX = 60;
export const STEP_MAX = 48;
export const WORDS_MAX = 200;
const OPEN_TTL = 30 * DAY;
const CLOSED_TTL = 14 * DAY;
const LIST_MAX = 50;
/** Handed out with every feed read, so few. The rest come as these are answered. */
const WAITING_MAX = 10;

export interface Option {
  label: string;
  /** What happens with this choice, as 2 to 4 short steps, for drawing it. */
  path?: string[];
}
interface QuestionRow {
  id: string;
  author_id: string;
  display_name: string;
  question: string;
  options: string;
  has_brief: number;
  repo: string | null;
  slack: SlackState;
  created_at: number;
  closed_at: number | null;
}
export interface Answer {
  who: string;
  author: string;
  /** Place in options, or null when they only wrote their own words. */
  choice: number | null;
  words: string | null;
}
export interface Question {
  id: string;
  question: string;
  options: Option[];
  from: string;
  author: string;
  repo: string | null;
  has_brief: boolean;
  closed: boolean;
  slack: SlackState;
  answers: Answer[];
  /** What the viewer answered, or null. */
  yours: Answer | null;
  age_s: number;
}

function cleanLine(raw: string, max: number, what: string): string {
  const s = sanitizeLine(raw);
  if (!s || s.length > max) throw new HttpError(400, "bad_text", `${what} must be 1 to ${max} characters`);
  const secret = findSecret(s);
  if (secret) throw new HttpError(422, "looks_like_secret", `not saved: ${what} looks like it contains a ${secret}`);
  return s;
}

/** The options, all with a drawing or none: one drawn beside one that is not would look like the better one. */
function cleanOptions(raw: Option[]): Option[] {
  if (raw.length < 2 || raw.length > 4) throw new HttpError(400, "bad_options", "give 2 to 4 options");
  const options = raw.map((o) => ({ label: cleanLine(o.label, LABEL_MAX, "an option"), path: (o.path ?? []).slice(0, 4).map((p) => cleanLine(p, STEP_MAX, "a step")) }));
  if (new Set(options.map((o) => o.label.toLowerCase())).size !== options.length) throw new HttpError(400, "bad_options", "two options have the same label");
  const drawn = options.every((o) => o.path.length >= 2);
  return options.map(({ label, path }) => (drawn ? { label, path } : { label }));
}

const SELECT = "SELECT q.id, q.author_id, q.question, q.options, q.brief IS NOT NULL AS has_brief, q.repo, q.slack, q.created_at, q.closed_at, a.display_name FROM questions q JOIN authors a ON a.id = q.author_id";
const LIVE = "q.expires_at > ? AND a.revoked_at IS NULL";

async function full(env: Env, rows: QuestionRow[], viewer: string, now: number): Promise<Question[]> {
  const allow = await loadAllowlist(env);
  const seen = rows.filter((r) => r.repo === null || isAllowed(r.repo, allow));
  if (!seen.length) return [];
  const { results } = await env.LEDGER_DB.prepare(
    `SELECT w.question_id, w.author_id, w.choice, w.words, a.display_name FROM answers w JOIN authors a ON a.id = w.author_id
     WHERE a.revoked_at IS NULL AND w.question_id IN (${seen.map(() => "?").join(",")}) ORDER BY w.answered_at`,
  )
    .bind(...seen.map((r) => r.id))
    .all<{ question_id: string; author_id: string; choice: number | null; words: string | null; display_name: string }>();
  return seen.map((r) => {
    const answers = results.filter((w) => w.question_id === r.id).map((w): Answer => ({ who: w.display_name, author: w.author_id, choice: w.choice, words: w.words }));
    return {
      id: r.id, question: r.question, options: JSON.parse(r.options) as Option[], from: r.display_name, author: r.author_id, repo: r.repo, has_brief: r.has_brief === 1,
      closed: r.closed_at !== null, slack: r.slack, answers, yours: answers.find((w) => w.author === viewer) ?? null, age_s: Math.max(0, Math.round((now - r.created_at) / 1000)),
    };
  });
}

export async function getQuestion(env: Env, id: string, viewer: string, now: number): Promise<Question & { brief: string | null }> {
  const row = await env.LEDGER_DB.prepare(`${SELECT} WHERE q.id = ? AND ${LIVE}`).bind(id, now).first<QuestionRow>();
  const [q] = row ? await full(env, [row], viewer, now) : [];
  if (!q) throw new HttpError(404, "no_question", "no such question");
  return { ...q, brief: q.has_brief ? await env.LEDGER_DB.prepare("SELECT brief FROM questions WHERE id = ?").bind(id).first<string>("brief") : null };
}

/** Questions the team can still answer, and the viewer's own that are closed, newest first. */
export async function questions(env: Env, viewer: string, now: number): Promise<Question[]> {
  const { results } = await env.LEDGER_DB.prepare(`${SELECT} WHERE ${LIVE} AND (q.closed_at IS NULL OR q.author_id = ?) ORDER BY q.closed_at IS NOT NULL, q.created_at DESC LIMIT ${LIST_MAX}`)
    .bind(now, viewer)
    .all<QuestionRow>();
  return full(env, results, viewer, now);
}

/** Open questions from others that the viewer has not answered. None for someone who may only read, because they could never clear them. */
export async function waitingFor(env: Env, viewer: string, now: number): Promise<Omit<Question, "answers" | "yours">[]> {
  const { results } = await env.LEDGER_DB.prepare(
    `${SELECT} WHERE ${LIVE} AND q.closed_at IS NULL AND q.author_id <> ?
       AND NOT EXISTS (SELECT 1 FROM answers w WHERE w.question_id = q.id AND w.author_id = ?)
       AND EXISTS (SELECT 1 FROM authors v WHERE v.id = ? AND v.role <> 'viewer') ORDER BY q.created_at DESC LIMIT ${LIST_MAX}`,
  )
    .bind(now, viewer, viewer, viewer)
    .all<QuestionRow>();
  return (await full(env, results, viewer, now)).slice(0, WAITING_MAX).map(({ answers: _, yours: __, ...q }) => q);
}

export interface NewQuestion { question: string; options: Option[]; brief?: string; repo: string | null; client_id: string; slack: boolean }

/** Saves the question, then tells Slack once. Asking again with the same client_id saves nothing new, and only tells Slack if that has not worked yet. */
export async function ask(env: Env, author: string, n: NewQuestion, now: number): Promise<Question> {
  const question = cleanLine(n.question, QUESTION_MAX, "the question");
  const options = cleanOptions(n.options);
  const brief = n.brief?.trim() ? cleanBody(n.brief) : null;
  await env.LEDGER_DB.prepare(
    `INSERT INTO questions (id, author_id, question, options, brief, repo, client_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(author_id, client_id) DO NOTHING`,
  )
    .bind(crypto.randomUUID(), author, question, JSON.stringify(options), brief, n.repo, n.client_id, now, now + OPEN_TTL)
    .run();
  const { id } = (await env.LEDGER_DB.prepare("SELECT id FROM questions WHERE author_id = ? AND client_id = ?").bind(author, n.client_id).first<{ id: string }>())!;
  const q = await getQuestion(env, id, author, now);
  if (!n.slack || !env.SLACK_WEBHOOK_URL || q.closed) return q;
  // Claimed before posting, so two calls at once cannot both post.
  const claim = await env.LEDGER_DB.prepare("UPDATE questions SET slack = 'sent' WHERE id = ? AND slack <> 'sent'").bind(id).run();
  if (claim.meta.changes === 0) return { ...q, slack: "sent" };
  const slack = await tellSlack(env, { title: `${q.from} asks: ${q.question}`, lines: q.options.map((o) => o.label), link: `${env.PUBLIC_URL}/questions/${q.id}` });
  if (slack !== "sent") await env.LEDGER_DB.prepare("UPDATE questions SET slack = ? WHERE id = ?").bind(slack, id).run();
  return { ...q, slack };
}

/** One answer per person; a new one replaces the one before. */
export async function answer(env: Env, id: string, viewer: string, a: { choice: number | null; words?: string }, now: number): Promise<Question> {
  const q = await getQuestion(env, id, viewer, now);
  if (q.closed) throw new HttpError(409, "closed", "this question is closed");
  if (a.choice !== null && !(Number.isInteger(a.choice) && a.choice >= 0 && a.choice < q.options.length)) throw new HttpError(400, "bad_choice", `choice must be 0 to ${q.options.length - 1}`);
  const words = a.words?.trim() ? cleanLine(a.words, WORDS_MAX, "your words") : null;
  if (a.choice === null && !words) throw new HttpError(400, "no_answer", "pick an option or write your own answer");
  await env.LEDGER_DB.prepare(
    `INSERT INTO answers (question_id, author_id, choice, words, answered_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(question_id, author_id) DO UPDATE SET choice = excluded.choice, words = excluded.words, answered_at = excluded.answered_at`,
  )
    .bind(id, viewer, a.choice, words, now)
    .run();
  return getQuestion(env, id, viewer, now);
}

export async function closeQuestion(env: Env, id: string, viewer: string, now: number): Promise<void> {
  const r = await env.LEDGER_DB.prepare("UPDATE questions SET closed_at = ?, expires_at = ? WHERE id = ? AND author_id = ? AND closed_at IS NULL AND expires_at > ?").bind(now, now + CLOSED_TTL, id, viewer, now).run();
  if (r.meta.changes === 0) throw new HttpError(404, "no_question", "only the person who asked can close a question that is still open");
}
