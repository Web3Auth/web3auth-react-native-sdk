import { type Config, connect, type Connector, disconnect, getConnections, getConnectors, watchConnections } from "@wagmi/core";
import type { Address } from "viem";

import { log } from "../../base/loglevel";
import type { EvmSigner } from "../../types/interface";
import { signerBinding, WEB3AUTH_CONNECTOR_ID } from "./connector";
import { DISCONNECT_ORIGIN, type DisconnectOrigin } from "./constants";
import { awaitWagmiStorageHydration } from "./storage";

export type BridgeBinding = {
  address: Address | null;
  chainId: number | null;
};

const EMPTY_BINDING: BridgeBinding = { address: null, chainId: null };

export type DisconnectOriginRef = {
  current: DisconnectOrigin;
};

export function getWeb3AuthConnector(config: Config): Connector | undefined {
  return getConnectors(config).find((connector) => connector.id === WEB3AUTH_CONNECTOR_ID);
}

export type WagmiBridgeController = {
  getDisconnectOrigin: () => DisconnectOrigin;
  setDisconnectOrigin: (origin: DisconnectOrigin) => void;
  sync: (params: { shouldBind: boolean; signer: EvmSigner | null }) => Promise<void>;
  watchSpontaneousDisconnect: (onSpontaneousDisconnect: () => Promise<void>, getSigner: () => EvmSigner | null) => () => void;
  dispose: () => Promise<void>;
};

export function createWagmiBridgeController(config: Config, originRef?: DisconnectOriginRef): WagmiBridgeController {
  const disconnectOriginRef: DisconnectOriginRef = originRef ?? { current: null };
  let disposed = false;
  let generation = 0;
  let queue: Promise<void> = Promise.resolve();
  let lastBinding: BridgeBinding = EMPTY_BINDING;

  const enqueue = (task: (token: number) => Promise<void>): Promise<void> => {
    const token = ++generation;
    queue = queue
      .catch((): undefined => undefined)
      .then(async (): Promise<undefined> => {
        if (disposed || token !== generation) return undefined;
        await task(token);
        return undefined;
      });
    return queue;
  };

  return {
    getDisconnectOrigin: () => disconnectOriginRef.current,
    setDisconnectOrigin: (origin) => {
      disconnectOriginRef.current = origin;
    },
    sync: ({ shouldBind, signer }) =>
      enqueue(async (token) => {
        if (disposed || token !== generation) return;

        // Finish storage hydration before bind/disconnect so async RN storage
        // cannot install connector stubs mid-synchronization.
        await awaitWagmiStorageHydration(config);
        if (disposed || token !== generation) return;

        if (shouldBind && signer) {
          const connector = getWeb3AuthConnector(config);
          if (!connector) {
            log.error("Web3Auth wagmi connector was not registered on the config");
            return;
          }

          const binding = signerBinding(signer);
          const connections = getConnections(config);
          const existing = connections.find((connection) => connection.connector.id === WEB3AUTH_CONNECTOR_ID);

          if (existing && config.state.status === "connected") {
            // A chain switch rebuilds the signer in the same session; update wagmi in place.
            if (lastBinding.address !== binding.address || lastBinding.chainId !== binding.chainId) {
              lastBinding = binding;
              connector.emitter.emit("change", { accounts: [binding.address], chainId: binding.chainId });
            }
            return;
          }

          if (existing) {
            disconnectOriginRef.current = DISCONNECT_ORIGIN.WEB3AUTH;
            try {
              await disconnect(config, { connector: existing.connector });
            } finally {
              disconnectOriginRef.current = null;
            }
            if (disposed || token !== generation) return;
          }

          lastBinding = binding;
          await connect(config, { connector });
          // dispose() can run while connect is in-flight: wagmi status is still
          // "connecting" and there is no connection yet, so dispose may return
          // before disconnecting. If this sync was invalidated in the meantime,
          // roll back the connection so a disposed bridge does not stay connected.
          if (disposed || token !== generation) {
            const connectionsAfterConnect = getConnections(config);
            const connected = connectionsAfterConnect.find((connection) => connection.connector.id === WEB3AUTH_CONNECTOR_ID);
            if (connected) {
              disconnectOriginRef.current = DISCONNECT_ORIGIN.WEB3AUTH;
              try {
                await disconnect(config, { connector: connected.connector });
              } finally {
                disconnectOriginRef.current = null;
              }
            }
          }
          return;
        }

        lastBinding = EMPTY_BINDING;
        const connections = getConnections(config);
        const existing = connections.find((connection) => connection.connector.id === WEB3AUTH_CONNECTOR_ID);
        if (existing || config.state.status === "connected") {
          disconnectOriginRef.current = DISCONNECT_ORIGIN.WEB3AUTH;
          try {
            if (existing) {
              await disconnect(config, { connector: existing.connector });
            } else {
              await disconnect(config);
            }
          } finally {
            disconnectOriginRef.current = null;
          }
        }
      }),
    watchSpontaneousDisconnect: (onSpontaneousDisconnect, getSigner) => {
      return watchConnections(config, {
        onChange: (connections, previousConnections) => {
          if (disposed) return;
          // Connector-driven disconnects already handled logout (or intentionally skipped it).
          if (disconnectOriginRef.current) return;

          const hadWeb3Auth = previousConnections.some((connection) => connection.connector.id === WEB3AUTH_CONNECTOR_ID);
          const hasWeb3Auth = connections.some((connection) => connection.connector.id === WEB3AUTH_CONNECTOR_ID);
          if (!(hadWeb3Auth && !hasWeb3Auth)) return;

          // watchConnections does not await onChange; keep the logout work
          // inside a voided task so rejections never become unhandled.
          (async () => {
            disconnectOriginRef.current = DISCONNECT_ORIGIN.WAGMI;
            try {
              await onSpontaneousDisconnect();
            } catch (error) {
              // Wagmi already dropped the connection. Restore it only if the
              // SDK still has an EVM session, even if React hasn't rendered yet.
              log.error("Failed to log out Web3Auth after spontaneous wagmi disconnect", error);
              if (disposed || !getSigner()) return;
              const connector = getWeb3AuthConnector(config);
              if (!connector) return;
              try {
                await connect(config, { connector });
              } catch (reconnectError) {
                log.error("Failed to restore wagmi connection after spontaneous logout failure", reconnectError);
              }
            } finally {
              disconnectOriginRef.current = null;
            }
          })();
        },
      });
    },
    dispose: async () => {
      disposed = true;
      generation += 1;
      lastBinding = EMPTY_BINDING;

      // Let any in-flight sync finish before tearing down wagmi state.
      await queue.catch((): undefined => undefined);

      // Drop the wagmi connection without logging out Web3Auth, so the
      // detached config does not stay connected across remounts.
      const connections = getConnections(config);
      const existing = connections.find((connection) => connection.connector.id === WEB3AUTH_CONNECTOR_ID);
      const status = config.state.status;
      if (!existing && status !== "connected" && status !== "connecting") {
        disconnectOriginRef.current = null;
        return;
      }

      disconnectOriginRef.current = DISCONNECT_ORIGIN.WEB3AUTH;
      try {
        if (existing) {
          await disconnect(config, { connector: existing.connector });
        } else {
          await disconnect(config);
        }
      } catch (error) {
        log.error("Failed to disconnect wagmi on bridge dispose", error);
      } finally {
        if (disconnectOriginRef.current === DISCONNECT_ORIGIN.WEB3AUTH) {
          disconnectOriginRef.current = null;
        }
      }
    },
  };
}
