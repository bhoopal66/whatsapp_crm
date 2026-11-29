import {
  extractBearerToken,
  localDev,
  verifyJwtHmac,
  type AuthFn,
} from 'eve/channels/auth';
import { eveChannel } from 'eve/channels/eve';

import { COPILOT_ROLES, parsePrincipal, taamulBaseUrl } from '../lib/config.ts';

/**
 * Who may talk to the Copilot: a staff member the CRM signed in. The
 * app's proxy (`/api/copilot/*`, owners and admins only) mints a
 * short-lived HS256 token for every call with COPILOT_JWT_SECRET:
 *   iss  the CRM's origin (TAAMUL_BASE_URL)
 *   aud  "taamul-copilot"
 *   sub  "<workspace id>:<user id>"  → the memory principal
 *   role "owner" | "admin"
 * One deployment serves ONE workspace (its API key's): a token for
 * another workspace is refused, so nobody reads a workspace through a
 * key that is not theirs. `localDev()` only ever admits `eve dev`.
 */
function taamulStaff(): AuthFn<Request> {
  return async (request) => {
    const secret = process.env.COPILOT_JWT_SECRET;
    const workspace = (process.env.TAAMUL_ACCOUNT_ID ?? '').toLowerCase();
    if (!secret || !workspace) return null;
    const issuer = taamulBaseUrl(process.env);
    const result = await verifyJwtHmac(
      extractBearerToken(request.headers.get('authorization')),
      {
        algorithm: 'HS256',
        issuer,
        audiences: ['taamul-copilot'],
        secret,
        claims: { role: [...COPILOT_ROLES] },
      }
    );
    if (!result.ok) return null;
    const who = parsePrincipal(result.sessionAuth.principalId, issuer);
    if (!who || who.workspaceId !== workspace) return null;
    return result.sessionAuth;
  };
}

export default eveChannel({
  auth: [taamulStaff(), localDev()],
});
