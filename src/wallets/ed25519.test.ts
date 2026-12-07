import { getED25519Key } from "@web3auth/auth";
import { describe, expect, it } from "vite-plus/test";

import { getSolanaKeyBytes } from "./ed25519";

const SEED = "11".repeat(32);

describe("getSolanaKeyBytes", () => {
  const expected = getED25519Key(SEED);

  it("accepts a 32-byte seed, with or without 0x", () => {
    expect(getSolanaKeyBytes(SEED).sk).toEqual(expected.sk);
    expect(getSolanaKeyBytes(`0x${SEED}`).sk).toEqual(expected.sk);
  });

  it("accepts a 64-byte key (seed followed by public key)", () => {
    const sixtyFourBytes = `${SEED}${Buffer.from(expected.pk).toString("hex")}`;
    expect(sixtyFourBytes).toHaveLength(128);
    expect(getSolanaKeyBytes(sixtyFourBytes).sk).toEqual(expected.sk);
    expect(getSolanaKeyBytes(`0x${sixtyFourBytes}`).sk).toEqual(expected.sk);
  });

  it("restores leading zeros that were removed", () => {
    const seed = `00${"22".repeat(31)}`;
    const stripped = seed.slice(2);
    expect(getSolanaKeyBytes(stripped).sk).toEqual(getED25519Key(seed).sk);

    const withPublicKey = `${seed}${Buffer.from(getED25519Key(seed).pk).toString("hex")}`;
    expect(getSolanaKeyBytes(withPublicKey.slice(2)).sk).toEqual(getED25519Key(seed).sk);
  });
});
