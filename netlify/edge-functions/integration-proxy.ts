/**
 * Same-origin proxy for the integration API.
 *
 * Phrase Call and the MCP server are configured with the public app origin
 * (https://knomad.netlify.app), but the API runs on the knomadsync Function.
 * Forward /api/integrations/* there so the SPA fallback never answers an API
 * call with index.html.
 *
 * This is an Edge Function rather than a netlify.toml redirect because Netlify
 * rejects external proxy redirects at deploy time.
 *
 * Keep FUNCTION_ORIGIN in sync with VITE_NEON_SYNC_URL.
 */
const FUNCTION_ORIGIN =
  "https://br-round-sun-bd7b07om-knomadsync.compute.c-8.us-east-2.aws.neon.tech";

export default async function handler(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const target = FUNCTION_ORIGIN + url.pathname + url.search;

  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("content-length");

  const init: RequestInit = { method: request.method, headers };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = await request.arrayBuffer();
  }

  const upstream = await fetch(target, init);

  // The edge runtime may hand back an already-decoded body, so drop the
  // encoding/length headers to avoid a mismatch at the client.
  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.delete("content-encoding");
  responseHeaders.delete("content-length");
  responseHeaders.delete("transfer-encoding");

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

export const config = { path: "/api/integrations/*" };
