// Sign in with ICKU (Eduport's employee sign-in), 2026-12-29. Standard OpenID Connect: authorization code flow with PKCE (S256),
// client secret by HTTP Basic, scopes "openid profile employee". The protocol work is done by the oauth4webapi library (the same flow
// the YouTube Monitor and the Offline Fee Ledger run live). ICKU says who someone is (an EP number and a name, never an e-mail);
// app_auth.users.employee_number says whether they get in and with which role. Password sign-in stays as it is.
import * as oauth from 'oauth4webapi';
import type { Env } from './env';

const SCOPE = 'openid profile employee';

export interface IckuSettings { issuer: string; clientId: string; secret: string; appUrl: string }

/** null = ICKU is not set up on this Worker (ICKU_CLIENT_ID and ICKU_CLIENT_SECRET are both needed): the login page offers password only.
 *  APP_URL = the exact address registered with ICKU (the callback is <APP_URL>/auth/callback); without it, the request's own origin. */
export function ickuSettings(env: Env, origin: string): IckuSettings | null {
  const issuer = (env.ICKU_ISSUER || 'https://icku.eduport.in/oidc').trim();
  const clientId = (env.ICKU_CLIENT_ID || '').trim(); const secret = (env.ICKU_CLIENT_SECRET || '').trim();
  const appUrl = (env.APP_URL || origin || '').trim().replace(/\/$/, '');
  if (!clientId || !secret || !appUrl) return null;
  return { issuer, clientId, secret, appUrl };
}

/** "ep 1042", "EP1042 " or "Ep-1042" -> "EP1042"; null = not an EP number (every ICKU employee number is EP + digits) */
export function normalizeEp(raw: unknown): string | null {
  const s = String(raw ?? '').toUpperCase().replace(/[\s-]/g, '');
  return /^EP\d+$/.test(s) ? s : null;
}

export const callbackUrl = (s: IckuSettings) => `${s.appUrl}/auth/callback`;

// the discovery document, kept for the life of this Worker instance
const servers = new Map<string, oauth.AuthorizationServer>();
async function server(s: IckuSettings): Promise<oauth.AuthorizationServer> {
  let as = servers.get(s.issuer);
  if (!as) {
    const issuer = new URL(s.issuer);
    as = await oauth.processDiscoveryResponse(issuer, await oauth.discoveryRequest(issuer));
    servers.set(s.issuer, as);
  }
  return as;
}
const client = (s: IckuSettings): oauth.Client => ({ client_id: s.clientId });

export interface IckuTx { verifier: string; state: string; nonce: string; next?: string }

/** Step 1: ICKU's sign-in address, plus the values to keep (in a short-lived HttpOnly cookie) until the person comes back. */
export async function startSignIn(s: IckuSettings): Promise<{ url: string; tx: IckuTx }> {
  const as = await server(s);
  if (!as.authorization_endpoint) throw new Error('ICKU discovery has no authorization endpoint');
  const tx: IckuTx = { verifier: oauth.generateRandomCodeVerifier(), state: oauth.generateRandomState(), nonce: oauth.generateRandomNonce() };
  const url = new URL(as.authorization_endpoint);
  url.searchParams.set('client_id', s.clientId);
  url.searchParams.set('redirect_uri', callbackUrl(s));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', SCOPE);
  url.searchParams.set('code_challenge', await oauth.calculatePKCECodeChallenge(tx.verifier));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', tx.state);
  url.searchParams.set('nonce', tx.nonce);
  return { url: url.href, tx };
}

/** Step 2: the person is back. The library checks the state, swaps the code for tokens with the client secret, then checks the id
 *  token's issuer, audience, expiry and nonce. The token comes straight from ICKU over TLS (OpenID Connect Core 3.1.3.7). */
export async function finishSignIn(s: IckuSettings, search: string, tx: IckuTx): Promise<{ sub: string; employeeNumber: string | null; name: string | null }> {
  const as = await server(s); const c = client(s);
  const params = oauth.validateAuthResponse(as, c, new URLSearchParams(search), tx.state);
  const res = await oauth.authorizationCodeGrantRequest(as, c, oauth.ClientSecretBasic(s.secret), params, callbackUrl(s), tx.verifier);
  const tokens = await oauth.processAuthorizationCodeResponse(as, c, res, { expectedNonce: tx.nonce, requireIdToken: true });
  let claims: Record<string, unknown> = { ...oauth.getValidatedIdTokenClaims(tokens) };
  if (!claims.employee_number) {
    const info = await oauth.processUserInfoResponse(as, c, String(claims.sub), await oauth.userInfoRequest(as, c, tokens.access_token));
    claims = { ...claims, ...info };
  }
  return {
    sub: String(claims.sub),
    employeeNumber: claims.employee_number ? String(claims.employee_number) : null,
    name: typeof claims.name === 'string' ? claims.name.trim() : null,
  };
}
