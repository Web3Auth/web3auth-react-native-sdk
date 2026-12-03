import { EventEmitter } from "events";

import { CHAIN_NAMESPACES, type CustomChainConfig } from "@web3auth/no-modal";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const buildWalletMock = vi.hoisted(() => vi.fn<(options: { chain: CustomChainConfig; privateKey: string }) => Promise<unknown>>());

class FakeCommonProxy extends EventEmitter {
  updateProviderEngineProxy = vi.fn<(provider: unknown) => void>();
}

const proxyHolder = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("react-native", () => ({ NativeModules: {}, Platform: { OS: "ios", Version: "18" } }));

vi.mock("./wallets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./wallets")>()),
  buildWallet: buildWalletMock,
}));

vi.mock("@web3auth/no-modal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@web3auth/no-modal")>();
  return {
    ...actual,
    CommonJRPCProvider: { getProviderInstance: async () => proxyHolder.current },
  };
});

import { log } from "./base";
import Web3Auth from "./Web3Auth";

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

const sepolia: CustomChainConfig = { ...mainnet, chainId: "0xaa36a7", displayName: "Sepolia" };
const holesky: CustomChainConfig = { ...mainnet, chainId: "0x4268", displayName: "Holesky" };

type Internals = {
  _connection: unknown;
  state: Record<string, unknown>;
  setupCommonJRPCProvider: () => Promise<void>;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function evmBuild(chain: CustomChainConfig) {
  return { chainNamespace: CHAIN_NAMESPACES.EIP155, provider: { id: `provider-${chain.chainId}` }, signer: { id: `signer-${chain.chainId}` } };
}

async function createConnectedWeb3Auth() {
  const proxy = new FakeCommonProxy();
  proxyHolder.current = proxy;
  const web3Auth = new Web3Auth(
    {} as never,
    {} as never,
    {
      clientId: "client",
      redirectUrl: "app://redirect",
      chains: [mainnet, sepolia, holesky],
    } as never
  );
  const internals = web3Auth as unknown as Internals;
  await internals.setupCommonJRPCProvider();
  internals.state = { privKey: "11".repeat(32) };
  internals._connection = { chainNamespace: CHAIN_NAMESPACES.EIP155, provider: proxy, signer: { id: "signer-0x1" } };
  const onUpdated = vi.fn<() => void>();
  web3Auth.on("connectionUpdated", onUpdated);
  return { web3Auth, proxy, onUpdated };
}

describe("Web3Auth chain switch", () => {
  afterEach(() => {
    buildWalletMock.mockReset();
    vi.restoreAllMocks();
  });

  it("rebuilds the signer on the new chain and emits connectionUpdated", async () => {
    const { web3Auth, proxy, onUpdated } = await createConnectedWeb3Auth();
    buildWalletMock.mockImplementation(async ({ chain }: { chain: CustomChainConfig }) => evmBuild(chain));

    proxy.emit("chainChanged", sepolia.chainId);

    await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1));
    expect(buildWalletMock).toHaveBeenCalledWith(expect.objectContaining({ chain: sepolia, privateKey: "11".repeat(32) }));
    expect(proxy.updateProviderEngineProxy).toHaveBeenCalledWith({ id: "provider-0xaa36a7" });
    expect(web3Auth.currentChainId).toBe(sepolia.chainId);
    expect(web3Auth.connection).toEqual({ chainNamespace: CHAIN_NAMESPACES.EIP155, provider: proxy, signer: { id: "signer-0xaa36a7" } });
  });

  it("does not rebuild when the chain id does not change", async () => {
    const { proxy, onUpdated } = await createConnectedWeb3Auth();

    proxy.emit("chainChanged", mainnet.chainId);
    await Promise.resolve();

    expect(buildWalletMock).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it("keeps only the latest result when switches overlap", async () => {
    const { web3Auth, proxy, onUpdated } = await createConnectedWeb3Auth();
    const slow = deferred<ReturnType<typeof evmBuild>>();
    buildWalletMock
      .mockImplementationOnce(() => slow.promise)
      .mockImplementationOnce(async ({ chain }: { chain: CustomChainConfig }) => evmBuild(chain));

    proxy.emit("chainChanged", sepolia.chainId);
    proxy.emit("chainChanged", holesky.chainId);
    await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1));
    slow.resolve(evmBuild(sepolia));
    await slow.promise;
    await Promise.resolve();

    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(proxy.updateProviderEngineProxy).toHaveBeenCalledTimes(1);
    expect(proxy.updateProviderEngineProxy).toHaveBeenCalledWith({ id: "provider-0x4268" });
    expect((web3Auth.connection as { signer: unknown }).signer).toEqual({ id: "signer-0x4268" });
  });

  it("keeps the last connection when the rebuild fails", async () => {
    const { web3Auth, proxy, onUpdated } = await createConnectedWeb3Auth();
    const before = web3Auth.connection;
    const errorSpy = vi.spyOn(log, "error").mockImplementation(() => undefined);
    buildWalletMock.mockRejectedValue(new Error("bundler down"));

    proxy.emit("chainChanged", sepolia.chainId);

    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());
    expect(onUpdated).not.toHaveBeenCalled();
    expect(web3Auth.connection).toBe(before);
    expect(proxy.updateProviderEngineProxy).not.toHaveBeenCalled();
  });
});
