import type { NextConfig } from "next";
import path from "node:path";

const nextConfig: NextConfig = {
  output: "standalone",
  turbopack: {
    root: path.resolve(__dirname),
  },

  // Proxy API requests to the backend so the browser never sees the raw
  // backend URL. In production set BACKEND_URL to your internal service address.
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${process.env.BACKEND_URL || "http://127.0.0.1:5001"}/api/:path*`,
      },
    ];
  },
};

export default async function configureNext() {
  if (!process.env.SENTRY_AUTH_TOKEN || !process.env.SENTRY_ORG || !process.env.SENTRY_PROJECT) {
    return nextConfig;
  }
  const { withSentryConfig } = await import("@sentry/nextjs");
  return withSentryConfig(nextConfig, {
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      release: { name: process.env.APP_RELEASE || process.env.GITHUB_SHA },
      sourcemaps: { deleteSourcemapsAfterUpload: true },
    });
}
