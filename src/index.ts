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

function extractBearerToken(request: Request): string | null {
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

function authenticateRequest(request: Request, env: Env): AuthRole | null {
  // 1. Optional Cloudflare Access (Zero Trust) auto-auth for Supervisor browser sessions
  const cfEmail = request.headers.get('Cf-Access-Authenticated-User-Email');
  if (
    cfEmail &&
    env.CF_ACCESS_ALLOWED_EMAIL &&
    cfEmail.toLowerCase().trim() === env.CF_ACCESS_ALLOWED_EMAIL.toLowerCase().trim()
  ) {
    return 'supervisor';
  }

  // 2. Scoped Bearer Token check (strict identity isolation)
  const token = extractBearerToken(request);
  if (!token) return null;

  if (env.SUPERVISOR_TOKEN && timingSafeEquals(token, env.SUPERVISOR_TOKEN)) {
    return 'supervisor';
  }
  if (env.MUSE_A_TOKEN && timingSafeEquals(token, env.MUSE_A_TOKEN)) {
    return 'muse_a';
  }
  if (env.MUSE_B_TOKEN && timingSafeEquals(token, env.MUSE_B_TOKEN)) {
    return 'muse_b';
  }
  return null;
}

function getRoomStub(env: Env, url: URL): DurableObjectStub {
  const roomId = (url.searchParams.get('room') || env.DEFAULT_ROOM_ID || 'main')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 48) || 'main';
  const id = env.WAR_ROOM.idFromName(roomId);
  return env.WAR_ROOM.get(id);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Public health check (exposes no sensitive data)
    if (url.pathname === '/api/health') {
      const configured = Boolean(env.SUPERVISOR_TOKEN && env.MUSE_A_TOKEN && env.MUSE_B_TOKEN);
      return new Response(
        JSON.stringify({
          ok: true,
          service: 'muse-war-room',
          tokens_configured: configured,
          cf_access_enabled: Boolean(env.CF_ACCESS_ALLOWED_EMAIL),
        }),
        {
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        }
      );
    }

    // Check whoami for browser auto-login (e.g. Cloudflare Access or stored token)
    if (url.pathname === '/api/auth/check') {
      const hasExplicitToken = Boolean(extractBearerToken(request));
      const role = authenticateRequest(request, env);
      if (!role) {
        return new Response(
          JSON.stringify({ ok: false, authenticated: false, error: hasExplicitToken ? 'Token 無效，請重新確認' : undefined }),
          {
            status: hasExplicitToken ? 401 : 200,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          }
        );
      }
      return new Response(JSON.stringify({ ok: true, authenticated: true, role }), {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    // All other /api/* requests route to the WarRoom Durable Object
    if (url.pathname.startsWith('/api/')) {
      const stub = getRoomStub(env, url);

      // WebSocket upgrades can authenticate via one-time ?ticket=... inside the DO, or via Bearer header
      if (url.pathname === '/api/ws') {
        const role = authenticateRequest(request, env);
        const ticket = url.searchParams.get('ticket');
        if (!role && !ticket) {
          return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
            status: 401,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          });
        }
        const forwardedHeaders = new Headers(request.headers);
        forwardedHeaders.delete('X-WarRoom-Role');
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

      const role = authenticateRequest(request, env);
      if (!role) {
        return new Response(
          JSON.stringify({ ok: false, error: 'Unauthorized: invalid or missing token' }),
          {
            status: 401,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          }
        );
      }

      // Forward request with verified server-stamped role (strip any spoofed header first)
      const forwardedHeaders = new Headers(request.headers);
      forwardedHeaders.set('X-WarRoom-Role', role);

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
