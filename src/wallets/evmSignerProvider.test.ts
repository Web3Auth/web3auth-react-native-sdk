import { CHAIN_NAMESPACES, type CustomChainConfig } from "@web3auth/no-modal";
import { recoverMessageAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vite-plus/test";

import { createEvmSignerProvider } from "./evmSignerProvider";

const PRIVATE_KEY = "0x1111111111111111111111111111111111111111111111111111111111111111";

const mainnet: CustomChainConfig = {
  chainNamespace: CHAIN_NAMESPACES.EIP155,
  chainId: "0x1",
  rpcTarget: "https://rpc.example",
  displayName: "Ethereum",
  ticker: "ETH",
  tickerName: "Ether",
  decimals: 18,
  blockExplorerUrl: "https://etherscan.io",
  logo: "",
};

const sepolia: CustomChainConfig = {
  ...mainnet,
  chainId: "0xaa36a7",
  displayName: "Sepolia",
  blockExplorerUrl: "https://sepolia.etherscan.io",
};

describe("EvmSignerProvider", () => {
  it("returns the signer address for eth_accounts", async () => {
    const account = privateKeyToAccount(PRIVATE_KEY);
    const provider = createEvmSignerProvider({
      privateKey: PRIVATE_KEY.slice(2),
      currentChain: mainnet,
      chains: [mainnet, sepolia],
    });

    await expect(provider.request({ method: "eth_accounts", params: [] })).resolves.toEqual([account.address]);
    await expect(provider.request({ method: "eth_chainId", params: [] })).resolves.toBe("0x1");
  });

  it("signs personal_sign with the local signer", async () => {
    const account = privateKeyToAccount(PRIVATE_KEY);
    const provider = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet],
    });
    const message = { raw: "0x6869" } as const;

    const signature = (await provider.request({
      method: "personal_sign",
      params: ["0x6869", account.address],
    })) as `0x${string}`;

    await expect(recoverMessageAddress({ message, signature })).resolves.toBe(account.address);
  });

  it("switches the configured chain and emits chainChanged", async () => {
    const provider = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet, sepolia],
    });
    const seen: string[] = [];
    provider.on("chainChanged", (chainId) => seen.push(chainId));

    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });

    expect(provider.chainId).toBe("0xaa36a7");
    expect(seen).toEqual(["0xaa36a7"]);
    await expect(provider.request({ method: "eth_chainId", params: [] })).resolves.toBe("0xaa36a7");
  });

  it("refuses private key export unless it is enabled", async () => {
    const hidden = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet],
    });
    const exported = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet],
      keyExportEnabled: true,
    });

    await expect(hidden.request({ method: "eth_private_key", params: [] })).rejects.toThrow("private key export is disabled");
    await expect(exported.request({ method: "eth_private_key", params: [] })).resolves.toBe(PRIVATE_KEY);
  });
});
