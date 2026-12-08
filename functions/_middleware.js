// Older deployments published repo internals from output/ (.github, .wrangler, and until 2026-12-08
// notes/scripts/templates: ASSET-CREDITS.md, spread-sitemap-dates.mjs, podcast-*.md, templates/).
// stage_site.js now keeps them out of the deploy, but Pages can keep serving a cached copy of them
// at the apex (s-maxage=86400 + stale-while-revalidate), so answer 404 for these paths here.
// output/_routes.json sends only these paths and /api/* to Functions; everything else stays static.
const BLOCKED = [
  /^\/\.github(\/|$)/,
  /^\/\.wrangler(\/|$)/,
  /^\/templates(\/|$)/,
  /^\/[^/]+\.(md|mjs)$/i,
];

export async function onRequest({ request, next }) {
  const { pathname } = new URL(request.url);
  if (BLOCKED.some((re) => re.test(pathname))) {
    return new Response("Not found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return next();
}
