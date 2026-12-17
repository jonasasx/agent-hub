// Requirement: Вход через Google OIDC; Вход по приглашению (Google or Keycloak) — authorization code flow with PKCE, state and nonce.
import * as client from 'openid-client';
import { claimValue, parseGroups } from './groups.js';

export interface OidcChecks {
  state: string;
  nonce: string;
  verifier: string;
}

export interface OidcIdentity {
  email: string | null;
  emailVerified: boolean;
  /** `sub` of the provider (multi-user M2): the identity of the user after the first login. */
  subject: string | null;
  /** `name` (scope profile), null when not given. */
  name: string | null;
  /** keycloak-auth D7: the raw ID token, the `id_token_hint` of the provider logout; absent in tests that build identities by hand. */
  idToken?: string | null;
  /** compute-providers D10: the groups of the claim OIDC_GROUPS_CLAIM (id token, else userinfo); null — the provider sent no such claim. */
  groups?: string[] | null;
  /**
   * The groups are unknown this time: userinfo failed (a fault of the provider or the network, not a missing claim). The stored groups stay — a passing
   * fault must not take the access to the pools away (and the deactivation pass would stop the machines).
   */
  groupsUnknown?: boolean;
}

export interface OidcClient {
  /** Builds the provider authorization URL and the values to keep in the browser until the callback. */
  start(opts: { redirectUri: string; prompt?: string; idpHint?: string; uiLocales?: string }): Promise<{ url: string; checks: OidcChecks }>;
  /** Exchanges the code; throws on any state/nonce/PKCE/signature mismatch. */
  finish(currentUrl: URL, checks: OidcChecks): Promise<OidcIdentity>;
  /** keycloak-auth D7: the RP-initiated logout URL; null when the provider has no `end_session_endpoint` or is unreachable. */
  endSessionUrl(opts: { idToken: string | null; postLogoutRedirectUri: string }): Promise<string | null>;
}

export function createOidcClient(opts: { issuer: string; clientId: string; clientSecret: string; groupsClaim?: string }): OidcClient {
  const groupsClaim = opts.groupsClaim ?? 'groups';
  let configPromise: Promise<client.Configuration> | null = null;
  const issuer = new URL(opts.issuer);
  // Plain http is accepted only for a loopback test provider.
  const insecure = issuer.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(issuer.hostname);

  function config(): Promise<client.Configuration> {
    if (!configPromise) {
      configPromise = client
        .discovery(issuer, opts.clientId, opts.clientSecret, undefined, {
          // ID token signatures are verified against the provider JWKS, not only trusted because they
          // came over TLS from the token endpoint (design.md D12).
          execute: insecure ? [client.enableNonRepudiationChecks, client.allowInsecureRequests] : [client.enableNonRepudiationChecks],
        })
        .catch((err: unknown) => {
          configPromise = null; // retry discovery on the next login
          throw err;
        });
    }
    return configPromise;
  }

  return {
    async start({ redirectUri, prompt, idpHint, uiLocales }) {
      const cfg = await config();
      const verifier = client.randomPKCECodeVerifier();
      const checks: OidcChecks = { state: client.randomState(), nonce: client.randomNonce(), verifier };
      const params: Record<string, string> = {
        redirect_uri: redirectUri,
        scope: 'openid email profile',
        response_type: 'code',
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state: checks.state,
        nonce: checks.nonce,
      };
      if (prompt) params.prompt = prompt;
      // keycloak-auth D5: Keycloak skips its own page and goes straight to this identity provider.
      if (idpHint) params.kc_idp_hint = idpHint;
      if (uiLocales) params.ui_locales = uiLocales;
      return { url: client.buildAuthorizationUrl(cfg, params).href, checks };
    },

    async finish(currentUrl, checks) {
      const cfg = await config();
      const tokens = await client.authorizationCodeGrant(cfg, currentUrl, {
        pkceCodeVerifier: checks.verifier,
        expectedState: checks.state,
        expectedNonce: checks.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      const email = typeof claims?.email === 'string' ? claims.email.toLowerCase() : null;
      // Google sends a boolean; some providers send the string "true".
      const ev = claims?.email_verified as unknown;
      const subject = typeof claims?.sub === 'string' && claims.sub ? claims.sub : null;
      const name = typeof claims?.name === 'string' && claims.name.trim() ? claims.name.trim().slice(0, 200) : null;
      // compute-providers D10: the groups of the id token, else of userinfo (a provider that keeps them out of the id token)
      let groups = parseGroups(claimValue(claims as Record<string, unknown> | undefined, groupsClaim));
      let groupsUnknown = false;
      if (groups === null && subject && cfg.serverMetadata().userinfo_endpoint) {
        try {
          const info = await client.fetchUserInfo(cfg, tokens.access_token, subject);
          groups = parseGroups(claimValue(info as Record<string, unknown>, groupsClaim));
        } catch {
          groups = null;
          groupsUnknown = true;
        }
      }
      return { email, emailVerified: ev === true || ev === 'true', subject, name, idToken: tokens.id_token ?? null, groups, ...(groupsUnknown ? { groupsUnknown } : {}) };
    },

    async endSessionUrl({ idToken, postLogoutRedirectUri }) {
      let cfg: client.Configuration;
      try {
        cfg = await config();
      } catch {
        return null;
      }
      if (!cfg.serverMetadata().end_session_endpoint) return null;
      const params: Record<string, string> = { post_logout_redirect_uri: postLogoutRedirectUri, client_id: opts.clientId };
      if (idToken) params.id_token_hint = idToken;
      return client.buildEndSessionUrl(cfg, params).href;
    },
  };
}
