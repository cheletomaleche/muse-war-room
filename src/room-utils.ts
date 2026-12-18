import type { AgentId, MessageTarget } from './types';

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export function errorResponse(message: string, status = 400, code = 'BAD_REQUEST'): Response {
  return jsonResponse({ ok: false, error: message, code }, status);
}

export function otherAgent(agent: AgentId): AgentId {
  return agent === 'muse_a' ? 'muse_b' : 'muse_a';
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function utcDayKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Deterministic SHA-256 scope hash binding task confirmation to exact scope fields.
 * Any mutation to title, description, forbidden rules, deliverable, or assignee
 * produces a different hash and invalidates prior Supervisor confirmation.
 */
export async function computeTaskScopeHash(fields: {
  title: string;
  description: string;
  forbidden: string;
  deliverable: string;
  assignee: AgentId;
}): Promise<string> {
  const canonical = JSON.stringify({
    assignee: fields.assignee,
    deliverable: fields.deliverable.trim(),
    description: fields.description.trim(),
    forbidden: fields.forbidden.trim(),
    title: fields.title.trim(),
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  const bytes = new Uint8Array(digest);
  return Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function detectMentionTarget(
  content: string,
  agentNames: { muse_a: string; muse_b: string },
  explicitTarget?: MessageTarget
): MessageTarget {
  if (explicitTarget && ['all', 'muse_a', 'muse_b', 'supervisor'].includes(explicitTarget)) {
    return explicitTarget;
  }

  const lower = content.toLowerCase();
  const nameA = agentNames.muse_a.toLowerCase();
  const nameB = agentNames.muse_b.toLowerCase();

  const mentionsAll =
    /@(all|both|everyone|兩位|大家)\b/i.test(content) ||
    content.includes('@兩位') ||
    content.includes('@大家');
  if (mentionsAll) return 'all';

  const mentionsA =
    lower.includes('@muse_a') ||
    lower.includes('@musea') ||
    lower.includes(`@${nameA}`) ||
    (nameA.includes(' ') && lower.includes(`@${nameA.replace(/\s+/g, '')}`));

  const mentionsB =
    lower.includes('@muse_b') ||
    lower.includes('@museb') ||
    lower.includes(`@${nameB}`) ||
    (nameB.includes(' ') && lower.includes(`@${nameB.replace(/\s+/g, '')}`));

  if (mentionsA && mentionsB) return 'all';
  if (mentionsA) return 'muse_a';
  if (mentionsB) return 'muse_b';
  return 'all';
}
