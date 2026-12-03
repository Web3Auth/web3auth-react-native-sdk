import { CHAIN_NAMESPACES, type CustomChainConfig } from "@web3auth/no-modal";
import { type Hex, parseTransaction, recoverMessageAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createEvmSignerProvider } from "./evmSignerProvider";

const PRIVATE_KEY = "0x1111111111111111111111111111111111111111111111111111111111111111";

const mainnet: CustomChainConfig = {
  chainNamespace: CHAIN_NAMESPACES.EIP155,
  chainId: "0x1",
  rpcTarget: "https://rpc.example",
  displayName: "Ethereum",
  ticker: "ETH",
  tickerName: "Ether",
  decimals: 18,
  blockExplorerUrl: "https://etherscan.io",
  logo: "",
};

const sepolia: CustomChainConfig = {
  ...mainnet,
  chainId: "0xaa36a7",
  displayName: "Sepolia",
  blockExplorerUrl: "https://sepolia.etherscan.io",
};

describe("EvmSignerProvider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the signer address for eth_accounts", async () => {
    const account = privateKeyToAccount(PRIVATE_KEY);
    const provider = createEvmSignerProvider({
      privateKey: PRIVATE_KEY.slice(2),
      currentChain: mainnet,
      chains: [mainnet, sepolia],
    });

    await expect(provider.request({ method: "eth_accounts", params: [] })).resolves.toEqual([account.address]);
    await expect(provider.request({ method: "eth_chainId", params: [] })).resolves.toBe("0x1");
  });

  it("signs personal_sign with the local signer", async () => {
    const account = privateKeyToAccount(PRIVATE_KEY);
    const provider = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet],
    });
    const message = { raw: "0x6869" } as const;

    const signature = (await provider.request({
      method: "personal_sign",
      params: ["0x6869", account.address],
    })) as `0x${string}`;

    await expect(recoverMessageAddress({ message, signature })).resolves.toBe(account.address);
  });

  it("switches the configured chain and emits chainChanged", async () => {
    const provider = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet, sepolia],
    });
    const seen: string[] = [];
    provider.on("chainChanged", (chainId) => seen.push(chainId));

    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });

    expect(provider.chainId).toBe("0xaa36a7");
    expect(seen).toEqual(["0xaa36a7"]);
    await expect(provider.request({ method: "eth_chainId", params: [] })).resolves.toBe("0xaa36a7");
  });

  it("fills nonce, gas, and fees before eth_signTransaction", async () => {
    const account = privateKeyToAccount(PRIVATE_KEY);
    const provider = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet],
    });
    stubRpc();

    const signed = (await provider.request({
      method: "eth_signTransaction",
      params: [
        {
          from: account.address,
          to: "0x0000000000000000000000000000000000000001",
          value: "0x1",
          data: "0x",
          accessList: [
            {
              address: "0x0000000000000000000000000000000000000002",
              storageKeys: [`0x${"00".repeat(32)}`],
            },
          ],
        },
      ],
    })) as Hex;
    const parsed = parseTransaction(signed);

    expect(parsed.chainId).toBe(1);
    expect(parsed.nonce).toBe(7);
    expect(parsed.gas).toBe(21000n);
    expect(parsed.maxFeePerGas).toBeGreaterThan(0n);
    expect(parsed.maxPriorityFeePerGas).toBeGreaterThan(0n);
    expect(parsed.accessList).toEqual([
      {
        address: "0x0000000000000000000000000000000000000002",
        storageKeys: [`0x${"00".repeat(32)}`],
      },
    ]);
  });

  it("rejects a transaction chainId that does not match the active chain", async () => {
    const account = privateKeyToAccount(PRIVATE_KEY);
    const provider = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet],
    });
    const fetchMock = stubRpc();

    await expect(
      provider.request({
        method: "eth_signTransaction",
        params: [{ from: account.address, to: account.address, value: "0x1", chainId: "0xaa36a7" }],
      })
    ).rejects.toThrow("transaction chainId does not match the active chain");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("switches to the EIP-155 chain when another namespace reuses the chain id", async () => {
    const solanaSepolia: CustomChainConfig = {
      ...sepolia,
      chainNamespace: CHAIN_NAMESPACES.SOLANA,
      displayName: "Solana",
      rpcTarget: "https://solana.example",
    };
    const evmSepolia: CustomChainConfig = { ...sepolia, rpcTarget: "https://evm.example" };
    const provider = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [solanaSepolia, evmSepolia],
    });
    const fetchMock = stubRpc();

    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });
    await provider.request({ method: "eth_blockNumber", params: [] });

    expect(provider.chainId).toBe("0xaa36a7");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("https://evm.example");
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("solana.example");
  });

  it("rejects a chain switch when only a non-EVM chain has that id", async () => {
    const solanaSepolia: CustomChainConfig = {
      ...sepolia,
      chainNamespace: CHAIN_NAMESPACES.SOLANA,
      rpcTarget: "https://solana.example",
    };
    const provider = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet, solanaSepolia],
    });

    await expect(provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] })).rejects.toThrow(
      "chain 0xaa36a7 is not configured"
    );
  });

  it("refuses private key export unless it is enabled", async () => {
    const hidden = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet],
    });
    const exported = createEvmSignerProvider({
      privateKey: PRIVATE_KEY,
      currentChain: mainnet,
      chains: [mainnet],
      keyExportEnabled: true,
    });

    await expect(hidden.request({ method: "eth_private_key", params: [] })).rejects.toThrow("private key export is disabled");
    await expect(exported.request({ method: "eth_private_key", params: [] })).resolves.toBe(PRIVATE_KEY);
  });
});

const BLOCK = {
  baseFeePerGas: "0x3b9aca00",
  gasLimit: "0x1c9c380",
  gasUsed: "0x0",
  hash: `0x${"11".repeat(32)}`,
  logsBloom: `0x${"00".repeat(256)}`,
  miner: "0x0000000000000000000000000000000000000000",
  mixHash: `0x${"00".repeat(32)}`,
  nonce: "0x0000000000000000",
  number: "0x1",
  parentHash: `0x${"00".repeat(32)}`,
  receiptsRoot: `0x${"00".repeat(32)}`,
  sha3Uncles: `0x${"00".repeat(32)}`,
  size: "0x0",
  stateRoot: `0x${"00".repeat(32)}`,
  timestamp: "0x0",
  transactions: [],
  transactionsRoot: `0x${"00".repeat(32)}`,
  uncles: [],
};

function rpcValue(method: string): { error?: { code: number; message: string }; result?: unknown } {
  switch (method) {
    case "eth_fillTransaction":
      return { error: { code: -32601, message: "Method not found" } };
    case "eth_getTransactionCount":
      return { result: "0x7" };
    case "eth_estimateGas":
      return { result: "0x5208" };
    case "eth_maxPriorityFeePerGas":
      return { result: "0x3b9aca00" };
    case "eth_gasPrice":
      return { result: "0x77359400" };
    case "eth_getBlockByNumber":
      return { result: BLOCK };
    case "eth_blockNumber":
      return { result: "0x10" };
    case "eth_chainId":
      return { result: "0x1" };
    default:
      return { result: "0x0" };
  }
}

function stubRpc() {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { id?: number; method: string } | { id?: number; method: string }[];
    const requests = Array.isArray(body) ? body : [body];
    const replies = requests.map((request) => ({ jsonrpc: "2.0", id: request.id ?? 1, ...rpcValue(request.method) }));
    const payload = Array.isArray(body) ? replies : replies[0];
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
