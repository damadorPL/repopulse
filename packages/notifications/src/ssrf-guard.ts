import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { LookupFunction } from "node:net";

import { WebhookUrlError } from "./webhook-url-error.js";

/**
 * SSRF protection for user-supplied webhook URLs. In a Coolify deployment the worker shares a
 * Docker network with Postgres, Redis and the host, so a webhook must never reach a private,
 * loopback or cloud-metadata address unless the operator opts in.
 *
 * Two layers:
 * 1. `validateWebhookUrl` checks the URL and every address its hostname resolves to (rule creation,
 *    and again before each delivery).
 * 2. `createGuardedLookup` re-checks inside the socket's DNS lookup, so the address that is
 *    actually connected to is the one that was checked (no DNS-rebinding window).
 */

/** IPv6 loopback (`::1`) overlaps with the deprecated `::/96` range, so check it separately. */
const loopbackV6 = new BlockList();
loopbackV6.addAddress("::1", "ipv6");

/** Private networks that `ALLOW_INTERNAL_WEBHOOK_HOSTS` can open up (self-hosted Gotify/ntfy). */
const internal = new BlockList();
// loopback
internal.addSubnet("127.0.0.0", 8, "ipv4");
internal.addSubnet("10.0.0.0", 8, "ipv4");
// includes Docker's default bridge networks
internal.addSubnet("172.16.0.0", 12, "ipv4");
internal.addSubnet("192.168.0.0", 16, "ipv4");
// carrier-grade NAT (Tailscale and similar)
internal.addSubnet("100.64.0.0", 10, "ipv4");
internal.addAddress("::1", "ipv6");
// unique local
internal.addSubnet("fc00::", 7, "ipv6");

/** Never reachable, even with the opt-in: link-local (cloud metadata), unspecified, multicast, reserved. */
const forbidden = new BlockList();
forbidden.addSubnet("0.0.0.0", 8, "ipv4");
// 169.254.169.254 = AWS/GCP/Azure metadata
forbidden.addSubnet("169.254.0.0", 16, "ipv4");
// IETF protocol assignments
forbidden.addSubnet("192.0.0.0", 24, "ipv4");
// TEST-NET-1
forbidden.addSubnet("192.0.2.0", 24, "ipv4");
// benchmarking
forbidden.addSubnet("198.18.0.0", 15, "ipv4");
// TEST-NET-2
forbidden.addSubnet("198.51.100.0", 24, "ipv4");
// TEST-NET-3
forbidden.addSubnet("203.0.113.0", 24, "ipv4");
// multicast
forbidden.addSubnet("224.0.0.0", 4, "ipv4");
// reserved + broadcast
forbidden.addSubnet("240.0.0.0", 4, "ipv4");
forbidden.addAddress("::", "ipv6");
// IPv4-compatible IPv6 (deprecated)
forbidden.addSubnet("::", 96, "ipv6");
// NAT64 well-known prefix
forbidden.addSubnet("64:ff9b::", 96, "ipv6");
// NAT64 local-use prefix
forbidden.addSubnet("64:ff9b:1::", 48, "ipv6");
// discard-only
forbidden.addSubnet("100::", 64, "ipv6");
// Teredo
forbidden.addSubnet("2001::", 32, "ipv6");
// documentation
forbidden.addSubnet("2001:db8::", 32, "ipv6");
// 6to4
forbidden.addSubnet("2002::", 16, "ipv6");
// link-local
forbidden.addSubnet("fe80::", 10, "ipv6");
// multicast
forbidden.addSubnet("ff00::", 8, "ipv6");

/**
 * Which hosts may resolve to internal addresses: none (default), all (`true`), or a list of
 * hostnames (`ALLOW_INTERNAL_WEBHOOK_HOSTS=gotify,ntfy.lan`).
 */
export type InternalHostsPolicy =
  | { mode: "none" }
  | { mode: "all" }
  | { mode: "list"; hosts: ReadonlySet<string> };

