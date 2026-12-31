import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/** Thrown when a URL is refused because it does not point at the public internet. */
export class BlockedUrlError extends Error {}

const MAX_REDIRECTS = 5;

const nonPublicV4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT, also Alibaba Cloud metadata
  ['127.0.0.0', 8], // loopback
  ['168.63.129.16', 32], // Azure platform endpoint
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  nonPublicV4.addSubnet(address, prefix, 'ipv4');
}

// For IPv6 only global unicast is allowed. That leaves out loopback, link-local,
// unique local, multicast, and the IPv4-mapped and NAT64 forms that could wrap a
// private IPv4 address.
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const nonPublicV6 = new net.BlockList();
nonPublicV6.addSubnet('2001::', 23, 'ipv6'); // IETF assignments, Teredo
nonPublicV6.addSubnet('2001:db8::', 32, 'ipv6'); // documentation
nonPublicV6.addSubnet('2002::', 16, 'ipv6'); // 6to4, wraps an IPv4 address
nonPublicV6.addSubnet('3fff::', 20, 'ipv6'); // documentation

export function isPublicAddress(address: string): boolean {
  const ip = address.split('%')[0]; // drop an IPv6 zone id
  if (net.isIPv4(ip)) return !nonPublicV4.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return globalV6.check(ip, 'ipv6') && !nonPublicV6.check(ip, 'ipv6');
  return false;
}

const refusal = (hostname: string) =>
  new BlockedUrlError(`${hostname} is not a public internet address`);

/** Checks everything that can be told from the URL itself, before any DNS lookup. */
export function assertAllowedUrl(input: string, base?: string): URL {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    throw new BlockedUrlError('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BlockedUrlError('Only http and https URLs can be read');
  }
  // URL has already turned forms such as 0x7f.1 or 2130706433 into 127.0.0.1.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) throw refusal(host);
  return url;
}

/**
 * A dns.lookup that only returns public addresses. The socket connects to exactly
 * what this returns, so a name cannot pass the check and then resolve elsewhere.
 */
export const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    const allowed = addresses.filter(({ address }) => isPublicAddress(address));
    if (allowed.length === 0) return callback(refusal(hostname), '', 0);
    if (options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
};

const httpAgent = new http.Agent({ lookup: publicLookup });
const httpsAgent = new https.Agent({ lookup: publicLookup });

export interface RequestOptions {
  httpAgent?: http.Agent;
  httpsAgent?: https.Agent;
  maxRedirects: 0;
  validateStatus: (status: number) => boolean;
}

interface Response {
  status: number;
  headers: Record<string, any>;
}

/**
 * Fetches a URL with `get`, refusing non-public destinations on the first request
 * and on every redirect.
 *
 * Behind a proxy it is the proxy that resolves the name and connects, so the agents
 * are left out (they would refuse a proxy on a private address). The name is checked
 * locally instead, and the proxy's own rules remain the real control.
 */
export async function fetchPublic<T extends Response>(
  input: string,
  get: (url: string, options: RequestOptions) => Promise<T>,
  { viaProxy = false } = {}
): Promise<T> {
  let url = assertAllowedUrl(input);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (viaProxy) await assertNotKnownPrivate(url);
    const response = await get(url.href, {
      ...(viaProxy ? {} : { httpAgent, httpsAgent }),
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 400,
    });
    const location = response.headers.location;
    if (response.status < 300 || !location) return response;
    url = assertAllowedUrl(location, url.href);
  }
  throw new BlockedUrlError('Too many redirects');
}

async function assertNotKnownPrivate(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return; // assertAllowedUrl has checked it
  let addresses: dns.LookupAddress[];
  try {
    addresses = await dns.promises.lookup(host, { all: true });
  } catch {
    return; // only the proxy can resolve this name
  }
  if (!addresses.some(({ address }) => isPublicAddress(address))) throw refusal(host);
}
