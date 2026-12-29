import { createExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { exportAll, purge } from "../src/jobs/daily";
import { sessionCookie } from "../src/web/session";
import { ADMIN, E, REPO, author, call, mcp } from "./helpers";

const HOOK = "https://hooks.slack.com/services/T0/B0/invented";
const Q = { question: "Where should photos be stored?", options: [{ label: "In file storage", path: ["App", "File store"] }, { label: "In the database", path: ["App", "Database"] }], client_id: "q1" };
const BRIEF = "## Result\nA recipe can hold photos.\n## Finished when\nA photo shows on its recipe.";

async function web(path: string, login: string, form?: Record<string, string>, origin = "https://sl.test") {
  const cookie = (await sessionCookie(E, login, Date.now())).split(";")[0]!;
  const init: RequestInit<CfProperties> = form ? { method: "POST", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() } : { headers: { cookie } };
  const r = await worker.fetch(new Request(`https://sl.test${path}`, { ...init, redirect: "manual" }), E, createExecutionContext());
  return { status: r.status, body: await r.text() };
}
/** Catches what would go to Slack; nothing leaves the test. */
function slack(status = 200) {
  E.SLACK_WEBHOOK_URL = HOOK;
  const sent: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toBe(HOOK);
    sent.push(JSON.parse(String(init!.body)).text);
    return new Response("", { status });
  });
  return sent;
}
const team = async () => {
  await author("sam", "Sam");
  await author("alex", "Alex");
  await author("vi", "Vi", "viewer");
  return { sam: await mcp("sam"), alex: await mcp("alex"), vi: await mcp("vi") };
};

afterEach(() => {
  vi.restoreAllMocks();
  delete E.SLACK_WEBHOOK_URL;
});

describe("questions to the team", () => {
  it("everyone sees it until they answer, and everyone sees who answered what", async () => {
    const { sam, alex, vi } = await team();
    const { data } = await sam("ask_team", { ...Q, brief: BRIEF, repo_url: REPO });
    expect(data.slack).toBe("off");
    expect((await sam("read_feed", {})).data.questions_for_you).toEqual([]);
    expect((await vi("read_feed", {})).data.questions_for_you).toEqual([]); // could not answer it
    expect((await vi("team_questions", {})).data).toMatchObject({ questions: [{ id: data.asked }], can_answer: false });
    const [seen] = (await alex("read_feed", {})).data.questions_for_you;
    expect(seen).toMatchObject({ id: data.asked, from: "Sam", question: Q.question, has_brief: true });
    expect(seen).not.toHaveProperty("answers");
    expect((await alex("get_question", { id: data.asked })).data.brief).toContain("A recipe can hold photos.");
    expect((await alex("answer_question", { id: data.asked, choice: 1, words: "one place to back up" })).data.yours).toEqual({ who: "Alex", author: "alex", choice: 1, words: "one place to back up" });
    expect((await alex("read_feed", {})).data.questions_for_you).toEqual([]);
    await alex("answer_question", { id: data.asked, choice: 0 });
    const all = (await sam("team_questions", {})).data;
    expect([all.you, all.can_answer]).toEqual(["sam", true]);
    expect(all.questions[0].answers).toEqual([{ who: "Alex", author: "alex", choice: 0, words: null }]);
  });

  it("only its author closes it, and then nobody can answer or is asked", async () => {
    const { sam, alex, vi } = await team();
    const id = (await sam("ask_team", Q)).data.asked;
    expect((await vi("answer_question", { id, choice: 0 })).text).toContain("your role is viewer");
    expect((await vi("ask_team", Q)).isError).toBe(true);
    expect((await alex("close_question", { id })).isError).toBe(true);
    await sam("close_question", { id });
    expect((await alex("answer_question", { id, choice: 0 })).text).toContain("closed");
    expect((await alex("team_questions", {})).data.questions).toEqual([]);
    expect((await sam("team_questions", {})).data.questions[0].closed).toBe(true);
  });

  it("refuses bad answers, secrets and options that are not a choice", async () => {
    const { sam, alex } = await team();
    const id = (await sam("ask_team", Q)).data.asked;
    for (const bad of [{ choice: 2 }, {}, { words: "  " }]) expect((await alex("answer_question", { id, ...bad })).isError).toBe(true);
    const key = "AKIAABCDEFGHIJKLMNOP";
    expect((await alex("answer_question", { id, words: key })).text).toContain("aws access key");
    expect((await sam("ask_team", { ...Q, client_id: "q2", brief: `${BRIEF} ${key}` })).text).toContain("aws access key");
    expect((await sam("ask_team", { ...Q, client_id: "q3", options: [{ label: "Yes" }, { label: "yes" }] })).text).toContain("same label");
  });

  it("draws every option or none", async () => {
    const { sam } = await team();
    const id = (await sam("ask_team", { ...Q, options: [Q.options[0], { label: "Neither" }] })).data.asked;
    expect((await sam("get_question", { id })).data.options).toEqual([{ label: "In file storage" }, { label: "Neither" }]);
  });

  it("hides a question from a repo that is no longer allowed, and with a removed author", async () => {
    const { sam, alex } = await team();
    const id = (await sam("ask_team", { ...Q, repo_url: REPO })).data.asked;
    const allow = (list: string[]) => call("PUT", "/v1/admin/settings", { headers: ADMIN, body: { repo_allowlist: list } });
    await allow(["github.com/other/*"]);
    expect((await alex("team_questions", {})).data.questions).toEqual([]);
    expect((await alex("read_feed", {})).data.questions_for_you).toEqual([]);
    expect((await alex("get_question", { id })).isError).toBe(true);
    expect((await alex("answer_question", { id, choice: 0 })).isError).toBe(true);
    await sam("ask_team", { ...Q, client_id: "q2" });
    expect((await alex("team_questions", {})).data.questions).toHaveLength(1);
    await call("POST", "/v1/admin/authors/revoke", { headers: ADMIN, body: { id: "sam" } });
    await E.LEDGER_DB.prepare("UPDATE authors SET revoked_at = 1 WHERE id = 'sam'").run();
    expect((await alex("team_questions", {})).data.questions).toEqual([]);
    expect((await sam("ask_team", { ...Q, repo_url: "git@github.com:evil/app.git" })).isError).toBe(true);
  });

  it("is deleted with its answers, exported nightly, and purged after it expires", async () => {
    const { sam, alex } = await team();
    const id = (await sam("ask_team", Q)).data.asked;
    await alex("answer_question", { id, choice: 0 });
    const key = await exportAll(E, Date.now());
    expect(await (await E.EXPORTS.get(key))!.text()).toContain('"table":"answers"');
    expect((await alex("delete_my_update", { id })).isError).toBe(true);
    expect((await sam("delete_my_update", { id })).isError).toBe(false);
    const left = () => E.LEDGER_DB.prepare("SELECT (SELECT count(*) FROM questions) + (SELECT count(*) FROM answers) AS n").first<number>("n");
    expect(await left()).toBe(0);
    await alex("answer_question", { id: (await sam("ask_team", { ...Q, client_id: "q2" })).data.asked, choice: 0 });
    expect((await purge(E, Date.now())).questions).toBe(0);
    expect((await purge(E, Date.now() + 31 * 86_400_000)).questions).toBe(1);
    expect(await left()).toBe(0);
  });
});

