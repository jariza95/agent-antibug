import { describe, expect, it } from "vitest";
import { parseEmail, stripQuoted } from "./parse";

const OWN = "bugs@example.com";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const mime = (headers: string[], body: string) => Buffer.from([...headers, "", body].join("\r\n"));
const plain = (headers: string[], text = "The pay button does nothing") =>
  mime(["From: Ana Pérez <Ana@Example.org>", `To: ${OWN}`, "Content-Type: text/plain; charset=utf-8", ...headers], text);

/** As Gmail sends a message with a pasted screenshot. */
const gmail = mime(
  [
    "MIME-Version: 1.0",
    "Message-ID: <CAF123@mail.gmail.com>",
    "Subject: =?UTF-8?Q?El_bot=C3=B3n_de_pagar_no_funciona?=",
    "From: Ana <ana@example.org>",
    `To: ${OWN}`,
    'Content-Type: multipart/related; boundary="rel"',
  ],
  [
    "--rel",
    'Content-Type: multipart/alternative; boundary="alt"',
    "",
    "--alt",
    'Content-Type: text/plain; charset="UTF-8"',
    "",
    "Me sale este error:\r\n[image: image.png]",
    "--alt",
    'Content-Type: text/html; charset="UTF-8"',
    "",
    '<div>Me sale este error:<br><img src="cid:ii_1"></div>',
    "--alt--",
    "--rel",
    'Content-Type: image/png; name="image.png"',
    "Content-Disposition: inline; filename=image.png",
    "Content-Transfer-Encoding: base64",
    "Content-ID: <ii_1>",
    "",
    PNG,
    "--rel--",
  ].join("\r\n"),
);

/** As Outlook answers: HTML only, with the copied message under a header block. */
const outlook = mime(
  [
    "Message-ID: <AM1PR@outlook.com>",
    "In-Reply-To: <reply-1@example.com>",
    "References: <root-1@example.org> <reply-1@example.com>",
    "Subject: RE: Checkout fails",
    "From: ana@example.org",
    `To: ${OWN}`,
    "Content-Type: text/html; charset=utf-8",
  ],
  "<html><body><p>It happens in Firefox.</p><hr><div><b>From:</b> bugs@example.com<br><b>Sent:</b> Monday<br>" +
    "<b>To:</b> Ana<br><b>Subject:</b> Re: Checkout fails</div><p>Could you reply with the steps?</p></body></html>",
);

async function read(raw: Buffer) {
  const result = await parseEmail(raw, OWN);
  if (result.kind !== "message") throw new Error(`ignored: ${result.reason}`);
  return result.email;
}

describe("parseEmail", () => {
  it("reads a Gmail message with an embedded screenshot", async () => {
    const email = await read(gmail);
    expect(email).toMatchObject({
      messageId: "<CAF123@mail.gmail.com>",
      rootId: "<CAF123@mail.gmail.com>",
      isReply: false,
      from: "ana@example.org",
      fromName: "Ana",
      subject: "El botón de pagar no funciona",
    });
    expect(email.text).toContain("Me sale este error:");
    expect(email.images).toEqual([Buffer.from(PNG, "base64")]);
  });

  it("reads an Outlook reply: the thread it belongs to, and only what is new", async () => {
    const email = await read(outlook);
    expect(email).toMatchObject({ rootId: "<root-1@example.org>", isReply: true, messageId: "<AM1PR@outlook.com>" });
    expect(email.text).toBe("It happens in Firefox.");
  });

  it("gives a message without an id a stable one", async () => {
    const first = await read(plain(["Subject: x"]));
    expect(first.messageId).toMatch(/^<[0-9a-f]{64}@antibug\.invalid>$/);
    expect((await read(plain(["Subject: x"]))).messageId).toBe(first.messageId);
    expect(first.from).toBe("ana@example.org");
  });

  it.each([
    ["Auto-Submitted: auto-replied"],
    ["X-Autoreply: yes"],
    ["Precedence: bulk"],
    ["List-Unsubscribe: <mailto:u@list>"],
    ["Return-Path: <>"],
  ])("ignores a message with %s", async (header) => {
    expect(await parseEmail(plain([header]), OWN)).toEqual({ kind: "ignored", reason: "auto_reply" });
  });

  it("accepts Auto-Submitted: no", async () => {
    expect((await parseEmail(plain(["Auto-Submitted: no"]), OWN)).kind).toBe("message");
  });

  it("ignores its own messages, machines and messages without a sender", async () => {
    const from = (value: string) => mime([`From: ${value}`, `To: ${OWN}`], "x");
    expect(await parseEmail(from("Bugs <BUGS@example.com>"), OWN)).toEqual({ kind: "ignored", reason: "own_message" });
    expect(await parseEmail(from("mailer-daemon@example.org"), OWN)).toEqual({ kind: "ignored", reason: "auto_reply" });
    expect(await parseEmail(mime(["Subject: x"], "x"), OWN)).toEqual({ kind: "ignored", reason: "no_sender" });
  });
});

describe("stripQuoted", () => {
  it.each([
    ["On Mon, 5 Jan 2026 at 10:00, Bugs <bugs@example.com> wrote:"],
    ["El lun, 5 ene 2026 a las 10:00, Bugs <bugs@example.com> escribió:"],
    ["Le lun. 5 janv. 2026 à 10:00, Bugs a écrit :"],
    ["Em seg., 5 de jan. de 2026, Bugs escreveu:"],
    ["-----Original Message-----"],
    ["On Mon, 5 Jan 2026 at 10:00, A Very Long Name <very.long.address@example.com>\nwrote:"],
  ])("cuts a reply at %s", (header) => {
    expect(stripQuoted(`New text\n\n${header}\n> old`, true)).toBe("New text");
  });

  it("drops quoted lines and the signature, and keeps a forward in a new message", () => {
    expect(stripQuoted("> old\nanswer\n> old again\n-- \nAna, +34 600 000 000", true)).toBe("answer");
    expect(stripQuoted("See below\n-----Original Message-----\nerror 500", false)).toContain("error 500");
  });
});
