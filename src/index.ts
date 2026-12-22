import { verifyCloudflareAccessSupervisor } from './access-jwt';
import type { Env } from './types';
export { WarRoomDO } from './war-room';

function extractRequestToken(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    return token || null;
  }
  const headerToken = request.headers.get('X-WarRoom-Token');
  if (headerToken && headerToken.trim()) {
    return headerToken.trim();
  }
  return null;
}

/**
 * Room ACL whitelist (fixes P1-2):
 * Only rooms explicitly listed in ALLOWED_ROOMS (default: DEFAULT_ROOM_ID / "main") may be accessed.
 * Dynamic e2e-* rooms are ONLY accepted when ALLOW_E2E_ROOMS="true" (local .dev.vars only).
 */
function resolveAllowedRoomId(env: Env, url: URL): string | null {
  const defaultRoom = (env.DEFAULT_ROOM_ID || 'main').trim() || 'main';
  const requested = (url.searchParams.get('room') || defaultRoom).trim();

  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(requested)) {
    return null;
  }

  const allowedSet = new Set(
    (env.ALLOWED_ROOMS || defaultRoom)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );

  if (allowedSet.has(requested)) {
    return requested;
  }

  if (env.ALLOW_E2E_ROOMS === 'true' && requested.startsWith('e2e-')) {
    return requested;
  }

  return null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Minimal public health check (no internal config disclosure)
    if (url.pathname === '/api/health') {
      return new Response(JSON.stringify({ ok: true }), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }

    // All /api/* requests enforce room ACL and delegate dynamic token verification to WarRoomDO
    if (url.pathname.startsWith('/api/')) {
      const roomId = resolveAllowedRoomId(env, url);
      if (!roomId) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'Room is not in ALLOWED_ROOMS whitelist',
            code: 'ROOM_FORBIDDEN',
          }),
          {
            status: 403,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          }
        );
      }

      // 1. Verify Cloudflare Access RS256 JWT at Worker edge (never trusts raw email header)
      const cfAccessSupervisor = await verifyCloudflareAccessSupervisor(request, env);
      const token = extractRequestToken(request);
      const isAuthCheck = url.pathname === '/api/auth/check';
      // QR exchange carries its one-time code in the body, no token yet.
      const isQrExchange = url.pathname === '/api/qr-login/exchange';
      const isWsWithTicket = url.pathname === '/api/ws' && Boolean(url.searchParams.get('ticket'));

      // Fast-reject completely unauthenticated API probes at edge before waking DO
      if (!cfAccessSupervisor && !token && !isAuthCheck && !isWsWithTicket && !isQrExchange) {
        return new Response(
          JSON.stringify({ ok: false, error: 'Unauthorized: invalid or missing token' }),
          {
            status: 401,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          }
        );
      }

      // Strip any externally spoofed internal headers before forwarding to WarRoomDO
      const forwardedHeaders = new Headers(request.headers);
      forwardedHeaders.delete('X-WarRoom-Role');
      forwardedHeaders.delete('X-WarRoom-Room-Id');
      forwardedHeaders.delete('X-WarRoom-Cf-Access');
      forwardedHeaders.delete('X-WarRoom-Internal-Token');

      forwardedHeaders.set('X-WarRoom-Room-Id', roomId);
      if (cfAccessSupervisor) {
        forwardedHeaders.set('X-WarRoom-Cf-Access', '1');
      }
      if (token) {
        forwardedHeaders.set('X-WarRoom-Internal-Token', token);
      }

      const id = env.WAR_ROOM.idFromName(roomId);
      const stub = env.WAR_ROOM.get(id);

      const forwardedRequest = new Request(request.url, {
        method: request.method,
        headers: forwardedHeaders,
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      });
      return stub.fetch(forwardedRequest);
    }

    // Everything else served from Cloudflare Workers Static Assets.
    // Force a correct Content-Type by path: an assets re-upload once stored
    // index.html/i18n.js as application/octet-stream, which made Brave
    // download the page instead of rendering it (Chrome sniffed, Brave didn't).
    const assetResponse = await env.ASSETS.fetch(request);
    const contentTypes: Record<string, string> = {
      '/': 'text/html; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
      '/manifest.json': 'application/manifest+json; charset=utf-8',
      '/manifest.en.json': 'application/manifest+json; charset=utf-8',
    };
    const ext = url.pathname.includes('.')
      ? url.pathname.slice(url.pathname.lastIndexOf('.')).toLowerCase()
      : '';
    const forcedType = contentTypes[url.pathname] || contentTypes[ext];
    if (!forcedType || assetResponse.status >= 300) return assetResponse;
    const headers = new Headers(assetResponse.headers);
    headers.set('content-type', forcedType);
    // The Service Worker script itself must never be HTTP-cached, or
    // browsers may keep running a stale SW and miss updates.
    if (url.pathname === '/sw.js') {
      headers.set('cache-control', 'no-cache');
      headers.set('service-worker-allowed', '/');
    }
    // The HTML shell must revalidate on every navigation, or phones
    // keep booting a stale shell (old asset versions, old UI) from
    // the HTTP cache even though a new deploy is live.
    if (url.pathname === '/' || url.pathname.endsWith('.html')) {
      headers.set('cache-control', 'no-cache');
    }
    // Versioned assets (?v=...) are immutable per version.
    if (url.searchParams.has('v')) {
      headers.set('cache-control', 'public, max-age=31536000, immutable');
    }
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
} satisfies ExportedHandler<Env>;