describe("Slack", () => {
  it("is told once, in plain text that cannot notify a channel, with a link to answer", async () => {
    const sent = slack();
    const { sam } = await team();
    const first = (await sam("ask_team", { ...Q, question: "Now <!channel> & *later*?", brief: BRIEF })).data;
    const again = (await sam("ask_team", { ...Q, question: "Now <!channel> & *later*?", brief: BRIEF })).data;
    expect([first.slack, again.slack, again.asked]).toEqual(["sent", "sent", first.asked]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain("<!channel>");
    expect(sent[0]).toContain("&amp;");
    expect(sent[0]).toContain("• In the database");
    expect(sent[0]).toContain(`<https://sl.test/questions/${first.asked}|`);
    expect(sent[0]).not.toContain("A recipe can hold photos");
  });

  it("a failure keeps the question, says so without the address, and can be tried again", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    slack(500);
    const { sam } = await team();
    const first = (await sam("ask_team", Q)).data;
    expect(first.slack).toBe("failed");
    expect(JSON.stringify(log.mock.calls)).not.toContain("invented");
    vi.restoreAllMocks();
    const sent = slack();
    expect((await sam("ask_team", Q)).data).toEqual({ asked: first.asked, slack: "sent", client_id: "q1" });
    expect(sent).toHaveLength(1);
  });

  it("is told once when two calls arrive together", async () => {
    const sent = slack();
    const { sam } = await team();
    const both = await Promise.all([sam("ask_team", Q), sam("ask_team", Q)]);
    expect(new Set(both.map((r) => r.data.asked)).size).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it("is left out when asked, and never sent to an address that is not Slack", async () => {
    const sent = slack();
    const { sam } = await team();
    expect((await sam("ask_team", { ...Q, slack: false })).data.slack).toBe("off");
    vi.spyOn(console, "error").mockImplementation(() => {});
    E.SLACK_WEBHOOK_URL = "https://example.com/hook";
    expect((await sam("ask_team", { ...Q, client_id: "q2" })).data.slack).toBe("failed");
    expect(sent).toEqual([]);
  });
});

describe("the question's page", () => {
  it("shows on the feed, takes an answer, and lets only its author close it", async () => {
    const { sam } = await team();
    const id = (await sam("ask_team", { ...Q, brief: BRIEF })).data.asked;
    expect((await web("/feed", "alex")).body).toContain("asks everyone");
    const page = await web(`/questions/${id}`, "alex");
    expect(page.body).toContain("App → File store");
    expect(page.body).toContain("A recipe can hold photos.");
    expect(page.body).not.toContain("Close the question");
    // Enter in the words box presses the form's first button, which must not be an option.
    expect(/<form[^>]*answer"[\s\S]*?<button[^>]*value="([^"]*)"/.exec(page.body)![1]).toBe("");
    const said = await web(`/questions/${id}/answer`, "alex", { choice: "0", words: `"><script>x` });
    expect(said.body).toContain("Saved.");
    expect(said.body).not.toContain("<script>x");
    expect((await web("/feed", "alex")).body).not.toContain("asks everyone");
    expect((await web(`/questions/${id}/answer`, "alex", { choice: "9" })).body).toContain("choice must be");
    expect((await web(`/questions/${id}/answer`, "alex", { choice: "0" }, "https://evil.test")).status).toBe(403);
    expect((await web(`/questions/${id}`, "vi")).body).not.toContain("Choose this");
    expect((await web(`/questions/${id}/close`, "sam", {})).body).toContain("Closed.");
  });
});
