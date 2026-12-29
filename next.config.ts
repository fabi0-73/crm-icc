import type { NextConfig } from "next";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

// Parent folder also has a package-lock.json; pin tracing to this app so
// Next does not treat ../ as the workspace root (breaks HMR / SSR sync).
const appRoot = __dirname;

// One id per build, served by /api/version so an open tab can notice a newer
// deploy and update itself (components/UpdateWatcher).
//
// next.config can be evaluated more than once per compilation. A Date.now()
// fallback would mint different ids for assetPrefix vs APP_BUILD_ID and HTML
// would point at /b/<wrong>/_next/static → 404. Persist the id to .build-id
// so every evaluation in this build shares the same value.
//
// scripts/deploy.sh sets BUILD_ID to the deployed commit, which also makes
// /api/version answer "what is live?".
const buildIdFile = join(__dirname, ".build-id");
function resolveBuildId(): string {
  if (process.env.BUILD_ID) return process.env.BUILD_ID;
  try {
    if (existsSync(buildIdFile)) {
      const existing = readFileSync(buildIdFile, "utf8").trim();
      if (existing) return existing;
    }
  } catch {
    /* ignore */
  }
  const minted = `b${Date.now().toString(36)}`;
  try {
    writeFileSync(buildIdFile, minted);
  } catch {
    /* ignore */
  }
  return minted;
}
const buildId = resolveBuildId();
try {
  writeFileSync(buildIdFile, buildId);
} catch {
  /* ignore */
}
// Prefix static asset URLs with the build id so a bad/immutable browser cache
// from a previous deploy cannot keep serving broken JS chunks (USA/Electron
// ChunkLoadError after the disk-static nginx incident).
const assetPrefix = `/b/${buildId}`;

const nextConfig: NextConfig = {
  // Deploy builds into .next-build while the live server keeps serving .next.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // Keep file tracing inside crm-icc/crm-icc (not the parent crm-icc/).
  outputFileTracingRoot: appRoot,
  env: { APP_BUILD_ID: buildId },
  assetPrefix,
  // web-push relies on Node built-ins and dynamic requires — keep it external
  // to the server bundle so the instrumentation sender loads it cleanly.
  serverExternalPackages: ["web-push"],
  // Basic browser protections on every page. No full script CSP yet (Next's
  // inline scripts would need nonces); frame-ancestors alone stops another
  // site from framing the CRM to trick clicks (clickjacking).
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-store, max-age=0, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
        ],
      },
      // Short revalidate — never "immutable" on errors/poisoned entries.
      {
        source: "/_next/static/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=3600, must-revalidate",
          },
        ],
      },
      // Path includes the build id, so these URLs are content-addressed.
      {
        source: "/b/:build/_next/static/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
      // Let PWABuilder / Edge packaging tooling fetch these cross-origin.
      {
        source: "/manifest.webmanifest",
        headers: [
          { key: "Access-Control-Allow-Origin", value: "*" },
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
        ],
      },
      {
        source: "/icons/:path*",
        headers: [
          { key: "Access-Control-Allow-Origin", value: "*" },
          { key: "Cache-Control", value: "public, max-age=2592000" },
        ],
      },
      // Versioned folder, so the emoji font stays cached across deploys.
      {
        source: "/fonts/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
        ],
      },
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
          {
            key: "Permissions-Policy",
            value: "camera=(self), microphone=(self), display-capture=(self), geolocation=()",
          },
        ],
      },
    ];
  },
  poweredByHeader: false,
  // The app never uses next/image; switching the optimizer off closes
  // /_next/image, which had a remote-code-execution bug (Next < 15.5.24).
  images: { unoptimized: true },
  // Keep soft-navigated pages warm so tab switches feel instant.
  experimental: {
    staleTimes: {
      dynamic: 30,
      static: 180,
    },
  },
};

export default nextConfig;
