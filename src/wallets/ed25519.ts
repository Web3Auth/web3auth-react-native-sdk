import { getED25519Key } from "@web3auth/auth";

const SEED_HEX_LENGTH = 64;
const SEED_AND_PUBLIC_KEY_HEX_LENGTH = 128;

/**
 * `getED25519Key` accepts a 32-byte seed only. A stored ed25519 key can be 64 bytes (seed followed by
 * public key, 128 hex characters), and leading zeros can be missing. Return the 32-byte seed.
 */
function toEd25519Seed(privateKey: string): string {
  const hex = privateKey.startsWith("0x") ? privateKey.slice(2) : privateKey;
  if (hex.length > SEED_HEX_LENGTH) return hex.padStart(SEED_AND_PUBLIC_KEY_HEX_LENGTH, "0").slice(0, SEED_HEX_LENGTH);
  return hex.padStart(SEED_HEX_LENGTH, "0");
}

export function getSolanaKeyBytes(privateKey: string) {
  return getED25519Key(toEd25519Seed(privateKey));
}
