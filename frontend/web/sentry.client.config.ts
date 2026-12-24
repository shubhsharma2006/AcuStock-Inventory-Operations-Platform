import * as Sentry from "@sentry/nextjs";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  // Only active when DSN is present — zero-cost without it
  enabled: Boolean(process.env.NEXT_PUBLIC_SENTRY_DSN),
  environment: process.env.NODE_ENV || "development",
  release: process.env.NEXT_PUBLIC_APP_RELEASE,
  sendDefaultPii: false,
  beforeSend(event) {
    const values = event.exception?.values?.map(exception => ({
      type: "ApplicationError", value: "Client error", stacktrace: { frames: exception.stacktrace?.frames?.map(({ filename, lineno, colno }) => ({
        filename: filename?.split(/[?#]/)[0].match(/\/_next\/static\/[a-zA-Z0-9_./%-]+\.js$/)?.[0] || "external",
        lineno, colno,
      })) },
    }));
    return { type: event.type, event_id: event.event_id, timestamp: event.timestamp, level: event.level,
      environment: event.environment, release: event.release, exception: { values } };
  },
});