export const parseInternalHostsPolicy = (raw: string | undefined): InternalHostsPolicy => {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "" || value === "false" || value === "0" || value === "no") {
    return { mode: "none" };
  }
  if (value === "true" || value === "1" || value === "yes" || value === "*") {
    return { mode: "all" };
  }
  const hosts = value
    .split(",")
    .map((host) => host.trim().replace(/\.$/u, ""))
    .filter(Boolean);
  return hosts.length > 0 ? { mode: "list", hosts: new Set(hosts) } : { mode: "none" };
};

export const internalHostsPolicyFromEnv = (
  env: Record<string, string | undefined> = process.env,
): InternalHostsPolicy => parseInternalHostsPolicy(env.ALLOW_INTERNAL_WEBHOOK_HOSTS);

/** `::ffff:127.0.0.1` / `::ffff:7f00:1` → `127.0.0.1`; anything else unchanged. */
const unmapIPv4 = (address: string): string => {
  const lower = address.toLowerCase();
  const dotted = /^(?:0{0,4}:){0,5}:?ffff:(?<ipv4>\d{1,3}(?:\.\d{1,3}){3})$/u.exec(lower);
  const ipv4 = dotted?.groups?.ipv4;
  if (ipv4 !== undefined) {
    return ipv4;
  }
  const hex = /^(?:0{0,4}:){0,5}:?ffff:(?<high>[0-9a-f]{1,4}):(?<low>[0-9a-f]{1,4})$/u.exec(lower);
  const highHex = hex?.groups?.high;
  const lowHex = hex?.groups?.low;
  if (highHex !== undefined && lowHex !== undefined) {
    const high = Number.parseInt(highHex, 16);
    const low = Number.parseInt(lowHex, 16);
    return `${Math.floor(high / 256)}.${high % 256}.${Math.floor(low / 256)}.${low % 256}`;
  }
  return address;
};

export type AddressClass = "public" | "internal" | "forbidden";

/** Classifies one resolved IP address. Unparseable input counts as forbidden. */
export const classifyAddress = (address: string): AddressClass => {
  const ip = unmapIPv4(address.replaceAll(/^\[|\]$/gu, "").replace(/%.*$/u, ""));
  const family = isIP(ip);
  if (family === 0) {
    return "forbidden";
  }
  const type = family === 4 ? "ipv4" : "ipv6";
  if (type === "ipv6" && loopbackV6.check(ip, "ipv6")) {
    return "internal";
  }
  if (forbidden.check(ip, type)) {
    return "forbidden";
  }
  if (internal.check(ip, type)) {
    return "internal";
  }
  return "public";
};

const hostAllowsInternal = (hostname: string, policy: InternalHostsPolicy): boolean => {
  if (policy.mode === "all") {
    return true;
  }
  if (policy.mode === "list") {
    return policy.hosts.has(hostname.toLowerCase().replace(/\.$/u, ""));
  }
  return false;
};

/** The reason an address may not be contacted for `hostname`, or `null` when it may. */
const blockReason = (
  hostname: string,
  address: string,
  policy: InternalHostsPolicy,
): string | null => {
  const kind = classifyAddress(address);
  if (kind === "public") {
    return null;
  }
  if (kind === "internal" && hostAllowsInternal(hostname, policy)) {
    return null;
  }
  const target = hostname === address ? address : `${hostname} (${address})`;
  return kind === "forbidden"
    ? `${target} is a link-local, metadata or reserved address and can never receive webhooks.`
    : `${target} is a private or loopback address. Set ALLOW_INTERNAL_WEBHOOK_HOSTS on the server to allow internal hosts.`;
};

export type ResolveAll = (hostname: string) => Promise<LookupAddress[]>;

const defaultResolveAll: ResolveAll = async (hostname) =>
  await dnsLookup(hostname, { all: true, order: "verbatim" });

export interface ValidateWebhookUrlOptions {
  policy?: InternalHostsPolicy;
  /** DNS resolver (tests). */
  resolveAll?: ResolveAll;
}

