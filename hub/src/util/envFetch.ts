// fetch through the proxy of the environment (HTTPS_PROXY / NO_PROXY).

import { EnvHttpProxyAgent } from 'undici';

let proxyFetch: typeof fetch | undefined;

/**
 * fetch through the proxy of the environment (HTTPS_PROXY / NO_PROXY): on a PaaS the egress proxy is the only way
 * out — to the internet past geo-blocks and to the hosts of the internal network the platform opened for the hub.
 * Node's fetch ignores these variables without NODE_USE_ENV_PROXY, so the proxy goes in as a dispatcher.
 * Without the variables — plain fetch.
 */
export function envFetch(env: NodeJS.ProcessEnv = process.env): typeof fetch {
  if (!env.HTTPS_PROXY && !env.https_proxy) return fetch;
  if (!proxyFetch) {
    const dispatcher = new EnvHttpProxyAgent();
    proxyFetch = (input, init) => fetch(input, { ...init, dispatcher } as RequestInit);
  }
  return proxyFetch;
}
