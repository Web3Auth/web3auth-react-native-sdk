import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type Config, disconnect, getConnections, switchChain } from "@wagmi/core";
import { CHAIN_NAMESPACES, type CustomChainConfig } from "@web3auth/no-modal";
import { createElement, useEffect, useState } from "react";
import TestRenderer, { act } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { useAccount, useConfig } from "wagmi";

import type { IUseWeb3Auth } from "../hooks/useWeb3Auth";

const ethereum: CustomChainConfig = {
  chainNamespace: CHAIN_NAMESPACES.EIP155,
  chainId: "0x1",
  rpcTarget: "https://rpc.ankr.com/eth",
  displayName: "Ethereum Mainnet",
  ticker: "ETH",
  tickerName: "Ethereum",
  decimals: 18,
  blockExplorerUrl: "https://etherscan.io",
  logo: "https://images.web3auth.io/eth.svg",
};

const sepolia: CustomChainConfig = { ...ethereum, chainId: "0xaa36a7", rpcTarget: "https://rpc.sepolia.org", displayName: "Sepolia" };

const signer = { account: { address: "0x1111111111111111111111111111111111111111" }, chain: { id: 1 } };

const useWeb3AuthMock = vi.hoisted(() => vi.fn());

vi.mock("../hooks/useWeb3Auth", () => ({
  useWeb3Auth: () => useWeb3AuthMock(),
}));

import { WagmiProvider } from "./provider";

function createFakeWeb3Auth(withEvmConnection: boolean, connected: boolean) {
  return {
    configuredChains: [ethereum, sepolia],
    currentChainId: "0x1",
    connected,
    setAnalyticsProperties: vi.fn(),
    logout: vi.fn(async () => undefined),
    switchChain: vi.fn(async () => undefined),
    connection: withEvmConnection ? { chainNamespace: CHAIN_NAMESPACES.EIP155, provider: {}, signer } : null,
  };
}

type ProbeState = { address: string | undefined; status: string; connectorCount: number };

function AccountProbe({ onState }: { onState: (state: ProbeState) => void }): null {
  const account = useAccount();
  const config = useConfig();
  useEffect(() => {
    onState({
      address: account.address,
      status: account.status,
      connectorCount: config.connectors.length,
    });
  }, [account.address, account.status, config.connectors.length, onState]);
  return null;
}

