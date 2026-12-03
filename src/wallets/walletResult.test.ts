import { SMART_ACCOUNT_EIP_STANDARD } from "@toruslabs/ethereum-controllers";
import { CHAIN_NAMESPACES, type CustomChainConfig } from "@web3auth/no-modal";
import { recoverMessageAddress, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const accountAbstractionProviderMock = vi.hoisted(() => vi.fn<(params: unknown) => Promise<unknown>>());

vi.mock("@web3auth/no-modal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@web3auth/no-modal")>()),
  accountAbstractionProvider: accountAbstractionProviderMock,
}));

import { buildWallet } from "./walletResult";

const PRIVATE_KEY = "1111111111111111111111111111111111111111111111111111111111111111";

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

const aaConfig = {
  smartAccountType: "safe" as const,
  chains: [{ chainId: "0x1", bundlerConfig: { url: "https://bundler.example" } }],
};

describe("buildWallet", () => {
  afterEach(() => {
    accountAbstractionProviderMock.mockReset();
  });

  it("returns a viem WalletClient on the current EVM chain", async () => {
    const account = privateKeyToAccount(`0x${PRIVATE_KEY}`);
    const built = await buildWallet({ privateKey: PRIVATE_KEY, chain: mainnet, chains: [mainnet] });

    expect(built.chainNamespace).toBe(CHAIN_NAMESPACES.EIP155);
    if (built.chainNamespace !== CHAIN_NAMESPACES.EIP155) return;
    const signer = built.signer as WalletClient;
    expect(signer.account?.address).toBe(account.address);
    expect(signer.chain?.id).toBe(1);
    await expect(built.provider.request({ method: "eth_accounts", params: [] })).resolves.toEqual([account.address]);

    const signature = await signer.signMessage({ account: signer.account!, message: "hello" });
    await expect(recoverMessageAddress({ message: "hello", signature })).resolves.toBe(account.address);
    expect(accountAbstractionProviderMock).not.toHaveBeenCalled();
  });

  it("skips the ERC-4337 provider for EIP-7702", async () => {
    const built = await buildWallet({
      privateKey: PRIVATE_KEY,
      chain: mainnet,
      chains: [mainnet],
      accountAbstractionConfig: { ...aaConfig, smartAccountEipStandard: SMART_ACCOUNT_EIP_STANDARD.EIP_7702 },
    });

    expect(accountAbstractionProviderMock).not.toHaveBeenCalled();
    expect((built.signer as WalletClient).account?.address).toBe(privateKeyToAccount(`0x${PRIVATE_KEY}`).address);
  });

  it("returns a smart account client when ERC-4337 account abstraction is on", async () => {
    const smartAccount = { address: "0x2222222222222222222222222222222222222222", type: "smart" };
    const aaProvider = { smartAccount, publicClient: null, paymasterClient: null };
    accountAbstractionProviderMock.mockResolvedValue(aaProvider);

    const built = await buildWallet({ privateKey: PRIVATE_KEY, chain: mainnet, chains: [mainnet, solanaDevnet], accountAbstractionConfig: aaConfig });

    expect(accountAbstractionProviderMock).toHaveBeenCalledWith(expect.objectContaining({ chain: mainnet, chains: [mainnet] }));
    expect(built.provider).toBe(aaProvider);
    const signer = built.signer as unknown as { account: unknown; sendUserOperation: unknown; sendTransaction: unknown; transport: { url?: string } };
    expect(signer.account).toBe(smartAccount);
    expect(typeof signer.sendUserOperation).toBe("function");
    expect(typeof signer.sendTransaction).toBe("function");
    expect(signer.transport.url).toBe("https://bundler.example");
  });

  it("throws when the current chain has no bundler config", async () => {
    accountAbstractionProviderMock.mockResolvedValue({ smartAccount: {}, publicClient: null, paymasterClient: null });
    const sepolia = { ...mainnet, chainId: "0xaa36a7" };

    await expect(buildWallet({ privateKey: PRIVATE_KEY, chain: sepolia, chains: [sepolia], accountAbstractionConfig: aaConfig })).rejects.toThrow(
      "Smart account is not available for chain 0xaa36a7"
    );
  });

  it("returns a KeyPairSigner and an internal Wallet Standard wallet on Solana", async () => {
    const built = await buildWallet({ privateKey: PRIVATE_KEY, chain: solanaDevnet, chains: [mainnet, solanaDevnet], keyExportEnabled: true });

    expect(built.chainNamespace).toBe(CHAIN_NAMESPACES.SOLANA);
    if (built.chainNamespace !== CHAIN_NAMESPACES.SOLANA) return;
    expect(built.solanaWallet.accounts[0]?.address).toBe(built.signer.address);
    await expect(built.provider.request({ method: "private_key" })).resolves.toBe(PRIVATE_KEY);
  });

  it("blocks key export on the key provider when it is disabled", async () => {
    const built = await buildWallet({ privateKey: PRIVATE_KEY, chain: solanaDevnet, chains: [solanaDevnet], keyExportEnabled: false });

    await expect(built.provider.request({ method: "private_key" })).rejects.toThrow("Exporting private key is disabled");
  });

  it("returns a null signer on other namespaces", async () => {
    const built = await buildWallet({ privateKey: PRIVATE_KEY, chain: otherChain, chains: [otherChain], keyExportEnabled: true });

    expect(built.chainNamespace).toBe(CHAIN_NAMESPACES.OTHER);
    expect(built.signer).toBeNull();
    await expect(built.provider.request({ method: "private_key" })).resolves.toBe(PRIVATE_KEY);
  });
});
