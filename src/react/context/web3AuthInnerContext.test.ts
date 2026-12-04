import { createElement, useContext, useEffect } from "react";
import TestRenderer, { act } from "react-test-renderer";
import { describe, expect, it, vi } from "vite-plus/test";

const instances = vi.hoisted(() => [] as FakeWeb3Auth[]);

type FakeWeb3Auth = {
  connected: boolean;
  connection: unknown;
  emit: (event: string) => void;
};

vi.mock("react-native", () => ({ NativeModules: {}, Platform: { OS: "ios", Version: "18" } }));

vi.mock("../../Web3Auth", () => ({
  default: class {
    connected = true;

    connection: unknown = { chainNamespace: "eip155", provider: {}, signer: { id: "first" } };

    private listeners = new Map<string, Set<() => void>>();

    constructor() {
      instances.push(this as unknown as FakeWeb3Auth);
    }

    setAnalyticsProperties() {}

    async init() {}

    userInfo() {
      return {};
    }

    async getAccessToken() {
      return "token";
    }

    on(event: string, listener: () => void) {
      const set = this.listeners.get(event) ?? new Set();
      set.add(listener);
      this.listeners.set(event, set);
      return this;
    }

    removeListener(event: string, listener: () => void) {
      this.listeners.get(event)?.delete(listener);
      return this;
    }

    emit(event: string) {
      this.listeners.get(event)?.forEach((listener) => listener());
    }
  },
}));

import { Web3AuthInnerContext, Web3AuthInnerProvider } from "./web3AuthInnerContext";

function Probe({ onConnection }: { onConnection: (connection: unknown) => void }): null {
  const context = useContext(Web3AuthInnerContext);
  useEffect(() => {
    onConnection(context?.connection ?? null);
  }, [context?.connection, onConnection]);
  return null;
}

describe("Web3AuthInnerProvider", () => {
  it("updates connection on connectionUpdated", async () => {
    let latest: unknown = null;
    const config = { web3AuthOptions: { clientId: "client", redirectUrl: "app://redirect" } } as never;

    await act(async () => {
      TestRenderer.create(
        createElement(
          Web3AuthInnerProvider,
          { config, webBrowser: {} as never, storage: {} as never },
          createElement(Probe, { onConnection: (c) => (latest = c) })
        )
      );
    });
    expect(latest).toEqual({ chainNamespace: "eip155", provider: {}, signer: { id: "first" } });

    const web3Auth = instances.at(-1)!;
    const next = { chainNamespace: "eip155", provider: {}, signer: { id: "second" } };
    await act(async () => {
      web3Auth.connection = next;
      web3Auth.emit("connectionUpdated");
    });

    expect(latest).toBe(next);
  });
});
