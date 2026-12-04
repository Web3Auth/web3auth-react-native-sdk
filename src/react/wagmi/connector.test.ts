import { connect, createConfig, disconnect, getConnections, getWalletClient, http, sendCalls, sendTransaction, signMessage } from "@wagmi/core";
import { mainnet, sepolia } from "@wagmi/core/chains";
import { createWalletClient, recoverMessageAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createWeb3AuthConnector, WEB3AUTH_CONNECTOR_ID } from "./connector";
import { DISCONNECT_ORIGIN, type DisconnectOrigin } from "./constants";

const LOCAL_ACCOUNT = privateKeyToAccount("0x1111111111111111111111111111111111111111111111111111111111111111");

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

  it("has no EIP-1193 provider", async () => {
    const config = createTestConfig(() => fakeSigner());
    await expect(config.connectors[0]!.getProvider()).rejects.toThrow(/Provider not found/i);
  });

  it("signs locally when a wagmi action passes the account as an address", async () => {
    const signer = createWalletClient({ account: LOCAL_ACCOUNT, chain: mainnet, transport: http("https://rpc.example") });
    const config = createTestConfig(() => signer as never);
    await connect(config, { connector: config.connectors[0]! });

    const signature = await signMessage(config, { account: LOCAL_ACCOUNT.address, message: "hello" });
    await expect(recoverMessageAddress({ message: "hello", signature })).resolves.toBe(LOCAL_ACCOUNT.address);
  });

  it("keeps the signer's own actions and account after wagmi extends the client with walletActions", async () => {
    const sendTransactionMock = vi.fn<(args: { account?: unknown }) => Promise<`0x${string}`>>(async () => "0xabc");
    const signer = createWalletClient({ account: LOCAL_ACCOUNT, chain: mainnet, transport: http("https://rpc.example") }).extend(() => ({
      sendTransaction: sendTransactionMock,
    }));
    const config = createTestConfig(() => signer as never);
    await connect(config, { connector: config.connectors[0]! });

    const walletClient = await getWalletClient(config);
    await expect(walletClient.sendTransaction({ account: LOCAL_ACCOUNT.address, to: LOCAL_ACCOUNT.address, chain: mainnet })).resolves.toBe("0xabc");
    await expect(sendTransaction(config, { account: LOCAL_ACCOUNT.address.toLowerCase() as `0x${string}`, to: LOCAL_ACCOUNT.address })).resolves.toBe(
      "0xabc"
    );
    expect(sendTransactionMock.mock.calls.map(([args]) => args.account)).toEqual([signer.account, signer.account]);
  });

  it("keeps the signer's batch call actions after wagmi extends the client with walletActions", async () => {
    const sendCallsMock = vi.fn<(args: { account?: unknown }) => Promise<{ id: string }>>(async () => ({ id: "0xcalls" }));
    const getCallsStatusMock = vi.fn<(args: { id: string }) => Promise<{ status: string }>>(async () => ({ status: "success" }));
    const signer = createWalletClient({ account: LOCAL_ACCOUNT, chain: mainnet, transport: http("https://rpc.example") }).extend(() => ({
      sendCalls: sendCallsMock,
      getCallsStatus: getCallsStatusMock,
    }));
    const config = createTestConfig(() => signer as never);
    await connect(config, { connector: config.connectors[0]! });

    const walletClient = await getWalletClient(config);
    await expect(walletClient.sendCalls({ account: LOCAL_ACCOUNT.address, calls: [{ to: LOCAL_ACCOUNT.address }] })).resolves.toEqual({
      id: "0xcalls",
    });
    await expect(sendCalls(config, { account: LOCAL_ACCOUNT.address, calls: [{ to: LOCAL_ACCOUNT.address }] })).resolves.toEqual({ id: "0xcalls" });
    await expect(walletClient.getCallsStatus({ id: "0xcalls" })).resolves.toEqual({ status: "success" });
    expect(sendCallsMock.mock.calls.map(([args]) => args.account)).toEqual([signer.account, signer.account]);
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

  it("clears the Wagmi connection when explicit logout disconnects locally before rejecting", async () => {
    let current: FakeSigner | null = fakeSigner();
    let origin: DisconnectOrigin = null;
    const cleanupError = new Error("local cleanup failed");
    const onWagmiDisconnect = vi.fn<() => Promise<void>>(async () => {
      current = null;
      throw cleanupError;
    });
    const config = createTestConfig(() => current, {
      onWagmiDisconnect,
      getDisconnectOrigin: () => origin,
      setDisconnectOrigin: (next) => {
        origin = next;
      },
    });
    const connector = config.connectors[0]!;
    await connect(config, { connector });
    const disconnectOrigin = vi.fn<() => DisconnectOrigin>(() => origin);
    connector.emitter.on("disconnect", disconnectOrigin);

    await expect(disconnect(config, { connector })).rejects.toBe(cleanupError);

    expect(config.state.status).toBe("disconnected");
    expect(getConnections(config)).toHaveLength(0);
    expect(disconnectOrigin).toHaveReturnedWith(DISCONNECT_ORIGIN.WAGMI);
    expect(onWagmiDisconnect).toHaveBeenCalledTimes(1);
    expect(origin).toBeNull();
  });

  it("reports unauthorized when the signer is missing", async () => {
    const missingConfig = createTestConfig(() => null);
    await expect(missingConfig.connectors[0]!.isAuthorized()).resolves.toBe(false);
  });
});
