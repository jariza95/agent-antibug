import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseProfile, type BugReport } from "@antibug/core";
import { buildServer } from "./server";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;
const KEY = "mailgun-signing-key";
const RAW = "From: ana@example.org\r\nMessage-ID: <a@x>\r\nSubject: Fails\r\n\r\nThe pay button does nothing";

function setup() {
  const reports: BugReport[] = [];
  const used = new Set<string>();
  const app = buildServer({
    emailWebhook: {
      signingKey: KEY,
      firstUse: async (token) => !used.has(token) && !!used.add(token),
      intake: {
        address: "bugs@example.com",
        profile: () => profile,
        allow: async () => true,
        storage: { put: async () => {} },
        queue: { enqueue: async () => {}, notify: async () => {} },
        store: {
          findByMessage: async () => null,
          createReport: async (report) => {
            reports.push(report);
            return { created: true, report: { id: report.id, status: "queued", workspaceId: "w", channelKind: "email" } };
          },
          findThread: async () => null,
          addFollowUp: async () => "f",
          addAttachments: async () => {},
        },
      },
    },
  });
  const post = (fields: Record<string, string>, token = "t1") => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", KEY).update(timestamp + token).digest("hex");
    return app.inject({
      method: "POST",
      url: "/webhooks/email/mime",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ timestamp, token, signature, ...fields }).toString(),
    });
  };
  return { app, post, reports };
}

describe("POST /webhooks/email/mime", () => {
  it("stores the forwarded message once", async () => {
    const { post, reports } = setup();
    expect((await post({ "body-mime": RAW })).json()).toEqual({ status: "accepted" });
    expect(reports[0]).toMatchObject({ channel: { kind: "email" }, reporter: { externalId: "ana@example.org" } });
    // The same token again is a replay.
    expect((await post({ "body-mime": RAW })).statusCode).toBe(401);
    expect(reports).toHaveLength(1);
  });

  it("reads multipart too", async () => {
    const { app, reports } = setup();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const form = new FormData();
    form.append("timestamp", timestamp);
    form.append("token", "t9");
    form.append("signature", createHmac("sha256", KEY).update(`${timestamp}t9`).digest("hex"));
    form.append("body-mime", RAW);
    const encoded = new Response(form);
    const res = await app.inject({
      method: "POST",
      url: "/webhooks/email/mime",
      headers: { "content-type": encoded.headers.get("content-type")! },
      payload: Buffer.from(await encoded.arrayBuffer()),
    });
    expect(res.statusCode).toBe(200);
    expect(reports).toHaveLength(1);
  });

  it("rejects a wrong signature and a request without the raw message", async () => {
    const { post, reports } = setup();
    expect((await post({ "body-mime": RAW, signature: "nope" })).statusCode).toBe(401);
    expect((await post({}, "t2")).statusCode).toBe(406);
    expect(reports).toEqual([]);
  });
});
