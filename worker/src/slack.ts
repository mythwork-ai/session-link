import type { Env } from "./env";

export type SlackState = "off" | "sent" | "failed";

/** Slack reads &, < and > as markup, which is also how a message could notify a whole channel. */
const plain = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Posts one message to the team's Slack channel through its incoming webhook (the SLACK_WEBHOOK_URL
 * secret). A failure is logged and reported to the caller, never thrown: what it announces is already saved.
 */
export async function tellSlack(env: Env, m: { title: string; lines: string[]; link: string }): Promise<SlackState> {
  if (!env.SLACK_WEBHOOK_URL) return "off";
  try {
    // The address is a secret, so no error may name it.
    if (!env.SLACK_WEBHOOK_URL.startsWith("https://hooks.slack.com/")) throw new Error("SLACK_WEBHOOK_URL is not a Slack incoming webhook");
    const text = [`*${plain(m.title).replace(/\*/g, "")}*`, ...m.lines.map((l) => `• ${plain(l)}`), `<${m.link}|Answer on session-link>`].join("\n");
    const r = await fetch(env.SLACK_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, unfurl_links: false }), signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`Slack answered ${r.status}`);
    return "sent";
  } catch (e) {
    console.error("posting to Slack failed", e instanceof Error ? e.message.replaceAll(env.SLACK_WEBHOOK_URL, "(webhook)") : "unknown error");
    return "failed";
  }
}
