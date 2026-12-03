import { type JRPCRequest, type JRPCResponse, type Maybe, type RequestArguments, SafeEventEmitter, type SendCallBack } from "@web3auth/auth";
import { CHAIN_NAMESPACES, type CustomChainConfig, type IProvider } from "@web3auth/no-modal";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  isAddressEqual,
  type Address,
  type Chain,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type TransactionSerializable,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

type EvmProviderEvents = {
  accountsChanged: (accounts: string[]) => void;
  chainChanged: (chainId: string) => void;
  connect: (data: { chainId: string }) => void;
  disconnect: () => void;
};

type TxTypeName = "eip1559" | "eip2930" | "eip4844" | "eip7702" | "legacy";

type Quantity = string | number | bigint;

type TxRequest = {
  accessList?: { address: Address; storageKeys: Hex[] }[];
  authorizationList?: readonly Record<string, unknown>[];
  blobVersionedHashes?: Hex[];
  blobs?: Hex[];
  chainId?: Quantity;
  data?: Hex;
  from?: Address;
  gas?: Quantity;
  gasLimit?: Quantity;
  gasPrice?: Quantity;
  input?: Hex;
  maxFeePerBlobGas?: Quantity;
  maxFeePerGas?: Quantity;
  maxPriorityFeePerGas?: Quantity;
  nonce?: Quantity;
  sidecars?: unknown;
  to?: Address;
  type?: number | string;
  value?: Quantity;
};

export type EvmSignerProviderOptions = {
  chains: CustomChainConfig[];
  currentChain: CustomChainConfig;
  keyExportEnabled?: boolean;
  privateKey: string;
};

const SIGNING_METHODS = new Set([
  "eth_accounts",
  "eth_chainId",
  "eth_private_key",
  "eth_public_key",
  "eth_requestAccounts",
  "eth_sendTransaction",
  "eth_sign",
  "eth_signTransaction",
  "eth_signTypedData_v4",
  "personal_sign",
  "private_key",
  "public_key",
  "wallet_addEthereumChain",
  "wallet_switchEthereumChain",
]);

function rpcError(message: string, code: number): Error & { code: number } {
  const error = new Error(message) as Error & { code: number };
  error.code = code;
  return error;
}

function toPrivateKey(privateKey: string): Hex {
  const hex = privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw rpcError("private key must be 32 bytes", -32602);
  }
  return hex as Hex;
}

function asBigInt(value: Quantity | undefined): bigint | undefined {
  if (value === undefined) return undefined;
  return BigInt(value);
}

function toChainNumber(value: Quantity): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  return value.startsWith("0x") || value.startsWith("0X") ? Number.parseInt(value, 16) : Number(value);
}

function toViemTxType(type: number | string | undefined): TxTypeName | undefined {
  if (type === undefined) return undefined;
  if (type === "legacy" || type === "eip2930" || type === "eip1559" || type === "eip4844" || type === "eip7702") return type;
  const value = typeof type === "number" ? type : Number.parseInt(type, type.startsWith("0x") ? 16 : 10);
  switch (value) {
    case 0:
      return "legacy";
    case 1:
      return "eip2930";
    case 2:
      return "eip1559";
    case 3:
      return "eip4844";
    case 4:
      return "eip7702";
    default:
      throw rpcError("transaction type is not supported", -32602);
  }
}

function isEvmChain(chain: CustomChainConfig): boolean {
  return chain.chainNamespace === CHAIN_NAMESPACES.EIP155;
}

export function toViemChain(chain: CustomChainConfig): Chain {
  return defineChain({
    id: Number.parseInt(chain.chainId, 16),
    name: chain.displayName,
    nativeCurrency: {
      name: chain.tickerName,
      symbol: chain.ticker,
      decimals: chain.decimals ?? 18,
    },
    rpcUrls: {
      default: { http: [chain.rpcTarget] },
    },
    blockExplorers: chain.blockExplorerUrl
      ? {
          default: {
            name: "explorer",
            url: chain.blockExplorerUrl,
          },
        }
      : undefined,
  });
}

