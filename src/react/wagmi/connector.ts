import { ChainNotConfiguredError, ConnectorNotConnectedError, createConnector, type CreateConnectorFn, ProviderNotFoundError } from "@wagmi/core";
import { WEB3AUTH_CONNECTOR_ID } from "@web3auth/no-modal";
import { type Account, type Address, type Client, getAddress, isAddress, isAddressEqual, SwitchChainError, UserRejectedRequestError } from "viem";

import { log } from "../../base/loglevel";
import type { EvmSigner } from "../../types/interface";
import { DISCONNECT_ORIGIN, type DisconnectOrigin, WEB3AUTH_CONNECTOR_NAME, WEB3AUTH_CONNECTOR_TYPE } from "./constants";

export { WEB3AUTH_CONNECTOR_ID };
export type { DisconnectOrigin } from "./constants";

export type Web3AuthConnectorParams = {
  getSigner: () => EvmSigner | null | undefined;
  switchChain: (chainId: number) => Promise<void>;
  getDisconnectOrigin?: () => DisconnectOrigin;
  setDisconnectOrigin?: (origin: DisconnectOrigin) => void;
  onWagmiDisconnect?: () => Promise<void>;
};

function parseChainId(chainId: string | number): number {
  if (typeof chainId === "number") return chainId;
  return Number.parseInt(chainId, 16);
}

const SIGNER_ACTIONS = ["sendTransaction", "signMessage", "signTypedData", "writeContract", "sendCalls", "getCallsStatus"] as const;

/**
 * wagmi actions forward `account` as an address, and viem sends a request for an address account to the RPC node.
 * Map the signer's own address to its local or smart account, and keep that mapping when wagmi extends the client
 * (`getWalletClient` adds `walletActions`, which do not support smart accounts).
 */
function toWagmiClient(signer: EvmSigner): Client {
  const resolveAccount = (value: unknown) => {
    const address = typeof value === "string" ? value : (value as Account).type === "json-rpc" ? (value as Account).address : undefined;
    return signer.account && address && isAddress(address) && isAddressEqual(address, signer.account.address) ? signer.account : value;
  };
  const actions = Object.fromEntries(
    SIGNER_ACTIONS.map((name) => [
      name,
      (args: { account?: unknown }) =>
        (signer[name] as (args: unknown) => Promise<unknown>)(args.account ? { ...args, account: resolveAccount(args.account) } : args),
    ])
  );
  const bind = (client: Client): Client => {
    const bound = client.extend(() => actions);
    const { extend } = bound;
    return Object.assign(bound, { extend: (fn: Parameters<typeof extend>[0]) => bind(extend(fn)) });
  };
  return bind(signer as Client);
}

/** Reads the address and chain id that wagmi binds to. */
export function signerBinding(signer: EvmSigner): { address: Address; chainId: number } {
  const address = signer.account?.address;
  const chainId = signer.chain?.id;
  if (!address || !isAddress(address) || chainId === undefined) throw new ConnectorNotConnectedError();
  return { address: getAddress(address), chainId };
}

export function createWeb3AuthConnector(params: Web3AuthConnectorParams): CreateConnectorFn {
  const { getSigner, switchChain, getDisconnectOrigin, setDisconnectOrigin, onWagmiDisconnect } = params;

  const requireSigner = (): EvmSigner => {
    const signer = getSigner();
    if (!signer) throw new ConnectorNotConnectedError();
    return signer;
  };

  return createConnector((config) => ({
    id: WEB3AUTH_CONNECTOR_ID,
    name: WEB3AUTH_CONNECTOR_NAME,
    type: WEB3AUTH_CONNECTOR_TYPE,
    // The signer signs locally and has no EIP-1193 provider; wagmi actions use getClient.
    async getProvider() {
      throw new ProviderNotFoundError();
    },
    async getClient() {
      return toWagmiClient(requireSigner()) as never;
    },
    async getAccounts() {
      return [signerBinding(requireSigner()).address];
    },
    async getChainId() {
      return signerBinding(requireSigner()).chainId;
    },
    async isAuthorized() {
      try {
        const accounts = await this.getAccounts();
        return accounts.length > 0;
      } catch {
        return false;
      }
    },
    async connect({ withCapabilities } = {}) {
      // Existing Web3Auth sessions are already authorized; never prompt again.
      const { address, chainId } = signerBinding(requireSigner());
      return {
        accounts: (withCapabilities ? [{ address, capabilities: {} }] : [address]) as never,
        chainId,
      };
    },
    async disconnect() {
      const origin = getDisconnectOrigin?.() ?? null;
      if (origin === DISCONNECT_ORIGIN.WEB3AUTH) return;

      setDisconnectOrigin?.(DISCONNECT_ORIGIN.WAGMI);
      try {
        if (onWagmiDisconnect) await onWagmiDisconnect();
        queueMicrotask(() => {
          if (getDisconnectOrigin?.() === DISCONNECT_ORIGIN.WAGMI) setDisconnectOrigin?.(null);
        });
      } catch (error) {
        try {
          // Wagmi's disconnect action won't update its state on rejection.
          // Emit the disconnect while the origin still suppresses another logout.
          if (!getSigner()) this.onDisconnect();
        } finally {
          setDisconnectOrigin?.(null);
        }
        throw error;
      }
    },
    async switchChain({ chainId }) {
      const chain = config.chains.find((item) => item.id === chainId);
      if (!chain) throw new ChainNotConfiguredError();

      try {
        await switchChain(chainId);
        const binding = signerBinding(requireSigner());
        if (binding.chainId !== chainId) {
          throw new SwitchChainError(new Error(`Failed to switch to chain ${chainId}`));
        }
        config.emitter.emit("change", { accounts: [binding.address], chainId });
        return chain;
      } catch (error) {
        const err = error as { code?: number };
        if (err.code === UserRejectedRequestError.code) throw new UserRejectedRequestError(error as Error);
        if (error instanceof SwitchChainError) throw error;
        throw new SwitchChainError(error as Error);
      }
    },
    onAccountsChanged(accounts) {
      if (accounts.length === 0) {
        this.onDisconnect();
        return;
      }
      if (!accounts.every((account) => typeof account === "string" && isAddress(account))) {
        log.warn("onAccountsChanged::accountsChanged event received on non-EVM address");
        return;
      }
      config.emitter.emit("change", { accounts: accounts.map((account) => getAddress(account)) });
    },
    onChainChanged(chainId) {
      config.emitter.emit("change", { chainId: parseChainId(chainId) });
    },
    onDisconnect() {
      config.emitter.emit("disconnect");
    },
  }));
}
