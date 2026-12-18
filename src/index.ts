import { verifyCloudflareAccessSupervisor } from './access-jwt';
import type { AuthRole, Env } from './types';
export { WarRoomDO } from './war-room';

function timingSafeEquals(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < bufA.byteLength; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

function isUsableSecret(secret: string | undefined): secret is string {
  if (!secret) return false;
  const trimmed = secret.trim();
  if (trimmed.length < 16) return false;
  if (trimmed.startsWith('replace-with-')) return false;
  return true;
}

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

async function authenticateRequest(request: Request, env: Env): Promise<AuthRole | null> {
  // 1. Optional Cloudflare Access (Zero Trust): verifies RS256 Cf-Access-Jwt-Assertion signature!
  //    Never trusts raw Cf-Access-Authenticated-User-Email header alone.
  if (await verifyCloudflareAccessSupervisor(request, env)) {
    return 'supervisor';
  }

  // 2. Scoped Bearer / X-WarRoom-Token check (strict identity isolation)
  const token = extractRequestToken(request);
  if (!token) return null;

  if (isUsableSecret(env.SUPERVISOR_TOKEN) && timingSafeEquals(token, env.SUPERVISOR_TOKEN)) {
    return 'supervisor';
  }
  if (isUsableSecret(env.MUSE_A_TOKEN) && timingSafeEquals(token, env.MUSE_A_TOKEN)) {
    return 'muse_a';
  }
  if (isUsableSecret(env.MUSE_B_TOKEN) && timingSafeEquals(token, env.MUSE_B_TOKEN)) {
    return 'muse_b';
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

    // Check whoami for browser auto-login (CF Access JWT or stored token)
    if (url.pathname === '/api/auth/check') {
      const hasExplicitToken = Boolean(extractRequestToken(request));
      const role = await authenticateRequest(request, env);
      if (!role) {
        return new Response(
          JSON.stringify({
            ok: false,
            authenticated: false,
            error: hasExplicitToken ? 'Token 無效，請重新確認' : undefined,
          }),
          {
            status: hasExplicitToken ? 401 : 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          }
        );
      }
      return new Response(JSON.stringify({ ok: true, authenticated: true, role }), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    }

    // All other /api/* requests enforce room ACL and route to WarRoomDO
    if (url.pathname.startsWith('/api/')) {
      const roomId = resolveAllowedRoomId(env, url);
      if (!roomId) {
        return new Response(
          JSON.stringify({ ok: false, error: 'Room is not in ALLOWED_ROOMS whitelist', code: 'ROOM_FORBIDDEN' }),
          {
            status: 403,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          }
        );
      }

      const id = env.WAR_ROOM.idFromName(roomId);
      const stub = env.WAR_ROOM.get(id);

      // WebSocket upgrades authenticate via one-time ?ticket=... inside the DO or verified auth
      if (url.pathname === '/api/ws') {
        const role = await authenticateRequest(request, env);
        const ticket = url.searchParams.get('ticket');
        if (!role && !ticket) {
          return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
            status: 401,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          });
        }
        const forwardedHeaders = new Headers(request.headers);
        forwardedHeaders.delete('X-WarRoom-Role');
        forwardedHeaders.set('X-WarRoom-Room-Id', roomId);
        if (role) {
          forwardedHeaders.set('X-WarRoom-Role', role);
        }
        return stub.fetch(
          new Request(request.url, {
            method: request.method,
            headers: forwardedHeaders,
          })
        );
      }

      const role = await authenticateRequest(request, env);
      if (!role) {
        return new Response(
          JSON.stringify({ ok: false, error: 'Unauthorized: invalid or missing token' }),
          {
            status: 401,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          }
        );
      }

      // Forward request with verified server-stamped role & roomId (strip any spoofed headers)
      const forwardedHeaders = new Headers(request.headers);
      forwardedHeaders.set('X-WarRoom-Role', role);
      forwardedHeaders.set('X-WarRoom-Room-Id', roomId);

      const forwardedRequest = new Request(request.url, {
        method: request.method,
        headers: forwardedHeaders,
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      });
      return stub.fetch(forwardedRequest);
    }

    // Everything else served from Cloudflare Workers Static Assets
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
