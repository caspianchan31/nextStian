import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress, LookupAllOptions, LookupOneOptions } from 'node:dns';
import net from 'node:net';
import { DocsError } from '@/lib/errors';

export const MAX_WEBHOOK_URL_LENGTH = 2048;

export interface ResolvedWebhookAddress {
  address: string;
  family: 4 | 6;
}

export interface SafeWebhookUrlResult {
  url: URL;
  resolvedAddress: string;
  family: 4 | 6;
  resolvedAddresses: ResolvedWebhookAddress[];
}

export type WebhookDnsLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<ResolvedWebhookAddress | LookupAddress>>;

let testDnsLookupOverride: WebhookDnsLookupFn | null = null;

/**
 * In-process unit-test hook to control DNS resolution without loosening any
 * production SSRF/loopback guard or reading any unsafe environment variable.
 */
export function setWebhookDnsLookupForTests(fn: WebhookDnsLookupFn | null): void {
  testDnsLookupOverride = fn;
}

const IPV4_BLOCKED_CIDRS: ReadonlyArray<readonly [number, number]> = [
  // 0.0.0.0/8 — "This network" (RFC 1122)
  [0x00000000, 8],
  // 10.0.0.0/8 — Private-Use (RFC 1918)
  [0x0a000000, 8],
  // 100.64.0.0/10 — Shared Address Space / CGNAT / Tailscale (RFC 6598)
  [0x64400000, 10],
  // 127.0.0.0/8 — Loopback (RFC 1122)
  [0x7f000000, 8],
  // 169.254.0.0/16 — Link-Local / Cloud Instance Metadata (RFC 3927)
  [0xa9fe0000, 16],
  // 172.16.0.0/12 — Private-Use (RFC 1918)
  [0xac100000, 12],
  // 192.0.0.0/24 — IETF Protocol Assignments (RFC 6890)
  [0xc0000000, 24],
  // 192.0.2.0/24 — Documentation TEST-NET-1 (RFC 5737)
  [0xc0000200, 24],
  // 192.88.99.0/24 — Deprecated 6to4 Relay Anycast (RFC 7526)
  [0xc0586300, 24],
  // 192.168.0.0/16 — Private-Use (RFC 1918)
  [0xc0a80000, 16],
  // 198.18.0.0/15 — Benchmarking (RFC 2544)
  [0xc6120000, 15],
  // 198.51.100.0/24 — Documentation TEST-NET-2 (RFC 5737)
  [0xc6336400, 24],
  // 203.0.113.0/24 — Documentation TEST-NET-3 (RFC 5737)
  [0xcb007100, 24],
  // 224.0.0.0/4 — Multicast (RFC 5771)
  [0xe0000000, 4],
  // 240.0.0.0/4 — Reserved / Broadcast 255.255.255.255 (RFC 1112)
  [0xf0000000, 4],
];

function parseIpv4ToInt(ip: string): number | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isBlockedIpv4Int(ipv4: number): boolean {
  const unsigned = ipv4 >>> 0;
  for (const [network, prefixLen] of IPV4_BLOCKED_CIDRS) {
    const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
    if (((unsigned & mask) >>> 0) === (network >>> 0)) {
      return true;
    }
  }
  return false;
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  if (!net.isIPv6(ip)) return null;

  let normalized = ip.toLowerCase();

  // Convert mixed IPv4 suffix (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups.
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    if (lastColon === -1) return null;
    const ipv4Part = normalized.slice(lastColon + 1);
    const ipv4Int = parseIpv4ToInt(ipv4Part);
    if (ipv4Int === null) return null;
    const high = ((ipv4Int >>> 16) & 0xffff).toString(16);
    const low = (ipv4Int & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const doubleColonParts = normalized.split('::');
  if (doubleColonParts.length > 2) return null;

  let groups: string[];
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = normalized.split(':');
    if (groups.length !== 8) return null;
  }

  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function isBlockedIpv6BigInt(value: bigint): boolean {
  // ::/128 (unspecified) and ::1/128 (loopback)
  if (value === 0n || value === 1n) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted and hex forms)
  if (value >> 32n === 0xffffn) {
    return isBlockedIpv4Int(Number(value & 0xffffffffn));
  }

  // ::ffff:0:0:0/96 (IPv4-translated IPv6, RFC 2765 SIIT — non-globally-routable)
  if (value >> 32n === 0xffff0000n) {
    return true;
  }

  // ::/96 (deprecated IPv4-compatible IPv6, RFC 4291 — unconditionally blocked)
  if (value >> 32n === 0n) {
    return true;
  }

  // 64:ff9b::/96 (Well-Known NAT64 prefix, RFC 6052)
  if (value >> 32n === 0x0064ff9b0000000000000000n) {
    return isBlockedIpv4Int(Number(value & 0xffffffffn));
  }

  // 64:ff9b:1::/48 (Local-Use NAT64 prefix, RFC 8215)
  if (value >> 80n === 0x0064ff9b0001n) {
    return true;
  }

  // 2002::/16 (6to4 tunneling — inspect embedded IPv4 in bits 16..47)
  if (value >> 112n === 0x2002n) {
    if (isBlockedIpv4Int(Number((value >> 80n) & 0xffffffffn))) {
      return true;
    }
  }

  // 100::/64 (Discard-Only, RFC 6666)
  if (value >> 64n === 0x0100000000000000n) return true;

  // 2001::/23 (IANA Special-Purpose: Teredo, Benchmarking, ORCHID, etc. — RFC 2928 / RFC 6890)
  // Top 23 bits: 0x2001 << 7 = 0x100080n (covers 2001:0000:: through 2001:01ff:ffff:...)
  if (value >> 105n === 0x100080n) return true;

  // 2001:db8::/32 (Documentation, RFC 3849)
  if (value >> 96n === 0x20010db8n) return true;

  // 3fff::/20 (Documentation, RFC 9637)
  // Top 20 bits: 0x3fff << 4 = 0x3fff0n (covers 3fff:0000:: through 3fff:0fff:ffff:...)
  if (value >> 108n === 0x3fff0n) return true;

  // fc00::/7 (Unique Local Address — fc00:: and fd00::)
  if (value >> 121n === 0x7en) return true;

  // fe80::/10 (Link-Local)
  if (value >> 118n === 0x3fan) return true;

  // fec0::/10 (Deprecated Site-Local)
  if (value >> 118n === 0x3fbn) return true;

  // ff00::/8 (Multicast)
  if (value >> 120n === 0xffn) return true;

  return false;
}

