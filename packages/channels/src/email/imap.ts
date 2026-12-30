/** Reads the mailbox every few seconds (R1.2). A message is marked as read once it is stored. */
import { ImapFlow } from "imapflow";

export interface ImapOptions {
  /** `imap://user:password@host:143` or `imaps://…:993`. */
  url: string;
  pollMs: number;
  requireTls?: boolean;
  /** Stores one message. A rejection leaves it unread, to be tried again. */
  receive: (raw: Buffer) => Promise<{ status: string }>;
  log: (level: "info" | "warn" | "error", message: string, fields?: object) => void;
}

const MAX_BYTES = 25 * 1024 * 1024;
const PER_POLL = 20;
/** After this many failures a message is left aside, so that it does not block the rest. */
const MAX_FAILURES = 5;
const TIMEOUT_MS = 30_000;

export class ImapEmailSource {
  private client: ImapFlow | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly failures = new Map<number, number>();

  constructor(private readonly options: ImapOptions) {}

  start(): void {
    const tick = () => {
      this.running = this.poll()
        .catch((error: unknown) => {
          // The next poll connects again.
          this.options.log("warn", "could not read the mailbox", { reason: (error as Error).message });
          this.client?.close();
          this.client = undefined;
        })
        .finally(() => {
          if (!this.stopped) this.timer = setTimeout(tick, this.options.pollMs);
        });
    };
    tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
    await this.client?.logout().catch(() => {});
    this.client = undefined;
  }

  private async connect(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client;
    const url = new URL(this.options.url);
    const secure = url.protocol === "imaps:";
    const client = new ImapFlow({
      host: url.hostname,
      port: Number(url.port) || (secure ? 993 : 143),
      secure,
      ...(!secure && this.options.requireTls ? { doSTARTTLS: true } : {}),
      auth: { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) },
      logger: false,
      connectionTimeout: TIMEOUT_MS,
    });
    // Without a listener a dropped connection would end the process.
    client.on("error", (error: Error) => this.options.log("warn", "the mailbox connection failed", { reason: error.message }));
    await client.connect();
    this.client = client;
    return client;
  }

  private async poll(): Promise<void> {
    const client = await this.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const found = (await client.search({ seen: false }, { uid: true })) || [];
      for (const uid of found.slice(0, PER_POLL)) {
        if (this.stopped) return;
        await this.process(client, uid);
      }
    } finally {
      lock.release();
    }
  }

  private async process(client: ImapFlow, uid: number): Promise<void> {
    const markRead = () => client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
    const meta = await client.fetchOne(String(uid), { size: true }, { uid: true });
    if (!meta || (meta.size ?? 0) > MAX_BYTES) {
      this.options.log("warn", "a message was left aside: it is too large", { uid });
      await markRead();
      return;
    }
    // Fetching the source does not mark it as read.
    const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
    if (!message || !message.source) return;
    try {
      const result = await this.options.receive(message.source);
      if (result.status === "not_ready") return;
      this.options.log("info", "email received", { uid, ...result });
    } catch (error) {
      const failures = (this.failures.get(uid) ?? 0) + 1;
      this.failures.set(uid, failures);
      this.options.log("error", "could not process an email", { uid, failures, reason: (error as Error).message });
      if (failures < MAX_FAILURES) return;
    }
    this.failures.delete(uid);
    await markRead();
  }
}
