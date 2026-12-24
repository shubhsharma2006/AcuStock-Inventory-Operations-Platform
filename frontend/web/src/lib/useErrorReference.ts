"use client";

import { useEffect, useState } from "react";
import { captureException } from "@sentry/nextjs";

export function useErrorReference(error: Error & { digest?: string }) {
  const [event, setEvent] = useState<{ error: Error; reference: string }>();
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_SENTRY_DSN) {
      const reference = captureException(error);
      setEvent({ error, reference });
    }
  }, [error]);
  return event?.error === error ? event.reference : error.digest;
}
