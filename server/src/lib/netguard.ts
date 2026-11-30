// With many companies, anyone may sign up and name a mail server. It must be on the public
// internet: otherwise the server could be steered into its own network (its database, say).
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { HttpError } from './http.js';
import { multiTenant } from './tenant.js';

const inside = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) inside.addSubnet(network, bits, 'ipv4');
for (const [network, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2002::', 16]] as const) {
  inside.addSubnet(network, bits, 'ipv6');
}

const MAIL_PORTS = new Set([25, 465, 587, 2525, 143, 993]);

export const isInside = (address: string) => {
  // An IPv4 address written inside IPv6 is judged as the IPv4 address.
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
  if (mapped) return inside.check(mapped, 'ipv4');
  return inside.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
};

/**
 * Where to connect for a mail server a company named. With one company the name is used as it is.
 * With many, it is resolved here and the connection goes to the address that was checked, so
 * the name cannot point somewhere else a moment later.
 */
export async function mailTarget(host: string, port: number): Promise<{ host: string; servername?: string }> {
  if (!multiTenant()) return { host };
  if (!MAIL_PORTS.has(port)) throw new HttpError(400, 'Use a usual mail port: 25, 465, 587, 2525, 143 or 993');
  const refused = () => new HttpError(400, 'That mail server is not on the public internet');
  const found = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (found.length === 0 || found.some((item) => isInside(item.address))) throw refused();
  return { host: found[0].address, servername: isIP(host) ? undefined : host };
}
