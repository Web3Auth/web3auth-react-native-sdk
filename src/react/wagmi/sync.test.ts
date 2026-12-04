import { connect, disconnect, getConnections, getConnectors } from "@wagmi/core";
import { CHAIN_NAMESPACES, type CustomChainConfig } from "@web3auth/no-modal";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EvmSigner } from "../../types/interface";
import { createWeb3AuthWagmiConfig } from "./config";
import { WEB3AUTH_CONNECTOR_ID } from "./connector";
import { createWagmiBridgeController, type DisconnectOriginRef } from "./sync";

function fakeSigner(address = "0x1111111111111111111111111111111111111111", chainId = 1): EvmSigner {
  return { account: { address }, chain: { id: chainId } } as never;
}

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

function createBridgeFixture(signer: EvmSigner | null) {
  const originRef: DisconnectOriginRef = { current: null };
  const signerRef = { current: signer };
  const logout = vi.fn<() => Promise<void>>(async () => undefined);

  const config = createWeb3AuthWagmiConfig({
    chains: [ethereum, sepolia],
    preferredChainId: "0x1",
    getSigner: () => signerRef.current,
    switchChain: async () => undefined,
    getDisconnectOrigin: () => originRef.current,
    setDisconnectOrigin: (origin) => {
      originRef.current = origin;
    },
    onWagmiDisconnect: () => logout(),
  });

  const bridge = createWagmiBridgeController(config, originRef);
  return { config, bridge, originRef, signerRef, logout };
}

