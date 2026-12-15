/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ["@market-outreach/core", "@market-outreach/db"],
  eslint: { ignoreDuringBuilds: true },
  serverExternalPackages: ["better-sqlite3"],
  // Sales training uploads under 4 MB go through a server action. Vercel
  // rejects request bodies over 4.5 MB, so anything larger is uploaded by the
  // browser straight to Supabase Storage with a signed link instead.
  experimental: { serverActions: { bodySizeLimit: "4.5mb" } },
  // config/*.json is read via fs at runtime with a dynamically-computed path
  // (see packages/core/src/config.ts), which Next's static output-file-tracing
  // can't detect on its own — declare it explicitly so it ships with the
  // deployed serverless functions. (The demo database itself is embedded
  // directly as a JS module — see packages/db/src/demoDbData.ts — since
  // tracing did not reliably include it as a raw file.)
  outputFileTracingIncludes: {
    "/**": ["../../config/*.json", "../../packages/db/src/schema.sql"],
    // The import route streams a gzipped Overture extract off disk. It is
    // scoped to that one route rather than "/**" because the file is several
    // megabytes and every other function would otherwise carry it for nothing.
    "/api/admin/import": ["../../data/*.ndjson.gz"],
  },
};

module.exports = nextConfig;
