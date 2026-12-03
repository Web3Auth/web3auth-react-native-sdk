import { CHAIN_NAMESPACES, type CustomChainConfig } from "@web3auth/no-modal";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const buildWalletMock = vi.hoisted(() => vi.fn<(options: { chain: CustomChainConfig; privateKey: string }) => Promise<unknown>>());

vi.mock("react-native", () => ({ NativeModules: {}, Platform: { OS: "ios", Version: "18" } }));

vi.mock("./wallets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./wallets")>()),
  buildWallet: buildWalletMock,
}));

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
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function evmBuild(chain: CustomChainConfig) {
  return { chainNamespace: CHAIN_NAMESPACES.EIP155, provider: { id: `provider-${chain.chainId}` }, signer: { id: `signer-${chain.chainId}` } };
}

function createWeb3Auth({ connected }: { connected: boolean }) {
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
  internals.state = { privKey: "11".repeat(32), currentChainId: mainnet.chainId };
  if (connected) internals._connection = evmBuild(mainnet);
  const onUpdated = vi.fn<() => void>();
  web3Auth.on("connectionUpdated", onUpdated);
  return { web3Auth, onUpdated };
}

describe("Web3Auth.switchChain", () => {
  afterEach(() => {
    buildWalletMock.mockReset();
    vi.restoreAllMocks();
  });

  it("rebuilds the wallet on the new chain and emits connectionUpdated", async () => {
    const { web3Auth, onUpdated } = createWeb3Auth({ connected: true });
    buildWalletMock.mockImplementation(async ({ chain }) => evmBuild(chain));

    await web3Auth.switchChain({ chainId: sepolia.chainId });

    expect(buildWalletMock).toHaveBeenCalledWith(expect.objectContaining({ chain: sepolia, privateKey: "11".repeat(32) }));
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(web3Auth.currentChainId).toBe(sepolia.chainId);
    expect(web3Auth.connection).toEqual(evmBuild(sepolia));
  });

  it("does nothing when the chain id does not change", async () => {
    const { web3Auth, onUpdated } = createWeb3Auth({ connected: true });

    await web3Auth.switchChain({ chainId: mainnet.chainId });

    expect(buildWalletMock).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it("only selects the chain when not connected", async () => {
    const { web3Auth, onUpdated } = createWeb3Auth({ connected: false });

    await web3Auth.switchChain({ chainId: sepolia.chainId });

    expect(web3Auth.currentChainId).toBe(sepolia.chainId);
    expect(buildWalletMock).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it("rejects a chain that is not configured", async () => {
    const { web3Auth } = createWeb3Auth({ connected: true });

    await expect(web3Auth.switchChain({ chainId: "0x999" })).rejects.toThrow("Invalid chainId: 0x999");
    expect(web3Auth.currentChainId).toBe(mainnet.chainId);
  });

  it("keeps only the latest result when switches overlap", async () => {
    const { web3Auth, onUpdated } = createWeb3Auth({ connected: true });
    const slow = deferred<ReturnType<typeof evmBuild>>();
    buildWalletMock.mockImplementationOnce(() => slow.promise).mockImplementationOnce(async ({ chain }) => evmBuild(chain));

    const first = web3Auth.switchChain({ chainId: sepolia.chainId });
    await web3Auth.switchChain({ chainId: holesky.chainId });
    slow.resolve(evmBuild(sepolia));
    await first;

    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(web3Auth.currentChainId).toBe(holesky.chainId);
    expect(web3Auth.connection).toEqual(evmBuild(holesky));
  });

  it("keeps the last connection and chain when the rebuild fails", async () => {
    const { web3Auth, onUpdated } = createWeb3Auth({ connected: true });
    const before = web3Auth.connection;
    buildWalletMock.mockRejectedValue(new Error("bundler down"));

    await expect(web3Auth.switchChain({ chainId: sepolia.chainId })).rejects.toThrow("bundler down");

    expect(onUpdated).not.toHaveBeenCalled();
    expect(web3Auth.connection).toBe(before);
    expect(web3Auth.currentChainId).toBe(mainnet.chainId);
  });
});
