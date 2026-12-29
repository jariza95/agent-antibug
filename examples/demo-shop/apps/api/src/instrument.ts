/**
 * Error tracking. Import it before anything else. Without `SENTRY_DSN` the SDK stays off and
 * nothing is sent.
 */
import * as Sentry from "@sentry/node";

Sentry.init({ dsn: process.env.SENTRY_DSN });

export { Sentry };