describe("WagmiProvider", () => {
  afterEach(() => {
    vi.clearAllMocks();
    useWeb3AuthMock.mockReset();
  });

  it("binds a connected EVM Web3Auth session into wagmi", async () => {
    const web3Auth = createFakeWeb3Auth(true, true);
    useWeb3AuthMock.mockImplementation((): Partial<IUseWeb3Auth> => ({
      web3Auth: web3Auth as never,
      isInitialized: true,
      isConnected: true,
      connection: web3Auth.connection as never,
      isInitializing: false,
      initError: null,
      isAuthorized: true,
      accessToken: null,
    }));

    const queryClient = new QueryClient();
    let latest = { address: undefined as string | undefined, status: "", connectorCount: 0 };

    await act(async () => {
      TestRenderer.create(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            WagmiProvider,
            null,
            createElement(AccountProbe, {
              onState: (state) => {
                latest = state;
              },
            })
          )
        )
      );
    });

    await vi.waitFor(() => {
      expect(latest.status).toBe("connected");
      expect(latest.address).toBe("0x1111111111111111111111111111111111111111");
      expect(latest.connectorCount).toBe(1);
    });
    expect(web3Auth.setAnalyticsProperties).toHaveBeenCalledWith({ wagmi_enabled: true });
  });

  it.each(["explicit", "spontaneous"])("uses the SDK state after %s logout rejects before React observes the disconnect", async (mode) => {
    const web3Auth = createFakeWeb3Auth(true, true);
    const renderedConnection = web3Auth.connection;
    const cleanupError = new Error("local cleanup failed");
    web3Auth.logout.mockImplementation(async () => {
      web3Auth.connected = false;
      web3Auth.connection = null;
      throw cleanupError;
    });
    useWeb3AuthMock.mockReturnValue({ web3Auth, isInitialized: true, isConnected: true, connection: renderedConnection });

    let config!: Config;
    function Probe(): null {
      config = useConfig();
      return null;
    }

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        createElement(QueryClientProvider, { client: new QueryClient() }, createElement(WagmiProvider, null, createElement(Probe)))
      );
    });
    try {
      const connector = getConnections(config)[0]!.connector;
      const reconnect = vi.spyOn(connector, "connect");
      await act(async () => {
        if (mode === "explicit") {
          await expect(disconnect(config, { connector })).rejects.toBe(cleanupError);
        } else {
          connector.onAccountsChanged([]);
        }
      });
      expect(reconnect).not.toHaveBeenCalled();
      expect(config.state.status).toBe("disconnected");
      expect(getConnections(config)).toHaveLength(0);
      expect(web3Auth.logout).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  it("switches chain through Web3Auth with the configured hex chain id", async () => {
    const web3Auth = createFakeWeb3Auth(true, true);
    web3Auth.switchChain.mockImplementation(async () => {
      web3Auth.connection = { chainNamespace: CHAIN_NAMESPACES.EIP155, provider: {}, signer: { ...signer, chain: { id: 11_155_111 } } };
    });
    useWeb3AuthMock.mockImplementation((): Partial<IUseWeb3Auth> => ({
      web3Auth: web3Auth as never,
      isInitialized: true,
      isConnected: true,
      connection: web3Auth.connection as never,
      isInitializing: false,
      initError: null,
      isAuthorized: true,
      accessToken: null,
    }));

    const probe: { config?: Config } = {};
    function ConfigProbe(): null {
      const config = useConfig();
      useEffect(() => {
        probe.config = config;
      }, [config]);
      return null;
    }

    await act(async () => {
      TestRenderer.create(
        createElement(QueryClientProvider, { client: new QueryClient() }, createElement(WagmiProvider, null, createElement(ConfigProbe)))
      );
    });
    await vi.waitFor(() => expect(probe.config?.state.status).toBe("connected"));

    await act(async () => {
      await switchChain(probe.config!, { chainId: 11_155_111 });
    });

    expect(web3Auth.switchChain).toHaveBeenCalledWith({ chainId: "0xaa36a7" });
    expect(getConnections(probe.config!)[0]?.chainId).toBe(11_155_111);
  });

  it("does not bind a Solana session", async () => {
    const web3Auth = createFakeWeb3Auth(false, true);
    useWeb3AuthMock.mockImplementation((): Partial<IUseWeb3Auth> => ({
      web3Auth: web3Auth as never,
      isInitialized: true,
      isConnected: true,
      connection: {
        chainNamespace: CHAIN_NAMESPACES.SOLANA,
        provider: {},
        signer: { address: "So11111111111111111111111111111111111111112" },
      } as never,
      isInitializing: false,
      initError: null,
      isAuthorized: true,
      accessToken: null,
    }));

    const queryClient = new QueryClient();
    let latest = { address: undefined as string | undefined, status: "", connectorCount: 0 };

    await act(async () => {
      TestRenderer.create(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            WagmiProvider,
            null,
            createElement(AccountProbe, {
              onState: (state) => {
                latest = state;
              },
            })
          )
        )
      );
    });

    await vi.waitFor(() => {
      expect(latest.connectorCount).toBe(1);
    });
    expect(latest.status).not.toBe("connected");
  });

  it("uses a placeholder config before initialization", async () => {
    useWeb3AuthMock.mockImplementation((): Partial<IUseWeb3Auth> => ({
      web3Auth: null,
      isInitialized: false,
      isConnected: false,
      connection: null,
      isInitializing: true,
      initError: null,
      isAuthorized: false,
      accessToken: null,
    }));

    const queryClient = new QueryClient();
    let connectorCount = -1;

    function Probe() {
      const config = useConfig();
      const [count, setCount] = useState(config.connectors.length);
      useEffect(() => {
        setCount(config.connectors.length);
        connectorCount = config.connectors.length;
      }, [config.connectors.length]);
      return createElement("span", null, String(count));
    }

    await act(async () => {
      TestRenderer.create(createElement(QueryClientProvider, { client: queryClient }, createElement(WagmiProvider, null, createElement(Probe))));
    });

    expect(connectorCount).toBe(0);
  });
});
