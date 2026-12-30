/** Channel adapters. */
export { ImapEmailSource, type ImapOptions } from "./email/imap";
export { receiveEmail, reportText, type EmailIntakeDeps, type IntakeResult } from "./email/intake";
export { verifyMailgun } from "./email/mailgun";
export { parseEmail, stripQuoted, type Email, type EmailResult } from "./email/parse";
export { EmailSender, type EmailSenderOptions } from "./email/sender";
export * from "./messages";
export { plainText, SlackAdapter, type SlackOptions } from "./slack";
export * from "./types";
