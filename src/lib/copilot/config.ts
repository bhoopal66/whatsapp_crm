/**
 * The Copilot (the `copilot/` Eve agent, docs/copilot.md) as the app sees
 * it: where it runs and the secret the two share. Pure over `env`, so the
 * rules are tested; server-only by use (the secret never goes to a
 * browser).
 *
 * Off unless all of COPILOT_URL, COPILOT_JWT_SECRET (32+ characters)
 * and NEXT_PUBLIC_SITE_URL (the token's issuer, which the agent checks
 * against its TAAMUL_BASE_URL) are set and valid.
 */

export interface CopilotConfig {
  /** The agent's origin, e.g. https://copilot.example.com. */
  agentUrl: string;
  secret: string;
  /** This app's public origin: the token's `iss`. */
  issuer: string;
}

export const COPILOT_SECRET_MIN = 32;

function origin(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const url = new URL(raw.trim());
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
      return url.origin;
    return null;
  } catch {
    return null;
  }
}

export function readCopilotConfig(
  env: Record<string, string | undefined>
): CopilotConfig | null {
  const agentUrl = origin(env.COPILOT_URL);
  const issuer = origin(env.NEXT_PUBLIC_SITE_URL);
  const secret = env.COPILOT_JWT_SECRET ?? '';
  if (!agentUrl || !issuer || secret.length < COPILOT_SECRET_MIN) return null;
  return { agentUrl, secret, issuer };
}
