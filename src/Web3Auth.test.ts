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
const solanaDevnet: CustomChainConfig = { ...mainnet, chainNamespace: CHAIN_NAMESPACES.SOLANA, chainId: "0x67", displayName: "Solana Devnet" };

type Internals = {
  _connection: unknown;
  walletChainId: string | null;
  projectConfig: Record<string, unknown>;
  state: Record<string, unknown>;
  initWalletServicesConfig: (projectConfig: Record<string, unknown>) => void;
  clearLocalSessionState: () => Promise<void>;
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

function createWeb3Auth({ connected, options = {} }: { connected: boolean; options?: Record<string, unknown> }) {
  const web3Auth = new Web3Auth(
    {} as never,
    {} as never,
    {
      clientId: "client",
      redirectUrl: "app://redirect",
      chains: [mainnet, sepolia, holesky],
      ...options,
    } as never
  );
  const internals = web3Auth as unknown as Internals;
  internals.state = { privKey: "11".repeat(32), currentChainId: mainnet.chainId };
  if (connected) {
    internals._connection = evmBuild(mainnet);
    internals.walletChainId = mainnet.chainId;
  }
  const onUpdated = vi.fn<() => void>();
  web3Auth.on("connectionUpdated", onUpdated);
  return { web3Auth, internals, onUpdated };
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

  it("keeps the chain when the key for the new chain is not available", async () => {
    const { web3Auth, onUpdated } = createWeb3Auth({ connected: true, options: { chains: [mainnet, solanaDevnet] } });

    await expect(web3Auth.switchChain({ chainId: solanaDevnet.chainId })).rejects.toThrow("final private key not found");

    expect(buildWalletMock).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
    expect(web3Auth.currentChainId).toBe(mainnet.chainId);
  });

  it("keeps the chain when reading the key for the new chain throws", async () => {
    const { web3Auth, onUpdated } = createWeb3Auth({ connected: true, options: { useCoreKitKey: true } });

    await expect(web3Auth.switchChain({ chainId: sepolia.chainId })).rejects.toThrow("coreKitKey is not available");

    expect(buildWalletMock).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
    expect(web3Auth.currentChainId).toBe(mainnet.chainId);
  });

  it("resolves a repeated switch to the same chain only after the wallet is rebuilt", async () => {
    const { web3Auth, onUpdated } = createWeb3Auth({ connected: true });
    const slow = deferred<ReturnType<typeof evmBuild>>();
    buildWalletMock.mockImplementationOnce(() => slow.promise);

    const first = web3Auth.switchChain({ chainId: sepolia.chainId });
    let repeatedDone = false;
    const repeated = web3Auth.switchChain({ chainId: sepolia.chainId }).finally(() => {
      repeatedDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(repeatedDone).toBe(false);

    slow.resolve(evmBuild(sepolia));
    await Promise.all([first, repeated]);

    expect(buildWalletMock).toHaveBeenCalledTimes(1);
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(web3Auth.connection).toEqual(evmBuild(sepolia));
  });

  it("starts a new switch after logout instead of returning the cancelled one", async () => {
    const { web3Auth, internals } = createWeb3Auth({ connected: true });
    const slow = deferred<ReturnType<typeof evmBuild>>();
    buildWalletMock.mockImplementationOnce(() => slow.promise).mockImplementationOnce(async ({ chain }) => evmBuild(chain));

    const cancelled = web3Auth.switchChain({ chainId: sepolia.chainId });
    await internals.clearLocalSessionState();
    internals.state = { ...internals.state, privKey: "11".repeat(32), currentChainId: mainnet.chainId };
    internals._connection = evmBuild(mainnet);
    internals.walletChainId = mainnet.chainId;

    await web3Auth.switchChain({ chainId: sepolia.chainId });

    expect(buildWalletMock).toHaveBeenCalledTimes(2);
    expect(web3Auth.connection).toEqual(evmBuild(sepolia));
    slow.resolve(evmBuild(sepolia));
    await cancelled;
  });

  it("reports the active signer chain when the latest of overlapping switches fails", async () => {
    const { web3Auth, onUpdated } = createWeb3Auth({ connected: true });
    const before = web3Auth.connection;
    const slow = deferred<ReturnType<typeof evmBuild>>();
    buildWalletMock.mockImplementationOnce(() => slow.promise).mockRejectedValueOnce(new Error("bundler down"));

    const first = web3Auth.switchChain({ chainId: sepolia.chainId });
    await expect(web3Auth.switchChain({ chainId: holesky.chainId })).rejects.toThrow("bundler down");
    slow.resolve(evmBuild(sepolia));
    await first;

    expect(onUpdated).not.toHaveBeenCalled();
    expect(web3Auth.connection).toBe(before);
    expect(web3Auth.currentChainId).toBe(mainnet.chainId);
  });
});

describe("Web3Auth wallet key export", () => {
  afterEach(() => {
    buildWalletMock.mockReset();
  });

  it("blocks private_key when the app disables key export and the dashboard enables it", async () => {
    const { buildWallet } = await vi.importActual<typeof import("./wallets")>("./wallets");
    buildWalletMock.mockImplementation((options) => buildWallet(options as Parameters<typeof buildWallet>[0]));
    const { web3Auth, internals } = createWeb3Auth({ connected: true, options: { walletServicesConfig: { enableKeyExport: false } } });
    internals.projectConfig = { enableKeyExport: true };
    internals.initWalletServicesConfig(internals.projectConfig);

    await web3Auth.switchChain({ chainId: sepolia.chainId });

    const connection = web3Auth.connection!;
    await expect(connection.provider.request({ method: "private_key" })).rejects.toThrow("Exporting private key is disabled");
  });
});
