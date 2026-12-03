import { createConfig, http } from "@wagmi/core";
import { mainnet, sepolia } from "@wagmi/core/chains";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createWeb3AuthConnector, WEB3AUTH_CONNECTOR_ID } from "./connector";
import { DISCONNECT_ORIGIN, type DisconnectOrigin } from "./constants";

type FakeSigner = { account?: { address: string }; chain?: { id: number } };

function fakeSigner(address = "0x1111111111111111111111111111111111111111", chainId = 1): FakeSigner {
  return { account: { address }, chain: { id: chainId } };
}

function createTestConfig(
  getSigner: () => FakeSigner | null,
  options?: {
    switchChain?: (chainId: number) => Promise<void>;
    onWagmiDisconnect?: () => Promise<void>;
    getDisconnectOrigin?: () => DisconnectOrigin;
    setDisconnectOrigin?: (origin: DisconnectOrigin) => void;
  }
) {
  return createConfig({
    chains: [mainnet, sepolia],
    connectors: [
      createWeb3AuthConnector({
        getSigner: () => getSigner() as never,
        switchChain: options?.switchChain ?? (async () => undefined),
        onWagmiDisconnect: options?.onWagmiDisconnect,
        getDisconnectOrigin: options?.getDisconnectOrigin,
        setDisconnectOrigin: options?.setDisconnectOrigin,
      }),
    ],
    transports: {
      [mainnet.id]: http("https://rpc.ankr.com/eth"),
      [sepolia.id]: http("https://rpc.sepolia.org"),
    },
    multiInjectedProviderDiscovery: false,
  });
}

describe("createWeb3AuthConnector", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    // Ensure React Native-style environments without window keep working.
    delete (globalThis as { window?: unknown }).window;
  });

  it("works without a browser window and reads the signer account and chain", async () => {
    delete (globalThis as { window?: unknown }).window;
    const config = createTestConfig(() => fakeSigner());
    const connector = config.connectors[0];
    expect(connector?.id).toBe(WEB3AUTH_CONNECTOR_ID);

    const result = await connector!.connect({ withCapabilities: true });
    expect(result.chainId).toBe(1);
    expect(result.accounts).toEqual([{ address: "0x1111111111111111111111111111111111111111", capabilities: {} }]);
  });

  it("returns the signer as the wagmi client and has no EIP-1193 provider", async () => {
    const signer = fakeSigner();
    const config = createTestConfig(() => signer);
    const connector = config.connectors[0]!;

    await expect(connector.getClient!()).resolves.toBe(signer);
    await expect(connector.getProvider()).rejects.toThrow(/Provider not found/i);
  });

  it("throws when no signer is available", async () => {
    const config = createTestConfig(() => null);
    await expect(config.connectors[0]!.connect()).rejects.toThrow(/not connected/i);
    await expect(config.connectors[0]!.getClient!()).rejects.toThrow(/not connected/i);
  });

  it("rejects a signer without a valid account", async () => {
    const config = createTestConfig(() => ({ chain: { id: 1 } }));
    await expect(config.connectors[0]!.connect()).rejects.toThrow(/not connected/i);

    const badConfig = createTestConfig(() => fakeSigner("not-an-address"));
    await expect(badConfig.connectors[0]!.connect()).rejects.toThrow(/not connected/i);
  });

  it("ignores non-EVM accountsChanged events and emits valid account updates", async () => {
    const config = createTestConfig(() => fakeSigner());
    const connector = config.connectors[0]!;
    await connector.connect();

    const changeSpy = vi.fn<(data: unknown) => void>();
    const disconnectSpy = vi.fn<() => void>();
    connector.emitter.on("change", changeSpy);
    connector.emitter.on("disconnect", disconnectSpy);

    connector.onAccountsChanged(["So11111111111111111111111111111111111111112"]);
    expect(changeSpy).not.toHaveBeenCalled();
    expect(disconnectSpy).not.toHaveBeenCalled();

    connector.onAccountsChanged(["0x2222222222222222222222222222222222222222"]);
    expect(changeSpy).toHaveBeenCalledWith(expect.objectContaining({ accounts: ["0x2222222222222222222222222222222222222222"] }));

    connector.onAccountsChanged([]);
    expect(disconnectSpy).toHaveBeenCalled();
  });

  it("switches chain through Web3Auth and emits the new chain", async () => {
    let signer = fakeSigner();
    const switchChain = vi.fn<(chainId: number) => Promise<void>>(async (chainId) => {
      signer = fakeSigner(undefined, chainId);
    });
    const config = createTestConfig(() => signer, { switchChain });
    const connector = config.connectors[0]!;
    await connector.connect();

    const changeSpy = vi.fn<(data: unknown) => void>();
    connector.emitter.on("change", changeSpy);

    const switched = await connector.switchChain!({ chainId: sepolia.id });
    expect(switched.id).toBe(sepolia.id);
    expect(switchChain).toHaveBeenCalledWith(sepolia.id);
    expect(changeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ accounts: ["0x1111111111111111111111111111111111111111"], chainId: sepolia.id })
    );
  });

  it("fails the switch when the signer stays on the old chain", async () => {
    const config = createTestConfig(() => fakeSigner());
    await expect(config.connectors[0]!.switchChain!({ chainId: sepolia.id })).rejects.toThrow(/switch/i);
  });

  it("rejects a switch to a chain that wagmi does not know", async () => {
    const switchChain = vi.fn<(chainId: number) => Promise<void>>(async () => undefined);
    const config = createTestConfig(() => fakeSigner(), { switchChain });
    await expect(config.connectors[0]!.switchChain!({ chainId: 999 })).rejects.toThrow(/not configured/i);
    expect(switchChain).not.toHaveBeenCalled();
  });

  it("skips Web3Auth logout when disconnect originates from Web3Auth", async () => {
    const onWagmiDisconnect = vi.fn<() => Promise<void>>(async () => undefined);
    const config = createTestConfig(() => fakeSigner(), {
      onWagmiDisconnect,
      getDisconnectOrigin: () => DISCONNECT_ORIGIN.WEB3AUTH,
    });
    const connector = config.connectors[0]!;
    await connector.connect();
    await connector.disconnect();
    expect(onWagmiDisconnect).not.toHaveBeenCalled();
  });

  it("awaits Web3Auth logout for wagmi-originated disconnect", async () => {
    const onWagmiDisconnect = vi.fn<() => Promise<void>>(async () => undefined);
    const config = createTestConfig(() => fakeSigner(), {
      onWagmiDisconnect,
      getDisconnectOrigin: () => null,
    });
    const connector = config.connectors[0]!;
    await connector.connect();
    await connector.disconnect();
    expect(onWagmiDisconnect).toHaveBeenCalledTimes(1);
  });

  it("resets the disconnect origin when explicit logout fails", async () => {
    let origin: DisconnectOrigin = null;
    const config = createTestConfig(() => fakeSigner(), {
      onWagmiDisconnect: async () => {
        throw new Error("logout failed");
      },
      getDisconnectOrigin: () => origin,
      setDisconnectOrigin: (next) => {
        origin = next;
      },
    });
    const connector = config.connectors[0]!;
    await connector.connect();

    await expect(connector.disconnect()).rejects.toThrow(/logout failed/);
    expect(origin).toBeNull();
  });

  it("reports unauthorized when the signer is missing", async () => {
    const missingConfig = createTestConfig(() => null);
    await expect(missingConfig.connectors[0]!.isAuthorized()).resolves.toBe(false);
  });
});