/** URL hostname without IPv6 brackets. */
const bareHostname = (url: URL): string => url.hostname.replaceAll(/^\[|\]$/gu, "");

/**
 * Parses `urlString`, requires `http:`/`https:`, resolves the hostname and rejects it when any
 * resolved address is blocked. Throws `WebhookUrlError` (a permanent `NotificationDeliveryError`).
 */
export const validateWebhookUrl = async (
  urlString: string,
  options: ValidateWebhookUrlOptions = {},
): Promise<URL> => {
  const policy = options.policy ?? internalHostsPolicyFromEnv();
  const resolveAll = options.resolveAll ?? defaultResolveAll;

  let url: URL;
  try {
    url = new URL(urlString.trim());
  } catch {
    throw new WebhookUrlError("Enter a valid URL, starting with https://");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new WebhookUrlError(
      `Only http:// and https:// URLs are supported (got ${url.protocol.replace(/:$/u, "")}).`,
    );
  }
  const hostname = bareHostname(url);
  if (!hostname) {
    throw new WebhookUrlError("The URL has no host name.");
  }

  let addresses: LookupAddress[];
  if (isIP(hostname)) {
    addresses = [{ address: hostname, family: isIP(hostname) }];
  } else {
    try {
      addresses = await resolveAll(hostname);
    } catch (error) {
      throw new WebhookUrlError(`Could not resolve ${hostname}. Check the host name.`, error);
    }
  }
  if (addresses.length === 0) {
    throw new WebhookUrlError(`Could not resolve ${hostname}. Check the host name.`);
  }

  for (const { address } of addresses) {
    const reason = blockReason(hostname, address, policy);
    if (reason !== null) {
      throw new WebhookUrlError(reason);
    }
  }
  return url;
};

const normalizeFamily = (
  familyOption: Parameters<LookupFunction>[1]["family"],
): number | undefined => {
  if (familyOption === "IPv4") {
    return 4;
  }
  if (familyOption === "IPv6") {
    return 6;
  }
  return familyOption;
};

const resolveGuardedAddresses = async (
  hostname: string,
  familyOption: Parameters<LookupFunction>[1]["family"],
  policy: InternalHostsPolicy,
  resolveAll: ResolveAll,
): Promise<LookupAddress[]> => {
  const resolved = await resolveAll(hostname);
  const family = normalizeFamily(familyOption);
  const addresses =
    family === 4 || family === 6 ? resolved.filter((a) => a.family === family) : resolved;
  for (const { address } of addresses) {
    const reason = blockReason(hostname, address, policy);
    if (reason !== null) {
      throw new WebhookUrlError(reason);
    }
  }
  if (addresses.length === 0) {
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
  }
  return addresses;
};

/**
 * A `net` lookup function that resolves like `dns.lookup` but fails the connection when any
 * address is blocked. Handles both call shapes (`all: true` is used by Happy Eyeballs).
 */
export const createGuardedLookup =
  (policy: InternalHostsPolicy, resolveAll: ResolveAll = defaultResolveAll): LookupFunction =>
  // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Node net LookupFunction is a required callback-based contract.
  (hostname, options, callback) => {
    void (async () => {
      let addresses: LookupAddress[];
      try {
        addresses = await resolveGuardedAddresses(hostname, options.family, policy, resolveAll);
      } catch (error) {
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Forwarding error to Node net LookupFunction callback.
        callback(error instanceof Error ? error : new Error(String(error)), "", 0);
        return;
      }
      if (options.all === true) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion, promise/prefer-await-to-callbacks -- @types/node LookupFunction omits the all:true LookupAddress[] overload.
        (callback as unknown as (err: null, addresses: LookupAddress[]) => void)(null, addresses);
        return;
      }
      const [first] = addresses;
      if (first === undefined) {
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Forwarding ENOTFOUND to Node net LookupFunction callback.
        callback(new Error(`getaddrinfo ENOTFOUND ${hostname}`), "", 0);
        return;
      }
      // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Forwarding resolved address to Node net LookupFunction callback.
      callback(null, first.address, first.family);
    })();
  };
