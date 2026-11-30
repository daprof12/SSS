// api.sssng.online → the API on Render (greatprofessor12 account).
// The custom domain is still registered to a service in another Render account, so instead of a
// CNAME this Worker forwards every request to the Render service's own address.
//
// The Render service is on the free plan, which sleeps after 15 idle minutes and answers 502/503
// while it wakes (up to about a minute). So the Worker:
//  - pings /health every 10 minutes (cron below) to keep it awake,
//  - retries a request that hits a sleeping origin until it wakes,
//  - adds CORS headers to its own error replies, so the browser shows a real error instead of
//    "You are offline".
const ORIGIN = 'https://sss-api-ee8e.onrender.com';
const WAKE_STATUSES = new Set([502, 503, 504]);
const WAKE_DEADLINE_MS = 75_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function corsHeaders(request) {
  const origin = request.headers.get('origin');
  return origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {};
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const target = new URL(url.pathname + url.search, ORIGIN);
    const headers = new Headers(request.headers);
    headers.delete('host');
    const ip = request.headers.get('cf-connecting-ip');
    if (ip) headers.set('x-forwarded-for', ip);
    headers.set('x-forwarded-host', url.host);
    headers.set('x-forwarded-proto', 'https');

    // Buffer the body so a retry can resend it (API bodies are small JSON; uploads go elsewhere).
    const hasBody = !['GET', 'HEAD'].includes(request.method);
    const body = hasBody ? await request.arrayBuffer() : undefined;
    const isStream = (request.headers.get('accept') ?? '').includes('text/event-stream');

    const started = Date.now();
    let delay = 1000;
    for (;;) {
      let res;
      try {
        res = await fetch(target, { method: request.method, headers, body, redirect: 'manual' });
      } catch {
        res = null;
      }
      const waking = !res || (WAKE_STATUSES.has(res.status) && !res.headers.get('access-control-allow-origin'));
      // A gateway error without CORS headers came from Render's edge, not the API: the app is waking.
      if (res && (!waking || isStream)) return res;
      if (Date.now() - started + delay > WAKE_DEADLINE_MS) {
        return new Response(
          JSON.stringify({ code: 'api_waking', message: 'The server is starting up. Try again in a moment.' }),
          { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '10', ...corsHeaders(request) } },
        );
      }
      await sleep(delay);
      delay = Math.min(delay * 1.5, 5000);
    }
  },

  // Keeps the free Render service from sleeping.
  async scheduled(_event, _env, ctx) {
    ctx.waitUntil(fetch(`${ORIGIN}/health`).catch(() => {}));
  },
};