function stripIpBracketsAndZone(raw: string): string {
  let clean = raw.trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }
  return clean;
}

/**
 * Returns `true` if `ip` falls in any private, loopback, link-local, CGNAT,
 * cloud metadata, multicast, reserved, or documentation range (or is malformed).
 * Fail-closed by design.
 */
export function isBlockedIpAddress(ip: string): boolean {
  if (typeof ip !== 'string' || ip.trim() === '' || ip.includes('\0')) {
    return true;
  }

  const clean = stripIpBracketsAndZone(ip);
  const ipVersion = net.isIP(clean);
  if (ipVersion === 4) {
    const parsed = parseIpv4ToInt(clean);
    return parsed === null ? true : isBlockedIpv4Int(parsed);
  }
  if (ipVersion === 6) {
    const parsed = parseIpv6ToBigInt(clean);
    return parsed === null ? true : isBlockedIpv6BigInt(parsed);
  }

  // Fail closed for non-canonical / unrecognized IP representations.
  return true;
}

function isBlockedHostname(rawHostname: string): boolean {
  const normalized = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalized) return true;
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  if (normalized.endsWith('.local')) return true;
  if (normalized.endsWith('.internal')) return true;
  if (normalized === 'metadata.google.internal') return true;
  if (normalized === 'metadata' || normalized === 'instance-data') return true;
  return false;
}

function hasEmbeddedCredentialsInAuthority(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd === -1) return false;
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  return authority.includes('@');
}

/**
 * Strictly validates webhook URL syntax, scheme, credentials, port, hostname,
 * and literal IP addresses without performing DNS resolution.
 */
export function validateWebhookUrlSyntax(rawUrl: string): URL {
  if (typeof rawUrl !== 'string') {
    throw new DocsError('bad_request', 'Webhook URL must be a string');
  }
  if (rawUrl.includes('\0') || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new DocsError('bad_request', 'Webhook URL must not contain control characters');
  }

  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new DocsError(
      'bad_request',
      `Webhook URL must be between 1 and ${MAX_WEBHOOK_URL_LENGTH} characters`,
    );
  }

  if (hasEmbeddedCredentialsInAuthority(trimmed)) {
    throw new DocsError('bad_request', 'Webhook URL must not contain embedded credentials');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DocsError('bad_request', 'Webhook URL is not a valid URL');
  }

  const allowHttp = process.env.NEXTSTIAN_WEBHOOK_ALLOW_HTTP === '1';
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new DocsError('bad_request', 'Webhook URL must use https://');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new DocsError('bad_request', 'Webhook URL must not contain embedded credentials');
  }

  if (parsed.port !== '') {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new DocsError('bad_request', 'Webhook URL port is invalid');
    }
    // Block privileged non-HTTP service ports (SSH, SMTP, DNS, SMB, etc.).
    if (portNum < 1024 && portNum !== 80 && portNum !== 443) {
      throw new DocsError('bad_request', `Webhook URL port ${portNum} is not allowed`);
    }
  }

  const hostname = parsed.hostname.trim().toLowerCase();
  if (!hostname) {
    throw new DocsError('bad_request', 'Webhook URL must include a hostname');
  }

  const unbracketed = stripIpBracketsAndZone(hostname);
  if (net.isIP(unbracketed) !== 0) {
    if (isBlockedIpAddress(unbracketed)) {
      throw new DocsError('bad_request', 'Webhook URL targets a blocked or private IP address');
    }
    return parsed;
  }

  if (isBlockedHostname(hostname)) {
    throw new DocsError('bad_request', 'Webhook URL targets a blocked hostname');
  }

  return parsed;
}

