import { type Config, createConfig, type CreateConfigParameters } from "@wagmi/core";
import type { CustomChainConfig } from "@web3auth/no-modal";

import { buildEvmWagmiChains } from "./chains";
import { createWeb3AuthConnector, type Web3AuthConnectorParams } from "./connector";
import type { WagmiProviderProps } from "./interface";
import { createBridgeSafeStorage } from "./storage";

export type CreateWeb3AuthWagmiConfigParams = Required<Web3AuthConnectorParams> & {
  chains: CustomChainConfig[];
  preferredChainId?: string | null;
  configOverrides?: WagmiProviderProps["config"];
};

export function createWeb3AuthWagmiConfig(params: CreateWeb3AuthWagmiConfigParams): Config {
  const {
    chains: sourceChains,
    preferredChainId,
    configOverrides,
    getSigner,
    switchChain,
    getDisconnectOrigin,
    setDisconnectOrigin,
    onWagmiDisconnect,
  } = params;
  const { chains, transports } = buildEvmWagmiChains(sourceChains, preferredChainId);
  const { storage: storageOverride, ...restOverrides } = configOverrides ?? {};

  const finalConfig: CreateConfigParameters = {
    ...restOverrides,
    ...(storageOverride !== undefined ? { storage: storageOverride === null ? null : createBridgeSafeStorage(storageOverride) } : {}),
    chains,
    transports,
    connectors: [
      createWeb3AuthConnector({
        getSigner,
        switchChain,
        getDisconnectOrigin,
        setDisconnectOrigin,
        onWagmiDisconnect,
      }),
    ],
    multiInjectedProviderDiscovery: false,
  };

  return createConfig(finalConfig);
}
