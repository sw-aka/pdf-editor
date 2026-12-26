import type { NextConfig } from "next";

/**
 * Two build targets share this config:
 *
 *  - Web (default): regular `next build`, deployed to Vercel. Nothing
 *    Capacitor-related applies.
 *  - Capacitor (`NEXT_PUBLIC_BUILD_TARGET=capacitor`): static export into
 *    `out/`, which `npx cap sync` copies into the iOS / Android shells.
 *    The app is 100% client-side (no API routes, no server actions), so
 *    `output: "export"` changes packaging only — not behavior.
 *
 * The env var is `NEXT_PUBLIC_` so client code (e.g. the offline-mode gate in
 * `src/components/PdfEditor.tsx`) can branch on the same flag at build time.
 */
const isCapacitorBuild = process.env.NEXT_PUBLIC_BUILD_TARGET === "capacitor";

/**
 * Response headers for the hosted site. The policy backs up the app's core
 * promise in the browser itself: `connect-src 'self'` stops a bug or a
 * hostile document from opening connections to another server.
 *
 *  - `script-src 'unsafe-inline'`: Next.js puts inline bootstrap scripts in
 *    statically rendered pages, and a nonce would force a server render for
 *    every visit. Untrusted document HTML therefore never touches this page;
 *    it is laid out in a frame with its own script-free policy (`convert.ts`).
 *  - `'wasm-unsafe-eval'`: pdf.js's image decoders. It doesn't allow `eval`.
 *  - `style-src 'unsafe-inline'`: drag-and-drop and the page editor position
 *    elements through inline styles.
 *  - `data:` / `blob:` images: page previews and files the user picked.
 *  - Development also needs `eval` for hot reloading.
 */
const isDevServer = process.env.NODE_ENV === "development";
const contentSecurityPolicy = [
  "default-src 'none'",
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${isDevServer ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), geolocation=(), microphone=()" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // It would cover the first button of the bar at the bottom on phones.
  devIndicators: false,
  reactCompiler: true,
  ...(isCapacitorBuild && {
    output: "export",
    // The default next/image loader needs a server; the export build must
    // not accidentally break if next/image is ever introduced.
    images: { unoptimized: true },
  }),
  // Web only: `headers()` needs a server and is ignored by static export.
  // The offline-mode service worker must never be served with a long cache
  // lifetime, or a buggy worker could pin itself on users' devices.
  ...(!isCapacitorBuild && {
    headers: async () => [
      { source: "/:path*", headers: securityHeaders },
      {
        source: "/sw.js",
        headers: [
          {
            key: "Cache-Control",
            value: "no-cache, no-store, must-revalidate",
          },
        ],
      },
    ],
  }),
};

export default nextConfig;
