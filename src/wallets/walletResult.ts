import { createKeyPairFromBytes } from "@solana/keys";
import { createSignerFromKeyPair, type KeyPairSigner } from "@solana/kit";
import { SMART_ACCOUNT_EIP_STANDARD } from "@toruslabs/ethereum-controllers";
import { getED25519Key } from "@web3auth/auth";
import {
  type AccountAbstractionMultiChainConfig,
  accountAbstractionProvider,
  CHAIN_NAMESPACES,
  CommonPrivateKeyProvider,
  type CustomChainConfig,
  type IProvider,
} from "@web3auth/no-modal";
import { createSmartAccountClient } from "permissionless";
import { createWalletClient, http } from "viem";

import type { EvmSigner, WalletResult } from "../types/interface";
import { createEvmSignerProvider, toViemChain } from "./evmSignerProvider";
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

async function createKeyProvider(options: BuildWalletOptions): Promise<IProvider> {
  const provider = new CommonPrivateKeyProvider({
    config: { keyExportEnabled: options.keyExportEnabled, chain: options.chain, chains: options.chains },
  });
  await provider.setupProvider(options.privateKey);
  return provider;
}

async function buildSolanaWallet(options: BuildWalletOptions): Promise<BuiltWallet> {
  const { privateKey, chain, chains } = options;
  const keyPair = await createKeyPairFromBytes(new Uint8Array(getED25519Key(privateKey).sk));
  const signer = await createSignerFromKeyPair(keyPair);
  const solanaWallet = await createNativeSolanaWallet({
    privateKey,
    solanaChainConfigs: chains.filter((item) => item.chainNamespace === CHAIN_NAMESPACES.SOLANA),
    getRpcUrl: () => chain.rpcTarget,
  });
  return { chainNamespace: CHAIN_NAMESPACES.SOLANA, provider: await createKeyProvider(options), signer, solanaWallet };
}

async function buildEvmWallet(options: BuildWalletOptions): Promise<BuiltWallet> {
  const { privateKey, chain, chains, keyExportEnabled, accountAbstractionConfig } = options;
  const evmChains = chains.filter((item) => item.chainNamespace === CHAIN_NAMESPACES.EIP155);
  const currentIsListed = evmChains.some((item) => item.chainId.toLowerCase() === chain.chainId.toLowerCase());
  const signerProvider = createEvmSignerProvider({
    privateKey,
    currentChain: chain,
    chains: currentIsListed ? evmChains : [chain, ...evmChains],
    keyExportEnabled,
  });

  // EIP-7702 uses the EOA with 5792/7702 RPC only; skip the ERC-4337 provider.
  const erc4337Config = accountAbstractionConfig?.smartAccountEipStandard === SMART_ACCOUNT_EIP_STANDARD.EIP_7702 ? null : accountAbstractionConfig;
  if (!erc4337Config) {
    const signer = createWalletClient({ account: signerProvider.signer, chain: toViemChain(chain), transport: http(chain.rpcTarget) });
    return { chainNamespace: CHAIN_NAMESPACES.EIP155, provider: signerProvider, signer };
  }

  const aaChains = erc4337Config.chains ?? [];
  const aaChainIds = new Set(aaChains.map((item) => item.chainId));
  const aaProvider = await accountAbstractionProvider({
    accountAbstractionConfig: erc4337Config,
    provider: signerProvider,
    chain,
    chains: chains.filter((item) => aaChainIds.has(item.chainId)),
  });
  const smartAccount = aaProvider.smartAccount;
  const bundlerConfig = aaChains.find((item) => item.chainId === chain.chainId)?.bundlerConfig;
  if (!smartAccount || !bundlerConfig) throw new Error(`Smart account is not available for chain ${chain.chainId}`);
  const { url, transport, ...bundlerOptions } = bundlerConfig;
  const signer = createSmartAccountClient({
    ...bundlerOptions,
    account: smartAccount,
    chain: toViemChain(chain),
    client: aaProvider.publicClient ?? undefined,
    paymaster: aaProvider.paymasterClient ?? undefined,
    bundlerTransport: transport ?? http(url),
  });
  return { chainNamespace: CHAIN_NAMESPACES.EIP155, provider: aaProvider, signer };
}

/** Builds the provider and signer for the current chain. It does not bind the SDK proxy. */
export async function buildWallet(options: BuildWalletOptions): Promise<BuiltWallet> {
  if (options.chain.chainNamespace === CHAIN_NAMESPACES.SOLANA) return buildSolanaWallet(options);
  if (options.chain.chainNamespace === CHAIN_NAMESPACES.EIP155) return buildEvmWallet(options);
  return {
    chainNamespace: options.chain.chainNamespace as Extract<WalletResult, { signer: null }>["chainNamespace"],
    provider: await createKeyProvider(options),
    signer: null,
  };
}
