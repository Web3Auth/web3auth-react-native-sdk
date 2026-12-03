import { CHAIN_NAMESPACES } from "@web3auth/no-modal";
import { createContext, createElement, Fragment, type PropsWithChildren, useContext, useEffect, useMemo, useRef } from "react";
import { useConfig as useWagmiConfig, WagmiProvider as WagmiProviderBase } from "wagmi";

import { log } from "../../base/loglevel";
import type { EvmSigner, WalletResult } from "../../types/interface";
import { useWeb3Auth } from "../hooks/useWeb3Auth";
import { createWeb3AuthWagmiConfig } from "./config";
import { defaultWagmiConfig, type DisconnectOrigin } from "./constants";
import type { WagmiProviderProps } from "./interface";
import { createWagmiBridgeController, type DisconnectOriginRef } from "./sync";

function evmSignerOf(connection: WalletResult | null): EvmSigner | null {
  return connection?.chainNamespace === CHAIN_NAMESPACES.EIP155 ? connection.signer : null;
}

type WagmiBridgeContextValue = {
  originRef: DisconnectOriginRef;
  signerRef: { current: EvmSigner | null };
};

const WagmiBridgeContext = createContext<WagmiBridgeContextValue | null>(null);

function Web3AuthWagmiProvider({ children }: PropsWithChildren) {
  const { isConnected, connection, web3Auth } = useWeb3Auth();
  const wagmiConfig = useWagmiConfig();
  const bridgeContext = useContext(WagmiBridgeContext);
  const bridgeRef = useRef<ReturnType<typeof createWagmiBridgeController> | null>(null);
  const bridgeConfigRef = useRef(wagmiConfig);

  if (bridgeConfigRef.current !== wagmiConfig) {
    bridgeRef.current?.dispose();
    bridgeRef.current = null;
    bridgeConfigRef.current = wagmiConfig;
  }
  if (!bridgeRef.current && bridgeContext) {
    bridgeRef.current = createWagmiBridgeController(wagmiConfig, bridgeContext.originRef);
  }

  useEffect(() => {
    const bridge = bridgeRef.current;
    if (!bridge) return undefined;

    const unsubscribe = bridge.watchSpontaneousDisconnect(async () => {
      if (!web3Auth?.connected) return;
      await web3Auth.logout();
    });

    return () => {
      unsubscribe();
    };
  }, [web3Auth, wagmiConfig]);

  useEffect(() => {
    const bridge = bridgeRef.current;
    const bridgeContextValue = bridgeContext;
    if (!bridge || !bridgeContextValue) return undefined;

    const signer = evmSignerOf(connection);
    bridgeContextValue.signerRef.current = signer;

    bridge.sync({ shouldBind: Boolean(isConnected && signer), signer }).catch((error) => {
      log.error("Failed to synchronize Web3Auth session with wagmi", error);
    });

    return undefined;
  }, [bridgeContext, connection, isConnected, wagmiConfig]);

  useEffect(() => {
    return () => {
      bridgeRef.current?.dispose();
      bridgeRef.current = null;
    };
  }, [wagmiConfig]);

  return createElement(Fragment, null, children);
}

export function WagmiProvider({ children, config, ...props }: PropsWithChildren<WagmiProviderProps>) {
  const { web3Auth, isInitialized, connection } = useWeb3Auth();
  const signerRef = useRef<EvmSigner | null>(null);
  const originRef = useRef<DisconnectOriginRef>({ current: null }).current;
  const logoutRef = useRef<() => Promise<void>>(async () => undefined);
  const configOverridesRef = useRef(config);
  configOverridesRef.current = config;

  logoutRef.current = async () => {
    if (!web3Auth) return;
    await web3Auth.logout();
  };

  signerRef.current = evmSignerOf(connection);

  const finalConfig = useMemo(() => {
    web3Auth?.setAnalyticsProperties({ wagmi_enabled: true });
    if (!isInitialized || !web3Auth) return defaultWagmiConfig;

    return createWeb3AuthWagmiConfig({
      chains: web3Auth.configuredChains,
      preferredChainId: web3Auth.currentChainId,
      // Captured at initialization; remount WagmiProvider to apply new overrides.
      configOverrides: configOverridesRef.current,
      getSigner: () => signerRef.current,
      switchChain: async (chainId: number) => {
        const chain = web3Auth.configuredChains.find(
          (item) => item.chainNamespace === CHAIN_NAMESPACES.EIP155 && Number.parseInt(item.chainId, 16) === chainId
        );
        if (!chain) throw new Error(`Chain ${chainId} is not configured`);
        await web3Auth.switchChain({ chainId: chain.chainId });
        // The connectionUpdated render runs after this resolves; the connector reads the new signer now.
        signerRef.current = evmSignerOf(web3Auth.connection);
      },
      getDisconnectOrigin: () => originRef.current,
      setDisconnectOrigin: (origin: DisconnectOrigin) => {
        originRef.current = origin;
      },
      onWagmiDisconnect: () => logoutRef.current(),
    });
  }, [originRef, web3Auth, isInitialized]);

  const bridgeContext = useMemo<WagmiBridgeContextValue>(
    () => ({
      originRef,
      signerRef,
    }),
    [originRef]
  );

  return createElement(
    WagmiBridgeContext.Provider,
    { value: bridgeContext },
    createElement(WagmiProviderBase, { ...props, config: finalConfig, reconnectOnMount: false }, createElement(Web3AuthWagmiProvider, null, children))
  );
}
