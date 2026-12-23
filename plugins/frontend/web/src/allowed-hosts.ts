import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

// DNS rebinding: a page the user visits points its own DNS name at this server's address, and is then on the
// same origin as it, so neither CORS nor the JSON-only POST stops it. What it cannot do is change the name the
// browser sends in `Host`. So an address and `localhost` always pass, being no name anyone can repoint, and
// any other name must be one the installation listed.
//
// `X-Forwarded-Host` is deliberately not read: a rebound page can send that header itself.

function hostnameOf(entry: string): string | undefined {
  try {
    const { hostname } = new URL(entry.includes('://') ? entry : `http://${entry}`);
    return hostname.replace(/\.$/, '') || undefined;
  } catch { return undefined; }
}

/** `allowed_hosts` as hostnames: hosts or origins, comma-separated. A scheme or port is accepted and ignored,
 *  since a proxy may pass either form of either. Throws on an entry that names no host. */
export function parseAllowedHosts(list: string): ReadonlySet<string> {
  const out = new Set<string>();
  for (const entry of list.split(',').map(s => s.trim()).filter(s => s !== '')) {
    const hostname = hostnameOf(entry);
    if (hostname === undefined || hostname.includes('*')) throw new Error(`"${entry}" is not a host or an origin`);
    out.add(hostname);
  }
  if (out.size === 0) throw new Error('it names no host');
  return out;
}

export function isAllowedHost(req: IncomingMessage, allowed: ReadonlySet<string>): boolean {
  const hostname = hostnameOf(req.headers.host ?? '');
  if (hostname === undefined) return false;
  return hostname === 'localhost' || isIP(hostname.replace(/^\[|\]$/g, '')) !== 0 || allowed.has(hostname);
}
