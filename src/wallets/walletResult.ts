import { createKeyPairFromBytes } from "@solana/keys";
import { createSignerFromKeyPair, type KeyPairSigner } from "@solana/kit";
import {
  BiconomySmartAccount,
  type ISmartAccount,
  KernelSmartAccount,
  MetamaskSmartAccount,
  NexusSmartAccount,
  type PaymasterConfig,
  SafeSmartAccount,
  SMART_ACCOUNT,
  SMART_ACCOUNT_EIP_STANDARD,
  type SmartAccountType,
  TrustSmartAccount,
} from "@toruslabs/ethereum-controllers";
import { add0x } from "@toruslabs/metadata-helpers";
import {
  type AccountAbstractionMultiChainConfig,
  CHAIN_NAMESPACES,
  CommonPrivateKeyProvider,
  type CustomChainConfig,
  type IProvider,
} from "@web3auth/no-modal";
import { createSmartAccountClient } from "permissionless";
import { type Chain, createPublicClient, createWalletClient, defineChain, http } from "viem";
import { createPaymasterClient } from "viem/account-abstraction";
import { privateKeyToAccount } from "viem/accounts";

import type { EvmSigner, WalletResult } from "../types/interface";
import { getSolanaKeyBytes } from "./ed25519";
import { createNativeSolanaWallet, type NativeSolanaWallet } from "./nativeSolanaWallet";

export type BuildWalletOptions = {
  privateKey: string;
  chain: CustomChainConfig;
  chains: CustomChainConfig[];
  keyExportEnabled?: boolean;
  accountAbstractionConfig?: AccountAbstractionMultiChainConfig | null;
};

/** {@link WalletResult} plus the parts that `Web3Auth` keeps internal. */
export type BuiltWallet =
  | { chainNamespace: "eip155"; provider: IProvider; signer: EvmSigner }
  | { chainNamespace: "solana"; provider: IProvider; signer: KeyPairSigner; solanaWallet: NativeSolanaWallet }
  | Extract<WalletResult, { signer: null }>;

const SMART_ACCOUNTS: Partial<Record<SmartAccountType, new (config?: never) => ISmartAccount>> = {
  [SMART_ACCOUNT.BICONOMY]: BiconomySmartAccount,
  [SMART_ACCOUNT.KERNEL]: KernelSmartAccount,
  [SMART_ACCOUNT.METAMASK]: MetamaskSmartAccount,
  [SMART_ACCOUNT.NEXUS]: NexusSmartAccount,
  [SMART_ACCOUNT.SAFE]: SafeSmartAccount,
  [SMART_ACCOUNT.TRUST]: TrustSmartAccount,
};

function toViemChain(chain: CustomChainConfig): Chain {
  return defineChain({
    id: Number.parseInt(chain.chainId, 16),
    name: chain.displayName,
    nativeCurrency: {
      name: chain.tickerName,
      symbol: chain.ticker,
      decimals: chain.decimals ?? 18,
    },
    rpcUrls: {
      default: { http: [chain.rpcTarget] },
    },
    blockExplorers: chain.blockExplorerUrl
      ? {
          default: {
            name: "explorer",
            url: chain.blockExplorerUrl,
          },
        }
      : undefined,
  });
}

function createPaymaster({ url, transport, ...options }: PaymasterConfig) {
  return createPaymasterClient({ ...options, transport: transport ?? http(url) });
}

async function createKeyProvider(options: BuildWalletOptions): Promise<IProvider> {
  const provider = new CommonPrivateKeyProvider({
    config: { keyExportEnabled: options.keyExportEnabled, chain: options.chain, chains: options.chains },
  });
  await provider.setupProvider(options.privateKey);
  return provider;
}

async function buildSolanaWallet(options: BuildWalletOptions): Promise<BuiltWallet> {
  const { privateKey, chain, chains } = options;
  const keyPair = await createKeyPairFromBytes(new Uint8Array(getSolanaKeyBytes(privateKey).sk));
  const signer = await createSignerFromKeyPair(keyPair);
  const solanaWallet = await createNativeSolanaWallet({
    privateKey,
    solanaChainConfigs: chains.filter((item) => item.chainNamespace === CHAIN_NAMESPACES.SOLANA),
    getRpcUrl: () => chain.rpcTarget,
  });
  return { chainNamespace: CHAIN_NAMESPACES.SOLANA, provider: await createKeyProvider(options), signer, solanaWallet };
}

async function buildEvmWallet(options: BuildWalletOptions): Promise<BuiltWallet> {
  const { privateKey, chain, accountAbstractionConfig } = options;
  const provider = await createKeyProvider(options);
  const viemChain = toViemChain(chain);
  const walletClient = createWalletClient({ account: privateKeyToAccount(add0x(privateKey)), chain: viemChain, transport: http(chain.rpcTarget) });

  // EIP-7702 uses the EOA with 5792/7702 RPC only; skip ERC-4337.
  const erc4337Config = accountAbstractionConfig?.smartAccountEipStandard === SMART_ACCOUNT_EIP_STANDARD.EIP_7702 ? null : accountAbstractionConfig;
  if (!erc4337Config) return { chainNamespace: CHAIN_NAMESPACES.EIP155, provider, signer: walletClient };

  const aaChain = erc4337Config.chains?.find((item) => item.chainId === chain.chainId);
  const SmartAccount = erc4337Config.smartAccountType ? SMART_ACCOUNTS[erc4337Config.smartAccountType] : undefined;
  if (!aaChain?.bundlerConfig || !SmartAccount) throw new Error(`Smart account is not available for chain ${chain.chainId}`);

  const publicClient = createPublicClient({ chain: viemChain, transport: http(chain.rpcTarget) });
  // permissionless treats an owner with `request` as a remote wallet and asks the RPC for accounts; pass the local account instead.
  // The MetaMask account reads addresses and signs through a WalletClient, which works with a local account.
  const owner = erc4337Config.smartAccountType === SMART_ACCOUNT.METAMASK ? walletClient : walletClient.account;
  const smartAccount = await new SmartAccount(aaChain.smartAccountConfig as never).getSmartAccount({
    walletClient: owner as typeof walletClient,
    client: publicClient,
  });
  const { url: bundlerUrl, transport: bundlerTransport, ...bundlerOptions } = aaChain.bundlerConfig;
  const signer = createSmartAccountClient({
    ...bundlerOptions,
    account: smartAccount,
    chain: viemChain,
    client: publicClient,
    paymaster: aaChain.paymasterConfig ? createPaymaster(aaChain.paymasterConfig) : undefined,
    bundlerTransport: bundlerTransport ?? http(bundlerUrl),
  });
  return { chainNamespace: CHAIN_NAMESPACES.EIP155, provider, signer };
}

/** Builds the provider and signer for the current chain. It has no side effects. */
export async function buildWallet(options: BuildWalletOptions): Promise<BuiltWallet> {
  if (options.chain.chainNamespace === CHAIN_NAMESPACES.SOLANA) return buildSolanaWallet(options);
  if (options.chain.chainNamespace === CHAIN_NAMESPACES.EIP155) return buildEvmWallet(options);
  return {
    chainNamespace: options.chain.chainNamespace as Extract<WalletResult, { signer: null }>["chainNamespace"],
    provider: await createKeyProvider(options),
    signer: null,
  };
}
