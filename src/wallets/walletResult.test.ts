import { SMART_ACCOUNT_EIP_STANDARD, type SmartAccountConfig } from "@toruslabs/ethereum-controllers";
import { CHAIN_NAMESPACES, type CustomChainConfig } from "@web3auth/no-modal";
import { recoverMessageAddress, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const getSmartAccountMock = vi.hoisted(() => vi.fn<(params: { walletClient: WalletClient; client: unknown }) => Promise<unknown>>());
const safeConfigs = vi.hoisted(() => [] as unknown[]);

vi.mock("@toruslabs/ethereum-controllers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@toruslabs/ethereum-controllers")>()),
  SafeSmartAccount: class {
    constructor(config?: unknown) {
      safeConfigs.push(config);
    }

    getSmartAccount(params: { walletClient: WalletClient; client: unknown }) {
      return getSmartAccountMock(params);
    }
  },
}));

import { buildWallet } from "./walletResult";

const PRIVATE_KEY = "1111111111111111111111111111111111111111111111111111111111111111";
const EOA = privateKeyToAccount(`0x${PRIVATE_KEY}`).address;

const mainnet: CustomChainConfig = {
  chainNamespace: CHAIN_NAMESPACES.EIP155,
  chainId: "0x1",
  rpcTarget: "https://rpc.example",
  displayName: "Ethereum",
  ticker: "ETH",
  tickerName: "Ether",
  decimals: 18,
  blockExplorerUrl: "",
  logo: "",
};

const solanaDevnet: CustomChainConfig = {
  chainNamespace: CHAIN_NAMESPACES.SOLANA,
  chainId: "0x67",
  rpcTarget: "https://api.devnet.solana.com",
  displayName: "Solana Devnet",
  ticker: "SOL",
  tickerName: "Solana",
  decimals: 9,
  blockExplorerUrl: "",
  logo: "",
};

const otherChain: CustomChainConfig = { ...mainnet, chainNamespace: CHAIN_NAMESPACES.OTHER, chainId: "0x99", displayName: "Other" };

const smartAccountConfig = { saltNonce: 7n } as SmartAccountConfig;
const aaConfig = {
  smartAccountType: "safe" as const,
  chains: [{ chainId: "0x1", bundlerConfig: { url: "https://bundler.example" }, smartAccountConfig }],
};

