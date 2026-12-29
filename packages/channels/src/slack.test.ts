import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { plainText, SlackAdapter } from "./slack";
import { SignatureError, type InboundRequest } from "./types";

// The worked example of https://docs.slack.dev/authentication/verifying-requests-from-slack
const SECRET = "8f742231b10e8888abcd99yyyzzz85a5";
const TIMESTAMP = 1531420618;
const BODY =
  "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c";
const SIGNATURE = "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503";

const adapter = new SlackAdapter({ signingSecret: SECRET });

const request = (overrides: Partial<{ body: string; signature: string; timestamp: string; now: number }> = {}): InboundRequest => ({
  headers: {
    "x-slack-request-timestamp": overrides.timestamp ?? String(TIMESTAMP),
    "x-slack-signature": overrides.signature ?? SIGNATURE,
  },
  rawBody: Buffer.from(overrides.body ?? BODY),
  receivedAt: new Date((overrides.now ?? TIMESTAMP + 10) * 1000),
});

describe("SlackAdapter.verify", () => {
  it("accepts the signature of the Slack documentation", () => {
    expect(() => adapter.verify(request())).not.toThrow();
  });

  it.each([
    ["a changed body", { body: `${BODY}x` }],
    ["another signature", { signature: `v0=${"0".repeat(64)}` }],
    ["a short signature", { signature: "v0=abc" }],
    ["an old request", { now: TIMESTAMP + 301 }],
    ["a request from the future", { now: TIMESTAMP - 301 }],
    ["a timestamp that is not a number", { timestamp: "soon" }],
  ])("rejects %s", (_name, change) => {
    expect(() => adapter.verify(request(change))).toThrow(SignatureError);
  });

  it("rejects everything without a signing secret or headers", () => {
    expect(() => new SlackAdapter({}).verify(request())).toThrow(SignatureError);
    expect(() => adapter.verify({ ...request(), headers: {} })).toThrow(SignatureError);
    const forged = `v0=${createHmac("sha256", "other").update(`v0:${TIMESTAMP}:${BODY}`).digest("hex")}`;
    expect(() => adapter.verify(request({ signature: forged }))).toThrow(SignatureError);
  });
});

const parse = (body: unknown) => adapter.parseInbound({ headers: {}, rawBody: Buffer.from(JSON.stringify(body)), receivedAt: new Date() });
const event = (fields: object) => ({
  type: "event_callback",
  team_id: "T1",
  event: { type: "message", user: "U1", channel: "C1", ts: "100.1", text: "it fails", ...fields },
});

describe("SlackAdapter.parseInbound", () => {
  it("reads a message as a new report", () => {
    expect(parse(event({}))).toEqual({
      kind: "new_report",
      channel: { kind: "slack", workspaceId: "T1", channelId: "C1", threadId: "100.1", messageId: "C1.100.1" },
      reporter: { externalId: "U1" },
      text: "it fails",
      attachments: [],
    });
  });

  it("reads a message in a thread as a reply, with its files", () => {
    const files = [{ id: "F1", url_private: "https://files.slack.com/a", url_private_download: "https://files.slack.com/a/download" }, { id: "F2" }];
    expect(parse(event({ subtype: "file_share", thread_ts: "99.9", text: "", files }))).toMatchObject({
      kind: "thread_reply",
      channel: { threadId: "99.9", messageId: "C1.100.1" },
      attachments: [{ id: "F1", url: "https://files.slack.com/a/download" }],
    });
  });

  it.each([
    ["a bot", { bot_id: "B1" }, "bot_message"],
    ["an integration", { subtype: "bot_message" }, "bot_message"],
    ["an edit", { subtype: "message_changed" }, "not_a_message"],
    ["someone joining", { subtype: "channel_join" }, "not_a_message"],
    ["an empty message", { text: "  " }, "empty"],
  ])("ignores %s", (_name, fields, reason) => {
    expect(parse(event(fields))).toEqual({ kind: "ignored", reason });
  });

  it("answers the URL challenge and ignores what it does not know", () => {
    expect(parse({ type: "url_verification", challenge: "abc" })).toEqual({ kind: "challenge", challenge: "abc" });
    expect(parse({ type: "app_rate_limited" })).toMatchObject({ kind: "ignored" });
    expect(adapter.parseInbound(request({ body: "{" }))).toMatchObject({ kind: "ignored" });
  });

  it("turns Slack markup into plain text", () => {
    expect(plainText("<@U123> the <https://x.io/a|cart> at <https://x.io> says &lt;b&gt; &amp; fails <!channel>")).toBe(
      "@user the cart (https://x.io/a) at https://x.io says <b> & fails",
    );
  });
});

describe("SlackAdapter files and replies", () => {
  const download = (response: Response) => {
    const fetchMock = vi.fn(async () => response);
    return { fetchMock, adapter: new SlackAdapter({ botToken: "xoxb-test", fetch: fetchMock as unknown as typeof fetch }) };
  };
  const ref = (url: string) => ({ id: "F1", url });

  it("downloads with the bot token", async () => {
    const { adapter: slack, fetchMock } = download(new Response("image bytes"));
    expect((await slack.fetchAttachment(ref("https://files.slack.com/f"), 100)).toString()).toBe("image bytes");
    expect(fetchMock).toHaveBeenCalledWith(new URL("https://files.slack.com/f"), expect.objectContaining({
      headers: { authorization: "Bearer xoxb-test" },
      redirect: "manual",
    }));
  });

  it("reads no more than one byte over the limit", async () => {
    const { adapter: slack } = download(new Response("0123456789"));
    expect((await slack.fetchAttachment(ref("https://files.slack.com/f"), 4)).length).toBe(5);
  });

  it.each(["https://evil.example/f", "http://files.slack.com/f", "https://files.slack.com.evil.example/f", "https://other.slack.com/f"])(
    "never sends the token to %s",
    async (url) => {
      const { adapter: slack, fetchMock } = download(new Response("x"));
      await expect(slack.fetchAttachment(ref(url), 100)).rejects.toThrow(/not hosted by Slack/);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("fails when Slack redirects to a login page", async () => {
    const { adapter: slack } = download(new Response("<html>", { status: 302 }));
    await expect(slack.fetchAttachment(ref("https://files.slack.com/f"), 100)).rejects.toThrow(/files:read/);
  });

  it("replies in the thread, without letting the text become markup", async () => {
    const postMessage = vi.fn(async () => ({ ok: true }));
    const slack = new SlackAdapter({ client: { chat: { postMessage } } as never });
    await slack.reply(
      { kind: "slack", workspaceId: "T1", channelId: "C1", threadId: "99.9", messageId: "C1.100.1" },
      { kind: "ack", text: "<!channel> & co" },
    );
    expect(postMessage).toHaveBeenCalledWith({ channel: "C1", thread_ts: "99.9", text: "&lt;!channel&gt; &amp; co" });
  });
});