async function performDnsLookup(hostname: string): Promise<ResolvedWebhookAddress[]> {
  const rawResults = testDnsLookupOverride
    ? await testDnsLookupOverride(hostname)
    : await dnsLookup(hostname, { all: true, verbatim: true });

  const normalized: ResolvedWebhookAddress[] = [];
  for (const entry of rawResults) {
    const address = typeof entry.address === 'string' ? entry.address.trim() : '';
    const family = entry.family === 6 ? 6 : entry.family === 4 ? 4 : net.isIP(address);
    if (!address || (family !== 4 && family !== 6)) {
      throw new DocsError('bad_request', 'Webhook DNS resolution returned an invalid IP address');
    }
    normalized.push({ address, family });
  }
  return normalized;
}

/**
 * Resolves `hostname` and verifies that EVERY returned IP address is a public,
 * non-blocked address. Throws `DocsError('bad_request', ...)` if resolution fails
 * or any resolved IP hits the SSRF blocklist.
 */
export async function resolveSafeWebhookAddresses(
  hostname: string,
): Promise<ResolvedWebhookAddress[]> {
  const trimmed = hostname.trim().toLowerCase();
  if (!trimmed || trimmed.includes('\0')) {
    throw new DocsError('bad_request', 'Webhook URL must include a valid hostname');
  }

  const unbracketed = stripIpBracketsAndZone(trimmed);
  const literalFamily = net.isIP(unbracketed);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isBlockedIpAddress(unbracketed)) {
      throw new DocsError('bad_request', 'Webhook URL targets a blocked or private IP address');
    }
    return [{ address: unbracketed, family: literalFamily }];
  }

  if (isBlockedHostname(trimmed)) {
    throw new DocsError('bad_request', 'Webhook URL targets a blocked hostname');
  }

  let resolved: ResolvedWebhookAddress[];
  try {
    resolved = await performDnsLookup(trimmed);
  } catch (error) {
    if (error instanceof DocsError) throw error;
    throw new DocsError('bad_request', 'Webhook hostname could not be resolved');
  }

  if (resolved.length === 0) {
    throw new DocsError('bad_request', 'Webhook hostname did not resolve to any IP address');
  }

  for (const entry of resolved) {
    if (isBlockedIpAddress(entry.address)) {
      throw new DocsError(
        'bad_request',
        'Webhook URL resolves to a blocked or private IP address',
      );
    }
  }

  return resolved;
}

/**
 * Validates a webhook URL end-to-end (syntax, scheme, credentials, port, hostname,
 * literal IP check, and DNS resolution with full-result IP blocklist verification).
 */
export async function assertSafeWebhookUrl(rawUrl: string): Promise<SafeWebhookUrlResult> {
  const url = validateWebhookUrlSyntax(rawUrl);
  const resolvedAddresses = await resolveSafeWebhookAddresses(url.hostname);
  const primary = resolvedAddresses[0]!;
  return {
    url,
    resolvedAddress: primary.address,
    family: primary.family,
    resolvedAddresses,
  };
}

/**
 * Connection-time DNS lookup callback for `node:http` / `node:https` requests.
 * Eliminates DNS Rebinding TOCTOU races by resolving DNS at TCP connect time,
 * verifying EVERY returned address against `isBlockedIpAddress`, and handing
 * only validated IP(s) directly to the underlying socket.
 */
export function createSafeDnsLookup(): net.LookupFunction {
  const lookupImpl = (
    hostname: string,
    options: LookupAllOptions | LookupOneOptions | number | undefined,
    callback: (...args: unknown[]) => void,
  ) => {
    const wantsAll = typeof options === 'object' && options !== null && options.all === true;
    const rawFamily =
      typeof options === 'number'
        ? options
        : typeof options === 'object' && options !== null
          ? options.family
          : undefined;
    const requestedFamily: 4 | 6 | undefined =
      rawFamily === 4 || rawFamily === 'IPv4'
        ? 4
        : rawFamily === 6 || rawFamily === 'IPv6'
          ? 6
          : undefined;

    resolveSafeWebhookAddresses(hostname).then(
      (addresses) => {
        const filtered =
          requestedFamily !== undefined
            ? addresses.filter((item) => item.family === requestedFamily)
            : addresses;

        if (filtered.length === 0) {
          const err = new Error(
            'Webhook hostname did not resolve to an allowed IP address for the requested family',
          ) as NodeJS.ErrnoException;
          err.code = 'ENOTFOUND';
          callback(err);
          return;
        }

        if (wantsAll) {
          callback(
            null,
            filtered.map((item) => ({ address: item.address, family: item.family })),
          );
          return;
        }

        const primary = filtered[0]!;
        callback(null, primary.address, primary.family);
      },
      (error: unknown) => {
        const err =
          error instanceof Error
            ? (error as NodeJS.ErrnoException)
            : (new Error('Webhook DNS lookup blocked') as NodeJS.ErrnoException);
        callback(err);
      },
    );
  };

  return lookupImpl as unknown as net.LookupFunction;
}