describe("createWagmiBridgeController", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("registers the web3auth connector through public APIs only", () => {
    const { config } = createBridgeFixture(fakeSigner());
    const connectors = getConnectors(config);
    expect(connectors.some((connector) => connector.id === WEB3AUTH_CONNECTOR_ID)).toBe(true);
  });

  it("adopts an existing Web3Auth session via connect", async () => {
    const signer = fakeSigner();
    const { config, bridge } = createBridgeFixture(signer);

    await bridge.sync({ shouldBind: true, signer });

    const connections = getConnections(config);
    expect(connections).toHaveLength(1);
    expect(connections[0]?.connector.id).toBe(WEB3AUTH_CONNECTOR_ID);
    expect(connections[0]?.accounts[0]).toBe("0x1111111111111111111111111111111111111111");
    expect(config.state.status).toBe("connected");
  });

  it("disconnects wagmi without logging out when Web3Auth logs out", async () => {
    const signer = fakeSigner();
    const { config, bridge, logout } = createBridgeFixture(signer);

    await bridge.sync({ shouldBind: true, signer });
    await bridge.sync({ shouldBind: false, signer: null });

    expect(getConnections(config)).toHaveLength(0);
    expect(config.state.status).toBe("disconnected");
    expect(logout).not.toHaveBeenCalled();
  });

  it("logs out Web3Auth once for a wagmi-originated disconnect", async () => {
    const signer = fakeSigner();
    const { config, bridge, logout } = createBridgeFixture(signer);

    await bridge.sync({ shouldBind: true, signer });

    const connector = getConnections(config)[0]!.connector;
    await disconnect(config, { connector });
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("logs out on spontaneous connector disconnect events", async () => {
    const signer = fakeSigner();
    const { config, bridge, logout, signerRef } = createBridgeFixture(signer);
    const spontaneousLogout = vi.fn<() => Promise<void>>(async () => undefined);

    await bridge.sync({ shouldBind: true, signer });

    const stop = bridge.watchSpontaneousDisconnect(spontaneousLogout, () => signerRef.current);
    getConnections(config)[0]!.connector.emitter.emit("disconnect");
    await vi.waitFor(() => {
      expect(spontaneousLogout).toHaveBeenCalledTimes(1);
    });
    expect(logout).not.toHaveBeenCalled();
    stop();
  });

  it("restores wagmi when spontaneous logout fails", async () => {
    const signer = fakeSigner();
    const { config, bridge, signerRef } = createBridgeFixture(signer);
    const spontaneousLogout = vi.fn<() => Promise<void>>(async () => {
      throw new Error("logout failed");
    });

    await bridge.sync({ shouldBind: true, signer });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const stop = bridge.watchSpontaneousDisconnect(spontaneousLogout, () => signerRef.current);
      getConnections(config)[0]!.connector.emitter.emit("disconnect");

      await vi.waitFor(() => {
        expect(spontaneousLogout).toHaveBeenCalledTimes(1);
      });
      await vi.waitFor(() => {
        expect(getConnections(config)).toHaveLength(1);
        expect(config.state.status).toBe("connected");
      });
      // Flush rejection microtasks that would otherwise surface as unhandled.
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandled).toHaveLength(0);
      stop();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not restore a stale binding when spontaneous logout clears the session and then fails", async () => {
    const signer = fakeSigner();
    const { config, bridge, originRef, signerRef, logout } = createBridgeFixture(signer);
    const spontaneousLogout = vi.fn<() => Promise<void>>(async () => {
      signerRef.current = null;
      throw new Error("local cleanup failed");
    });

    await bridge.sync({ shouldBind: true, signer });
    const connector = getConnections(config)[0]!.connector;
    const reconnect = vi.spyOn(connector, "connect");

    // The SDK has disconnected, but React has not yet sent an unbind to the bridge.
    const stop = bridge.watchSpontaneousDisconnect(spontaneousLogout, () => signerRef.current);
    try {
      connector.emitter.emit("disconnect");
      await vi.waitFor(() => {
        expect(spontaneousLogout).toHaveBeenCalledTimes(1);
        expect(originRef.current).toBeNull();
      });
      expect(reconnect).not.toHaveBeenCalled();
      expect(getConnections(config)).toHaveLength(0);
      expect(config.state.status).toBe("disconnected");
      expect(logout).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("updates the chain in place when a chain switch rebuilds the signer", async () => {
    const first = fakeSigner();
    const { config, bridge, signerRef, logout } = createBridgeFixture(first);
    await bridge.sync({ shouldBind: true, signer: first });
    const uid = getConnections(config)[0]!.connector.uid;

    const second = fakeSigner(undefined, 11_155_111);
    signerRef.current = second;
    await bridge.sync({ shouldBind: true, signer: second });

    const connections = getConnections(config);
    expect(connections).toHaveLength(1);
    expect(connections[0]?.connector.uid).toBe(uid);
    expect(connections[0]?.chainId).toBe(11_155_111);
    expect(config.state.status).toBe("connected");
    expect(logout).not.toHaveBeenCalled();
  });

  it("updates the account when the signer address changes", async () => {
    const first = fakeSigner();
    const { config, bridge, signerRef } = createBridgeFixture(first);
    await bridge.sync({ shouldBind: true, signer: first });

    const second = fakeSigner("0x2222222222222222222222222222222222222222");
    signerRef.current = second;
    await bridge.sync({ shouldBind: true, signer: second });

    expect(getConnections(config)[0]?.accounts[0]).toBe("0x2222222222222222222222222222222222222222");
  });

  it("ignores stale sync work after dispose", async () => {
    const signer = fakeSigner();
    const { config, bridge } = createBridgeFixture(signer);

    const pending = bridge.sync({ shouldBind: true, signer });
    const disposed = bridge.dispose();
    await pending;
    await disposed;

    expect(getConnections(config)).toHaveLength(0);
  });

  it("disconnects when dispose races with an in-flight connect", async () => {
    const signer = fakeSigner();
    const { config, bridge } = createBridgeFixture(signer);
    const connector = getConnectors(config).find((item) => item.id === WEB3AUTH_CONNECTOR_ID)!;
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const originalConnect = connector.connect.bind(connector);
    vi.spyOn(connector, "connect").mockImplementation(async (params) => {
      await connectGate;
      return originalConnect(params as never) as never;
    });

    const pendingSync = bridge.sync({ shouldBind: true, signer });

    await vi.waitFor(() => {
      expect(config.state.status).toBe("connecting");
    });

    const pendingDispose = bridge.dispose();
    releaseConnect();
    await Promise.all([pendingSync, pendingDispose]);

    expect(getConnections(config)).toHaveLength(0);
    expect(config.state.status).toBe("disconnected");
  });

  it("disconnects wagmi on dispose without logging out", async () => {
    const signer = fakeSigner();
    const { config, bridge, logout } = createBridgeFixture(signer);

    await bridge.sync({ shouldBind: true, signer });
    await bridge.dispose();

    expect(getConnections(config)).toHaveLength(0);
    expect(config.state.status).toBe("disconnected");
    expect(logout).not.toHaveBeenCalled();
  });

  it("rejects wagmi disconnect when Web3Auth logout fails", async () => {
    const signer = fakeSigner();
    const originRef: DisconnectOriginRef = { current: null };
    const config = createWeb3AuthWagmiConfig({
      chains: [ethereum],
      getSigner: () => signer,
      switchChain: async () => undefined,
      getDisconnectOrigin: () => originRef.current,
      setDisconnectOrigin: (origin) => {
        originRef.current = origin;
      },
      onWagmiDisconnect: async () => {
        throw new Error("logout failed");
      },
    });
    const bridge = createWagmiBridgeController(config, originRef);
    await bridge.sync({ shouldBind: true, signer });

    await expect(disconnect(config, { connector: getConnections(config)[0]!.connector })).rejects.toThrow(/logout failed/);
  });

  it("does not use private wagmi internals when connecting", async () => {
    const { config } = createBridgeFixture(fakeSigner());
    const connector = getConnectors(config).find((item) => item.id === WEB3AUTH_CONNECTOR_ID)!;
    await connect(config, { connector });
    expect(getConnections(config)[0]?.connector.id).toBe(WEB3AUTH_CONNECTOR_ID);
  });
});