describe("buildWallet", () => {
  afterEach(() => {
    getSmartAccountMock.mockReset();
    safeConfigs.length = 0;
  });

  it("returns a viem WalletClient and a key-only provider on EVM", async () => {
    const built = await buildWallet({ privateKey: PRIVATE_KEY, chain: mainnet, chains: [mainnet], keyExportEnabled: true });

    expect(built.chainNamespace).toBe(CHAIN_NAMESPACES.EIP155);
    if (built.chainNamespace !== CHAIN_NAMESPACES.EIP155) return;
    const signer = built.signer as WalletClient;
    expect(signer.account?.address).toBe(EOA);
    expect(signer.chain?.id).toBe(1);
    await expect(built.provider.request({ method: "private_key" })).resolves.toBe(PRIVATE_KEY);
    await expect(built.provider.request({ method: "eth_accounts" })).rejects.toThrow("Nothing ended request");

    const signature = await signer.signMessage({ account: signer.account!, message: "hello" });
    await expect(recoverMessageAddress({ message: "hello", signature })).resolves.toBe(EOA);
    expect(getSmartAccountMock).not.toHaveBeenCalled();
  });

  it("uses the EOA signer for EIP-7702", async () => {
    const built = await buildWallet({
      privateKey: PRIVATE_KEY,
      chain: mainnet,
      chains: [mainnet],
      accountAbstractionConfig: { ...aaConfig, smartAccountEipStandard: SMART_ACCOUNT_EIP_STANDARD.EIP_7702 },
    });

    expect(getSmartAccountMock).not.toHaveBeenCalled();
    expect((built.signer as WalletClient).account?.address).toBe(EOA);
  });

  it("returns a smart account client owned by the local signer when ERC-4337 account abstraction is on", async () => {
    const smartAccount = { address: "0x2222222222222222222222222222222222222222", type: "smart" };
    getSmartAccountMock.mockResolvedValue(smartAccount);

    const built = await buildWallet({ privateKey: PRIVATE_KEY, chain: mainnet, chains: [mainnet, solanaDevnet], accountAbstractionConfig: aaConfig });

    expect(safeConfigs).toEqual([smartAccountConfig]);
    const [{ walletClient: owner, client }] = getSmartAccountMock.mock.calls[0]!;
    expect(owner).toMatchObject({ address: EOA, type: "local" });
    expect((client as { chain?: { id: number } }).chain?.id).toBe(1);

    const signer = built.signer as unknown as { account: unknown; sendUserOperation: unknown; sendTransaction: unknown; transport: { url?: string } };
    expect(signer.account).toBe(smartAccount);
    expect(typeof signer.sendUserOperation).toBe("function");
    expect(typeof signer.sendTransaction).toBe("function");
    expect(signer.transport.url).toBe("https://bundler.example");
  });

  it.each(["biconomy", "kernel", "nexus", "trust"] as const)(
    "does not ask the RPC for accounts to resolve the %s owner",
    async (smartAccountType) => {
      const methods: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>((_url, init) => {
          methods.push(...[JSON.parse(String(init?.body))].flat().map((body: { method: string }) => body.method));
          return Promise.reject(new Error("network disabled"));
        })
      );
      try {
        await buildWallet({
          privateKey: PRIVATE_KEY,
          chain: mainnet,
          chains: [mainnet],
          accountAbstractionConfig: { smartAccountType, chains: [{ chainId: "0x1", bundlerConfig: { url: "https://bundler.example" } }] },
        }).catch(() => undefined);

        expect(methods).not.toContain("eth_requestAccounts");
        expect(methods).not.toContain("eth_accounts");
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it("throws when the current chain has no bundler config", async () => {
    const sepolia = { ...mainnet, chainId: "0xaa36a7" };

    await expect(buildWallet({ privateKey: PRIVATE_KEY, chain: sepolia, chains: [sepolia], accountAbstractionConfig: aaConfig })).rejects.toThrow(
      "Smart account is not available for chain 0xaa36a7"
    );
    expect(getSmartAccountMock).not.toHaveBeenCalled();
  });

  it("returns a KeyPairSigner and an internal Wallet Standard wallet on Solana", async () => {
    const built = await buildWallet({ privateKey: PRIVATE_KEY, chain: solanaDevnet, chains: [mainnet, solanaDevnet], keyExportEnabled: true });

    expect(built.chainNamespace).toBe(CHAIN_NAMESPACES.SOLANA);
    if (built.chainNamespace !== CHAIN_NAMESPACES.SOLANA) return;
    expect(built.solanaWallet.accounts[0]?.address).toBe(built.signer.address);
    await expect(built.provider.request({ method: "private_key" })).resolves.toBe(PRIVATE_KEY);
  });

  it("blocks key export on the key provider when it is disabled", async () => {
    const built = await buildWallet({ privateKey: PRIVATE_KEY, chain: mainnet, chains: [mainnet], keyExportEnabled: false });

    await expect(built.provider.request({ method: "private_key" })).rejects.toThrow("Exporting private key is disabled");
  });

  it("returns a null signer on other namespaces", async () => {
    const built = await buildWallet({ privateKey: PRIVATE_KEY, chain: otherChain, chains: [otherChain], keyExportEnabled: true });

    expect(built.chainNamespace).toBe(CHAIN_NAMESPACES.OTHER);
    expect(built.signer).toBeNull();
    await expect(built.provider.request({ method: "private_key" })).resolves.toBe(PRIVATE_KEY);
  });
});