function sameChainId(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function toMessage(data: unknown): string | { raw: Hex } {
  if (typeof data !== "string") throw rpcError("message must be a string", -32602);
  if (data.startsWith("0x")) return { raw: data as Hex };
  return data;
}

function assertSignerAddress(address: unknown, signer: Address): void {
  if (typeof address !== "string" || !isAddressEqual(address as Address, signer)) {
    throw rpcError("account does not match the signer", 4100);
  }
}

/**
 * EIP-1193 provider backed by a local viem account.
 * Signing stays on the signer. Read calls go to the chain RPC.
 */
export class EvmSignerProvider extends SafeEventEmitter<EvmProviderEvents> implements IProvider {
  readonly signer: LocalAccount;

  private chain: CustomChainConfig;

  private readonly chains: CustomChainConfig[];

  private readonly keyExportEnabled: boolean;

  private readonly privateKey: Hex;

  private publicClient: PublicClient;

  private walletClient: WalletClient;

  private constructor(options: EvmSignerProviderOptions, signer: LocalAccount, privateKey: Hex) {
    super();
    this.signer = signer;
    this.privateKey = privateKey;
    this.chain = options.currentChain;
    // Switch targets stay on EIP-155. A Solana chain can reuse the same hex id.
    this.chains = options.chains.filter(isEvmChain);
    this.keyExportEnabled = options.keyExportEnabled ?? false;
    const clients = this.createClients(options.currentChain);
    this.publicClient = clients.publicClient;
    this.walletClient = clients.walletClient;
  }

  get chainId(): string {
    return this.chain.chainId;
  }

  static create(options: EvmSignerProviderOptions): EvmSignerProvider {
    const privateKey = toPrivateKey(options.privateKey);
    const signer = privateKeyToAccount(privateKey);
    return new EvmSignerProvider(options, signer, privateKey);
  }

  async request<T, U>(args: RequestArguments<T>): Promise<Maybe<U>> {
    const method = args.method;
    const params = Array.isArray(args.params) ? args.params : [];
    if (SIGNING_METHODS.has(method)) {
      return (await this.handleSigningMethod(method, params)) as Maybe<U>;
    }
    return this.publicClient.request({ method, params } as never) as Promise<Maybe<U>>;
  }

  send<T, U>(req: JRPCRequest<T>, callback: SendCallBack<JRPCResponse<U>>): void {
    this.request(req)
      .then((result) => callback(null, { id: req.id, jsonrpc: "2.0", result } as JRPCResponse<U>))
      .catch((error: Error) => callback(error, null as unknown as JRPCResponse<U>));
  }

  sendAsync<T, U>(req: JRPCRequest<T>, callback: SendCallBack<JRPCResponse<U>>): void;
  sendAsync<T, U>(req: JRPCRequest<T>): Promise<JRPCResponse<U>>;
  sendAsync<T, U>(req: JRPCRequest<T>, callback?: SendCallBack<JRPCResponse<U>>): void | Promise<JRPCResponse<U>> {
    if (callback) {
      this.send(req, callback);
      return undefined;
    }
    return this.request(req).then((result) => ({ id: req.id, jsonrpc: "2.0", result }) as JRPCResponse<U>);
  }

  removeListener<E extends keyof EvmProviderEvents>(event: E, listener: EvmProviderEvents[E]): this {
    this.off(event, listener);
    return this;
  }

  private createClients(chain: CustomChainConfig): { publicClient: PublicClient; walletClient: WalletClient } {
    const viemChain = toViemChain(chain);
    return {
      publicClient: createPublicClient({ chain: viemChain, transport: http(chain.rpcTarget) }),
      walletClient: createWalletClient({
        account: this.signer,
        chain: viemChain,
        transport: http(chain.rpcTarget),
      }),
    };
  }

  private async handleSigningMethod(method: string, params: unknown[]): Promise<unknown> {
    switch (method) {
      case "eth_accounts":
      case "eth_requestAccounts":
        return [this.signer.address];
      case "eth_chainId":
        return this.chain.chainId;
      case "eth_public_key":
      case "public_key":
        return this.signer.publicKey;
      case "eth_private_key":
      case "private_key":
        if (!this.keyExportEnabled) throw rpcError("private key export is disabled", 4200);
        return this.privateKey;
      case "personal_sign":
        return this.personalSign(params);
      case "eth_sign":
        return this.ethSign(params);
      case "eth_signTypedData_v4":
        return this.signTypedData(params);
      case "eth_sendTransaction":
        return this.sendTransaction(params[0]);
      case "eth_signTransaction":
        return this.signTransaction(params[0]);
      case "wallet_switchEthereumChain":
        return this.switchChain(params[0]);
      case "wallet_addEthereumChain":
        return this.addChain(params[0]);
      default:
        throw rpcError(`method ${method} is not supported`, 4200);
    }
  }

  private async personalSign(params: unknown[]): Promise<Hex> {
    const message = params[0];
    const address = params[1];
    if (address !== undefined) assertSignerAddress(address, this.signer.address);
    return this.signer.signMessage({ message: toMessage(message) });
  }

  private async ethSign(params: unknown[]): Promise<Hex> {
    const address = params[0];
    const hash = params[1];
    assertSignerAddress(address, this.signer.address);
    if (typeof hash !== "string" || !hash.startsWith("0x")) throw rpcError("eth_sign data must be hex", -32602);
    if (!this.signer.sign) throw rpcError("hash signing is not available", 4200);
    return this.signer.sign({ hash: hash as Hex });
  }

  private async signTypedData(params: unknown[]): Promise<Hex> {
    const address = params[0];
    const payload = params[1];
    assertSignerAddress(address, this.signer.address);
    const parsed = typeof payload === "string" ? (JSON.parse(payload) as Record<string, unknown>) : (payload as Record<string, unknown>);
    const types = { ...(parsed.types as Record<string, unknown>) };
    delete types.EIP712Domain;
    return this.signer.signTypedData({
      domain: parsed.domain,
      types,
      primaryType: parsed.primaryType,
      message: parsed.message,
    } as never);
  }

  private txParams(tx: TxRequest): Record<string, unknown> {
    const activeChainId = Number.parseInt(this.chain.chainId, 16);
    if (tx.chainId !== undefined && toChainNumber(tx.chainId) !== activeChainId) {
      throw rpcError("transaction chainId does not match the active chain", -32602);
    }
    if (tx.blobs && !tx.blobVersionedHashes) {
      throw rpcError("blob transactions require blobVersionedHashes", -32602);
    }
    const fields: Record<string, unknown> = {
      chainId: activeChainId,
    };
    const data = tx.data ?? tx.input;
    if (data) fields.data = data;
    if (tx.to) fields.to = tx.to;
    if (tx.value !== undefined) fields.value = asBigInt(tx.value);
    const gas = asBigInt(tx.gas ?? tx.gasLimit);
    if (gas !== undefined) fields.gas = gas;
    if (tx.nonce !== undefined) fields.nonce = Number(tx.nonce);
    if (tx.maxFeePerGas !== undefined) fields.maxFeePerGas = asBigInt(tx.maxFeePerGas);
    if (tx.maxPriorityFeePerGas !== undefined) fields.maxPriorityFeePerGas = asBigInt(tx.maxPriorityFeePerGas);
    if (tx.maxFeePerBlobGas !== undefined) fields.maxFeePerBlobGas = asBigInt(tx.maxFeePerBlobGas);
    if (tx.gasPrice !== undefined && tx.maxFeePerGas === undefined) fields.gasPrice = asBigInt(tx.gasPrice);
    if (tx.accessList) fields.accessList = tx.accessList;
    if (tx.authorizationList) fields.authorizationList = tx.authorizationList;
    if (tx.blobVersionedHashes) fields.blobVersionedHashes = tx.blobVersionedHashes;
    if (tx.sidecars) fields.sidecars = tx.sidecars;
    const type = toViemTxType(tx.type);
    if (type) fields.type = type;
    return fields;
  }

  private async sendTransaction(raw: unknown): Promise<Hex> {
    const tx = this.readTx(raw);
    return this.walletClient.sendTransaction({
      account: this.signer,
      chain: toViemChain(this.chain),
      ...this.txParams(tx),
    } as never);
  }

  private async signTransaction(raw: unknown): Promise<Hex> {
    const tx = this.readTx(raw);
    const request = this.txParams(tx);
    // viem serializes a missing nonce, gas, or fee as zero. Fill those from the chain first.
    const prepared = await this.walletClient.prepareTransactionRequest({
      account: this.signer,
      ...request,
    } as never);
    return this.signer.signTransaction(prepared as TransactionSerializable);
  }

  private readTx(raw: unknown): TxRequest {
    if (!raw || typeof raw !== "object") throw rpcError("transaction is required", -32602);
    const tx = raw as TxRequest;
    if (tx.from) assertSignerAddress(tx.from, this.signer.address);
    return tx;
  }

  private switchChain(raw: unknown): null {
    const chainId = this.readChainId(raw);
    if (sameChainId(this.chain.chainId, chainId)) return null;
    const next = this.chains.find((chain) => sameChainId(chain.chainId, chainId));
    if (!next) throw rpcError(`chain ${chainId} is not configured`, 4902);
    this.useChain(next);
    return null;
  }

  private addChain(raw: unknown): null {
    if (!raw || typeof raw !== "object") throw rpcError("chain params are required", -32602);
    const params = raw as {
      blockExplorerUrls?: string[];
      chainId?: string;
      chainName?: string;
      nativeCurrency?: { decimals?: number; name?: string; symbol?: string };
      rpcUrls?: string[];
    };
    if (!params.chainId) throw rpcError("chainId is required", -32602);
    if (!params.rpcUrls?.length) throw rpcError("rpcUrls are required", -32602);
    const existing = this.chains.find((chain) => sameChainId(chain.chainId, params.chainId as string));
    if (!existing) {
      this.chains.push({
        chainNamespace: CHAIN_NAMESPACES.EIP155,
        chainId: params.chainId,
        rpcTarget: params.rpcUrls[0] as string,
        displayName: params.chainName || params.chainId,
        blockExplorerUrl: params.blockExplorerUrls?.[0] || "",
        ticker: params.nativeCurrency?.symbol || "ETH",
        tickerName: params.nativeCurrency?.name || "Ether",
        decimals: params.nativeCurrency?.decimals ?? 18,
        logo: "",
      });
    }
    return this.switchChain({ chainId: params.chainId });
  }

  private readChainId(raw: unknown): string {
    if (!raw || typeof raw !== "object" || typeof (raw as { chainId?: unknown }).chainId !== "string") {
      throw rpcError("chainId is required", -32602);
    }
    return (raw as { chainId: string }).chainId;
  }

  private useChain(chain: CustomChainConfig): void {
    this.chain = chain;
    const clients = this.createClients(chain);
    this.publicClient = clients.publicClient;
    this.walletClient = clients.walletClient;
    this.emit("chainChanged", chain.chainId);
  }
}

export function createEvmSignerProvider(options: EvmSignerProviderOptions): EvmSignerProvider {
  return EvmSignerProvider.create(options);
}
