import dns from "node:dns/promises";
import net from "node:net";

export function isPrivateIp(address: string): boolean {
  if (net.isIP(address) === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99) || (b === 175 && c === 48) || (b === 31 && c === 196) || (b === 52 && c === 193))) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224;
  }
  if (net.isIP(address) === 6) {
    const normalized = address.toLowerCase();
    const firstGroups = normalized.split("::")[0]?.split(":") ?? [];
    const secondGroup = Number.parseInt(firstGroups[1] ?? "0", 16);
    return normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("::") ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb") ||
      normalized.startsWith("fec") ||
      normalized.startsWith("fed") ||
      normalized.startsWith("fee") ||
      normalized.startsWith("fef") ||
      normalized.startsWith("ff") ||
      normalized.startsWith("64:ff9b:") ||
      normalized.startsWith("100:") ||
      normalized.startsWith("2002:") ||
      (firstGroups[0] === "2001" && secondGroup <= 0x01ff) ||
      normalized.startsWith("2001:db8:");
  }
  return true;
}

export interface PublicHttpUrlResolution {
  url: URL;
  address: string;
  family: 4 | 6;
  addresses?: Array<{ address: string; family: 4 | 6 }>;
}

type AddressLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const lookupAllAddresses: AddressLookup = (hostname) =>
  dns.lookup(hostname, { all: true, verbatim: true });

export async function resolvePublicHttpUrl(
  input: string,
  lookup: AddressLookup = lookupAllAddresses
): Promise<PublicHttpUrlResolution> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("INVALID_URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("INVALID_PROTOCOL");
  if (url.username || url.password) throw new Error("CREDENTIAL_URL_NOT_ALLOWED");
  if (!url.hostname) throw new Error("INVALID_URL");

  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const literalFamily = net.isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await lookup(hostname);
  if (addresses.length === 0) throw new Error("HOST_NOT_RESOLVED");
  if (addresses.some(({ address }) => isPrivateIp(address))) throw new Error("PRIVATE_NETWORK_BLOCKED");
  const selectedAddress = addresses[0]!;
  const resolvedAddresses = addresses.map((candidate) => ({
    address: candidate.address,
    family: candidate.family as 4 | 6
  }));
  return {
    url,
    address: selectedAddress.address,
    family: selectedAddress.family as 4 | 6,
    addresses: resolvedAddresses
  };
}

export async function assertPublicHttpUrl(input: string): Promise<URL> {
  return (await resolvePublicHttpUrl(input)).url;
}
