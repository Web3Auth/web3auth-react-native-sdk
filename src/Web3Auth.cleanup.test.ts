import { encryptData, hexToBytes } from "@toruslabs/metadata-helpers";
import { AuthSessionManager, STORAGE_KEYS, StorageManager } from "@toruslabs/session-manager";
import { AUTH_CONNECTION, BUILD_ENV, WEB3AUTH_NETWORK } from "@web3auth/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CLEANUP_STORAGE_KEYS, deriveStorageNamespace, SESSION_STORAGE_KEYS } from "./session/storageScope";
import type { AuthUserInfo, SdkLoginParams } from "./types/interface";
import Web3Auth from "./Web3Auth";

const doubles = vi.hoisted(() => ({
  buildWallet: vi.fn(),
  retrieveShares: vi.fn(),
}));

vi.mock("@web3auth/no-modal", () => ({
  SMART_ACCOUNT_WALLET_SCOPE: { ALL: "all" },
  getCaipChainId: (chain: { chainNamespace: string; chainId: string }) => `${chain.chainNamespace}:${chain.chainId}`,
}));
vi.mock("@toruslabs/fetch-node-details", () => ({
  NodeDetailManager: class {
    async getNodeDetails(): Promise<{ torusNodeEndpoints: string[]; torusNodePub: unknown[]; torusIndexes: number[] }> {
      return { torusNodeEndpoints: [], torusNodePub: [], torusIndexes: [] };
    }
  },
}));
vi.mock("@toruslabs/torus.js", () => ({
  Torus: class {
    retrieveShares = doubles.retrieveShares;
  },
}));
vi.mock("./wallets", () => ({ buildWallet: doubles.buildWallet }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("react-native-url-polyfill", () => ({ URL, URLSearchParams }));
vi.mock("./utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils")>()),
  fetchProjectConfig: async (): Promise<{ chains: never[]; whitelist: { signed_urls: Record<string, string> } }> => ({
    chains: [],
    whitelist: { signed_urls: {} },
  }),
}));

const clientId = "cleanup-test-project";
const redirectUrl = "cleanup-test://callback";
const sessionKey = "test_session";
const hosted = (authConnectionId = "individual"): SdkLoginParams => ({ authConnection: AUTH_CONNECTION.CUSTOM, authConnectionId });
const sfa: SdkLoginParams = {
  ...hosted(),
  idToken: `e30.${Buffer.from(JSON.stringify({ user_id: "mock-user" })).toString("base64url")}.stub`,
};
const sessionId: `0x${string}` = `0x${"12".repeat(32)}`;
const sessionKeyAlias = (key: string) => `${sessionKey}:${key}`;
const nativeKey = (key: string, project = clientId) => {
  const namespace = deriveStorageNamespace({
    redirectUrl,
    clientId: project,
    network: WEB3AUTH_NETWORK.SAPPHIRE_MAINNET,
    buildEnv: BUILD_ENV.TESTING,
    sessionScope: sessionKey,
  });
  return `${namespace}:${key}`.replace(/[^A-Za-z0-9._-]/g, "_");
};

const cleanupKey = (key: string) => `cleanup_${nativeKey(key)}`;
const removalError = () => new Error("An error occured while removing value");
const wallet = () => ({ chainNamespace: "eip155", provider: {}, signer: {} });

function deferred() {
  let done!: () => void;
  const promise = new Promise<void>((resolve) => {
    done = resolve;
  });
  return { promise, resolve: done };
}

function fixture(verifier = "individual") {
  const sentinels = new Map([
    [nativeKey(sessionKeyAlias(STORAGE_KEYS.SESSION_ID), "other-project"), "other-project-value"],
    ["sfa_storage_is_sfa", "legacy-value"],
    ["host-secret", "host-value"],
  ]);
  const values = new Map(sentinels);
  const eraseFailures = new Set<string>();
  const readFailures = new Set<string>();
  const delays = new Map<string, Promise<void>>();
  const writeFailures = new Set<string>();
  const writeDelays = new Map<string, Promise<void>>();
  const writing = vi.fn();
  const removing = vi.fn();
  const missing = vi.fn();
  const native = {
    getItem: async (key: string) => {
      if (readFailures.has(key)) throw new Error("Native read unavailable");
      return values.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => {
      writing(key);
      if (writeFailures.has(key)) throw new Error("Native write unavailable");
      await writeDelays.get(key);
      values.set(key, value);
    },
    removeItem: async (key: string) => {
      removing(key);
      await delays.get(key);
      if (eraseFailures.has(key)) throw removalError();
      if (!values.delete(key)) {
        missing(key);
        throw removalError();
      }
    },
    clear: async () => {
      throw new Error("Unexpected global clear");
    },
  };
  const browser = {
    openAuthSessionAsync: vi.fn(async (_url: string) => ({
      type: "success" as const,
      url: `${redirectUrl}#sessionId=${sessionId}&accessToken=mock-access&refreshToken=mock-refresh&idToken=mock-id`,
    })),
  };
  const newSdk = (accessTokenProvider?: () => Promise<string>) =>
    new Web3Auth(browser, native, {
      clientId,
      redirectUrl,
      sessionKey,
      network: WEB3AUTH_NETWORK.SAPPHIRE_MAINNET,
      buildEnv: BUILD_ENV.TESTING,
      disableAnalytics: true,
      accessTokenProvider,
      citadelServerUrl: "https://citadel.invalid",
      storageServerUrl: "https://session-service.invalid",
      accountAbstractionConfig: null,
      authConnectionConfig: [{ authConnectionId: verifier, authConnection: AUTH_CONNECTION.CUSTOM }],
      chains: ["0x1", "0x2"].map((chainId) => ({
        chainId,
        chainNamespace: "eip155",
        rpcTarget: "https://rpc.invalid",
        blockExplorerUrl: "https://explorer.invalid",
        logo: "",
        tickerName: "Ether",
        ticker: "ETH",
        displayName: "Test chain",
      })),
    });

  return { newSdk, browser, values, sentinels, eraseFailures, readFailures, delays, writeFailures, writeDelays, writing, removing, missing };
}

function mockHostedUser(groupedAuthConnectionId = "", isMfaEnabled = false) {
  vi.spyOn(AuthSessionManager.prototype, "authorize").mockResolvedValue({
    privKey: "mock-key",
    userInfo: {
      authConnection: AUTH_CONNECTION.CUSTOM,
      authConnectionId: "individual",
      groupedAuthConnectionId,
      isMfaEnabled,
      dappShare: "mock-share",
    } as AuthUserInfo,
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network call")));
  doubles.buildWallet.mockReset().mockImplementation(async () => wallet());
  doubles.retrieveShares.mockReset().mockResolvedValue({ oAuthKeyData: { privKey: "mock-sfa-key" }, sessionData: { sessionTokenData: [] } });
  mockHostedUser();
  // Keep the installed manager's actual fail-fast removal implementation.
  vi.spyOn(AuthSessionManager.prototype, "logout").mockImplementation(function (this: AuthSessionManager<unknown>) {
    return this.clearSessionData();
  });
  vi.spyOn(StorageManager.prototype, "createSession").mockResolvedValue(sessionId);
  vi.spyOn(StorageManager.prototype, "authorizeSession").mockRejectedValue(new Error("No mocked restore"));
  vi.spyOn(StorageManager.prototype, "invalidateSession").mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("attributed remote session cleanup", () => {
  function useRealCitadelLogout() {
    vi.mocked(AuthSessionManager.prototype.logout).mockRestore();
    return vi.mocked(fetch);
  }

  function seedCitadel(values: Map<string, string>) {
    values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.SESSION_ID)), sessionId);
    values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.ACCESS_TOKEN)), "stored-access");
    values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.REFRESH_TOKEN)), "stored-refresh");
  }

  it.each(["session_cleanup_pending", "session_share_owner"])(
    "restores an upgraded session without touching the historical %s share",
    async (alias) => {
      const { newSdk, values } = fixture(alias);
      seedCitadel(values);
      values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), clientId);
      values.set(nativeKey(alias), "historical-share");
      const before = new Map(values);
      const sdk = newSdk();

      await sdk.init();

      expect(sdk.connected).toBe(true);
      expect(sdk.accessToken).toBe("stored-access");
      expect(values).toEqual(before);
    }
  );

  it.each(["true", "false"])("attempts both backends with persisted SFA flag %s, despite remote failures", async (flag) => {
    const http = useRealCitadelLogout();
    vi.mocked(StorageManager.prototype.invalidateSession).mockRestore();
    const callback = vi.fn(async () => "callback-access");
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk(callback);
    await sdk.init(); // No session and no SFA manager at initialization.
    values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), clientId);
    values.set(nativeKey(SESSION_STORAGE_KEYS.IS_SFA), flag);
    values.set(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID), sessionId.slice(2));
    seedCitadel(values);
    const sfaStorageKey = new StorageManager({ sessionId, sessionServerBaseUrl: "https://session-service.invalid" }).serverHandlerStorageKey;

    await expect(sdk.logout()).resolves.toBeUndefined();
    expect(callback).not.toHaveBeenCalled();
    expect(http).toHaveBeenCalledTimes(2);
    expect(http).toHaveBeenCalledWith("https://session-service.invalid/v2/store/set", expect.objectContaining({ body: expect.any(String) }));
    const sfaRequest = http.mock.calls.find(([url]) => url === "https://session-service.invalid/v2/store/set");
    expect(JSON.parse(sfaRequest![1]!.body as string)).toMatchObject({ key: sfaStorageKey, namespace: "sfa", timeout: 1 });
    expect(http).toHaveBeenCalledWith(
      "https://citadel.invalid/v1/auth/logout",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer stored-access" }),
        body: '{"refresh_token":"stored-refresh"}',
      })
    );
    expect(values).toEqual(sentinels);
  });

  it.each([undefined, "not-hex", "12"])("does not revoke on an absent/malformed SFA handle %s or Citadel ID alone", async (handle) => {
    const http = useRealCitadelLogout();
    const callback = vi.fn(async () => "callback-access");
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk(callback);
    await sdk.init();
    values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), clientId);
    if (handle !== undefined) values.set(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID), handle);
    values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.SESSION_ID)), sessionId);
    values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.ID_TOKEN)), "stored-id");

    await sdk.logout();
    expect(StorageManager.prototype.invalidateSession).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(values).toEqual(sentinels);
  });

  it.each([undefined, "other-project"])("clears a residual mixed namespace locally with binding %s", async (binding) => {
    const http = useRealCitadelLogout();
    const callback = vi.fn(async () => "callback-access");
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk(callback);
    await sdk.init();
    if (binding !== undefined) values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), binding);
    values.set(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID), sessionId);
    seedCitadel(values);

    await sdk.logout();
    expect(StorageManager.prototype.invalidateSession).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(values).toEqual(sentinels);
  });

  it.each([undefined, "other-project"])("does not revoke after SFA returns binding %s", async (web3AuthClientId) => {
    const http = useRealCitadelLogout();
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(sfa);
    seedCitadel(values);
    const data = { privKey: "stub", web3AuthClientId };
    vi.mocked(StorageManager.prototype.authorizeSession).mockResolvedValueOnce(data);

    await expect(sdk.refreshSession()).rejects.toThrow(/not logged in/i);
    expect(StorageManager.prototype.invalidateSession).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(sdk.connection).toBeNull();
    expect(values).toEqual(sentinels);
  });

  it("restores a normally bound Citadel session with the installed manager", async () => {
    vi.mocked(AuthSessionManager.prototype.authorize).mockRestore();
    const sessionData = await encryptData(hexToBytes(sessionId), { privKey: "stub", web3AuthClientId: clientId });
    const http = useRealCitadelLogout().mockResolvedValueOnce(
      Response.json({ access_token: "refreshed-access", refresh_token: "refreshed-refresh", session_data: sessionData })
    );
    const { newSdk, values } = fixture();
    seedCitadel(values);
    values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), clientId);
    const sdk = newSdk();

    await sdk.init();
    expect(sdk.connection).toBeTruthy();
    expect(sdk.accessToken).toBe("refreshed-access");
    expect(http).toHaveBeenCalledExactlyOnceWith("https://citadel.invalid/v1/auth/session", expect.anything());
  });

  it("restores a normally bound SFA session", async () => {
    const http = useRealCitadelLogout();
    const { newSdk, values } = fixture();
    values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), clientId);
    values.set(nativeKey(SESSION_STORAGE_KEYS.IS_SFA), "true");
    values.set(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID), sessionId);
    const data = { privKey: "stub", web3AuthClientId: clientId };
    vi.mocked(StorageManager.prototype.authorizeSession).mockResolvedValueOnce(data);
    const sdk = newSdk();
    const connected = vi.fn();
    sdk.on("connected", connected);

    await sdk.init();
    expect(sdk.connection).toBeTruthy();
    expect(connected).toHaveBeenCalledOnce();
    expect(http).not.toHaveBeenCalled();
    expect(StorageManager.prototype.invalidateSession).not.toHaveBeenCalled();
  });

  it("does not invoke Citadel or the callback for SFA-only logout", async () => {
    const http = useRealCitadelLogout();
    const callback = vi.fn(async () => "callback-access");
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk(callback);
    await sdk.init();
    await sdk.connectTo(sfa);
    await sdk.logout();
    expect(StorageManager.prototype.invalidateSession).toHaveBeenCalledOnce();
    expect(http).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(values).toEqual(sentinels);
  });

  it.each([undefined, "other-project", "unreadable", "returned"])("fails closed on %s binding during refresh", async (binding) => {
    const http = useRealCitadelLogout();
    const callback = vi.fn(async () => "callback-access");
    const { newSdk, values, sentinels, eraseFailures, readFailures } = fixture();
    const sdk = newSdk(callback);
    await sdk.init();
    await sdk.connectTo(hosted());
    callback.mockClear();
    const bindingKey = nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID);
    if (binding === "returned") {
      vi.mocked(AuthSessionManager.prototype.authorize).mockResolvedValueOnce({ privKey: "stub", web3AuthClientId: "other-project" });
    } else if (binding === "unreadable") {
      readFailures.add(bindingKey);
    } else if (binding === undefined) {
      values.delete(bindingKey);
    } else {
      values.set(bindingKey, binding);
    }
    const accessKey = nativeKey(sessionKeyAlias(STORAGE_KEYS.ACCESS_TOKEN));
    eraseFailures.add(accessKey);
    await expect(sdk.refreshSession()).rejects.toThrow(/removing value/i);
    expect(callback).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(sdk.connection).toBeNull();
    eraseFailures.clear();
    readFailures.clear();
    await sdk.logout();
    expect(http).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(values).toEqual(sentinels);
  });

  it("does not revoke on a refresh retry after a failed unbound cleanup", async () => {
    const http = useRealCitadelLogout();
    const { newSdk, values, sentinels, eraseFailures } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    vi.mocked(AuthSessionManager.prototype.authorize).mockResolvedValueOnce({ privKey: "stub", web3AuthClientId: "other-project" });
    eraseFailures.add(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID));
    eraseFailures.add(nativeKey(sessionKeyAlias(STORAGE_KEYS.ACCESS_TOKEN)));
    await expect(sdk.refreshSession()).rejects.toThrow(/removing value/i);
    eraseFailures.clear();

    await expect(sdk.refreshSession()).rejects.toThrow(/not logged in/i);
    expect(http).not.toHaveBeenCalled();
    expect(values).toEqual(sentinels);
  });

  it("keeps scoped logout evidence when failed Citadel authorize clears its tokens", async () => {
    const http = useRealCitadelLogout();
    const callback = vi.fn(async () => "callback-access");
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk(callback);
    await sdk.init();
    await sdk.connectTo(hosted());
    values.set(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID), sessionId);
    callback.mockClear();
    vi.mocked(AuthSessionManager.prototype.authorize).mockRestore();

    await expect(sdk.refreshSession()).rejects.toThrow(/not logged in/i);
    expect(http).toHaveBeenCalledTimes(2);
    expect(http).toHaveBeenLastCalledWith(
      "https://citadel.invalid/v1/auth/logout",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer mock-access" }),
        body: '{"refresh_token":"mock-refresh"}',
      })
    );
    expect(callback).toHaveBeenCalledTimes(2); // authorize and refresh, never logout
    expect(StorageManager.prototype.invalidateSession).toHaveBeenCalledOnce();
    expect(sdk.connection).toBeNull();
    expect(values).toEqual(sentinels);
  });

  it("does not invoke Citadel on expired SFA-only refresh", async () => {
    const http = useRealCitadelLogout();
    const callback = vi.fn(async () => "callback-access");
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk(callback);
    await sdk.init();
    await sdk.connectTo(sfa);
    await expect(sdk.refreshSession()).rejects.toThrow(/not logged in/i);
    expect(http).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(sdk.connection).toBeNull();
    expect(values).toEqual(sentinels);
  });

  it("uses stored credentials instead of the callback for an active hosted mixed namespace", async () => {
    const http = useRealCitadelLogout();
    const callback = vi.fn(async () => "callback-access");
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk(callback);
    await sdk.init();
    await sdk.connectTo(hosted());
    callback.mockClear();
    values.set(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID), sessionId);

    await sdk.logout();
    expect(StorageManager.prototype.invalidateSession).toHaveBeenCalledOnce();
    expect(callback).not.toHaveBeenCalled();
    expect(http).toHaveBeenCalledExactlyOnceWith(
      "https://citadel.invalid/v1/auth/logout",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer mock-access" }) })
    );
    expect(values).toEqual(sentinels);
  });

  it("erases rotated tokens without publishing a wallet when logout interrupts startup restore", async () => {
    const { newSdk, values, sentinels } = fixture();
    const previous = newSdk();
    await previous.init();
    await previous.connectTo(hosted());
    const sdk = newSdk();
    const connected = vi.fn();
    sdk.on("connected", connected);
    const started = deferred();
    const release = deferred();
    vi.mocked(AuthSessionManager.prototype.authorize).mockImplementationOnce(async function (this: AuthSessionManager) {
      started.resolve();
      await release.promise;
      await this.setTokens({ sessionId, accessToken: "rotated-access", refreshToken: "rotated-refresh", idToken: "rotated-id" });
      return { privKey: "mock-key" };
    });
    const init = sdk.init();
    await started.promise;
    const logout = sdk.logout();
    await new Promise<void>((resolve) => setImmediate(resolve));
    release.resolve();
    await Promise.all([init, logout]);
    expect(values).toEqual(sentinels);
    expect(sdk.connected).toBe(false);
    expect(sdk.connection).toBeNull();
    expect(connected).not.toHaveBeenCalled();
  });

  it("does not erase a restorable session when startup cannot read a token", async () => {
    const { newSdk, values } = fixture();
    const previous = newSdk();
    await previous.init();
    await previous.connectTo(hosted());
    const stored = new Map(values);
    vi.spyOn(AuthSessionManager.prototype, "getIdToken").mockRejectedValueOnce(new Error("Token read failed"));
    await expect(newSdk().init()).rejects.toThrow("Token read failed");
    expect(values).toEqual(stored);
  });

  it("keeps the active session when refresh cannot read a token", async () => {
    const { newSdk, values } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    const stored = new Map(values);
    const error = new Error("Token read failed");
    vi.spyOn(AuthSessionManager.prototype, "getIdToken").mockRejectedValueOnce(error);
    await expect(sdk.refreshSession()).rejects.toBe(error);
    expect(values).toEqual(stored);
    expect(sdk.connected).toBe(true);
    await sdk.refreshSession();
  });

  it.each([false, true])("does not publish a startup wallet if logout starts during wallet setup (erase fails: %s)", async (eraseFails) => {
    const { newSdk, values, eraseFailures } = fixture();
    const previous = newSdk();
    await previous.init();
    await previous.connectTo(hosted());
    const sdk = newSdk();
    const connected = vi.fn();
    sdk.on("connected", connected);
    const disconnected = vi.fn();
    sdk.on("disconnected", disconnected);
    const started = deferred();
    const release = deferred();
    doubles.buildWallet.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return wallet();
    });
    const init = sdk.init();
    await started.promise;
    expect(sdk.connected).toBe(false);
    const failedKey = nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID);
    if (eraseFails) eraseFailures.add(failedKey);
    const logout = sdk.logout();
    release.resolve();
    await Promise.all([init, eraseFails ? expect(logout).rejects.toThrow(/removing value/i) : logout]);
    expect(sdk.connection).toBeNull();
    expect(connected).not.toHaveBeenCalled();
    expect(disconnected).not.toHaveBeenCalled();
    if (eraseFails) {
      expect(values.has(failedKey)).toBe(true);
      await expect(sdk.connectTo(hosted())).rejects.toThrow(/removing value/i);
      eraseFailures.delete(failedKey);
      await sdk.connectTo(hosted());
      expect(sdk.connected).toBe(true);
    }
  });

  it.each([false, true])("waits for active Citadel refresh before cleanup (returned mismatch: %s)", async (mismatch) => {
    const http = useRealCitadelLogout();
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    if (!mismatch) values.set(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID), sessionId);
    const releaseRefresh = deferred();
    http.mockImplementation(async (url) => {
      if (String(url).endsWith("/v1/auth/session")) {
        await releaseRefresh.promise;
        return Response.json({ access_token: "refreshed-access", refresh_token: "refreshed-refresh" });
      }
      throw new Error("Stubbed logout outage");
    });
    vi.mocked(AuthSessionManager.prototype.authorize).mockImplementationOnce(async function (this: AuthSessionManager) {
      await this.ensureRefresh();
      return { privKey: "stub", web3AuthClientId: mismatch ? "other-project" : clientId };
    });
    const refresh = sdk.refreshSession().catch((error: unknown) => error);
    await vi.waitFor(() => expect(http).toHaveBeenCalledOnce());
    const logout = sdk.logout();
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(http).toHaveBeenCalledOnce();
      expect(sdk.connected).toBe(true);
    } finally {
      releaseRefresh.resolve();
      await Promise.all([refresh, logout]);
    }
    if (mismatch) {
      expect(http).toHaveBeenCalledOnce();
      expect(StorageManager.prototype.invalidateSession).not.toHaveBeenCalled();
    } else {
      expect(http).toHaveBeenLastCalledWith(
        "https://citadel.invalid/v1/auth/logout",
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer refreshed-access" }) })
      );
      expect(StorageManager.prototype.invalidateSession).toHaveBeenCalledOnce();
    }
    expect(sdk.connection).toBeNull();
    expect(sdk.accessToken).toBeNull();
    expect(values).toEqual(sentinels);
  });

  it("does not use cached or callback tokens when a hosted credential cannot be read", async () => {
    const http = useRealCitadelLogout();
    const callback = vi.fn(async () => "callback-access");
    const { newSdk, values, sentinels, readFailures } = fixture();
    const sdk = newSdk(callback);
    await sdk.init();
    await sdk.connectTo(hosted());
    callback.mockClear();
    readFailures.add(nativeKey(sessionKeyAlias(STORAGE_KEYS.ACCESS_TOKEN)));

    await sdk.logout();
    expect(callback).not.toHaveBeenCalled();
    expect(http).toHaveBeenCalledExactlyOnceWith(
      "https://citadel.invalid/v1/auth/logout",
      expect.objectContaining({ headers: { "Content-Type": "application/json" }, body: '{"refresh_token":"mock-refresh"}' })
    );
    expect(values).toEqual(sentinels);
  });

  it("keeps active hosted callback logout support", async () => {
    const http = useRealCitadelLogout();
    const callback = vi.fn(async () => "callback-access");
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk(callback);
    await sdk.init();
    await sdk.connectTo(hosted());
    values.delete(nativeKey(sessionKeyAlias(STORAGE_KEYS.ACCESS_TOKEN)));
    values.delete(nativeKey(sessionKeyAlias(STORAGE_KEYS.REFRESH_TOKEN)));
    callback.mockClear();
    await sdk.logout();
    expect(callback).toHaveBeenCalledOnce();
    expect(http).toHaveBeenCalledExactlyOnceWith(
      "https://citadel.invalid/v1/auth/logout",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer callback-access" }) })
    );
    expect(values).toEqual(sentinels);
  });

  it.each(["sfa", "citadel"])("clears a malformed stored %s session handle locally during init", async (backend) => {
    const http = useRealCitadelLogout();
    const { newSdk, values, sentinels } = fixture();
    values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), clientId);
    if (backend === "sfa") {
      values.set(nativeKey(SESSION_STORAGE_KEYS.IS_SFA), "true");
      values.set(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID), "not-hex");
    } else {
      seedCitadel(values);
      values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.SESSION_ID)), "not-hex");
    }
    const sdk = newSdk();
    await sdk.init();
    expect(sdk.ready).toBe(true);
    expect(sdk.connected).toBe(false);
    expect(sdk.connection).toBeNull();
    expect(StorageManager.prototype.invalidateSession).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(values).toEqual(sentinels);
  });

  it.each(["unbound", "unavailable"] as const)("preserves failed refresh %s rule when logout drains session work first", async (outcome) => {
    const http = useRealCitadelLogout();
    mockHostedUser("");
    const { newSdk, values, sentinels, writeDelays, writing } = fixture();
    const sdk = newSdk();
    await sdk.init();
    const shareKey = nativeKey("individual");
    const delayedWrite = deferred();
    writeDelays.set(shareKey, delayedWrite.promise);
    const login = sdk.connectTo(hosted()).catch((error: unknown) => error);
    await vi.waitFor(() => expect(writing).toHaveBeenCalledWith(shareKey));

    const authorizeStarted = deferred();
    const releaseAuthorize = deferred();
    vi.mocked(AuthSessionManager.prototype.authorize).mockImplementationOnce(async () => {
      authorizeStarted.resolve();
      await releaseAuthorize.promise;
      if (outcome === "unbound") return { privKey: "stub", web3AuthClientId: "other-project" };
      values.delete(nativeKey(sessionKeyAlias(STORAGE_KEYS.ACCESS_TOKEN)));
      values.delete(nativeKey(sessionKeyAlias(STORAGE_KEYS.REFRESH_TOKEN)));
      return null;
    });

    const refresh = sdk.refreshSession().catch((error: unknown) => error);
    await authorizeStarted.promise;
    const logout = sdk.logout();
    releaseAuthorize.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    delayedWrite.resolve();
    await Promise.all([login, refresh, logout]);

    if (outcome === "unbound") {
      expect(http).not.toHaveBeenCalled();
    } else {
      expect(http).toHaveBeenCalledExactlyOnceWith(
        "https://citadel.invalid/v1/auth/logout",
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer mock-access" }),
          body: '{"refresh_token":"mock-refresh"}',
        })
      );
    }
    expect(values).toEqual(sentinels);
  });
});

describe("scoped local session cleanup", () => {
  it("requires initialization before either login path", async () => {
    const { newSdk, browser } = fixture();
    const sdk = newSdk();
    await expect(sdk.connectTo(hosted())).rejects.toThrow(/init/i);
    await expect(sdk.connectTo(sfa)).rejects.toThrow(/init/i);
    expect(browser.openAuthSessionAsync).not.toHaveBeenCalled();
    expect(doubles.retrieveShares).not.toHaveBeenCalled();
  });

  it("accepts absent native keys without touching storage outside this project", async () => {
    const { newSdk, values, sentinels, missing } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await expect(sdk.logout()).rejects.toThrow(/not logged in/i);
    await expect(sdk.connectTo(hosted())).resolves.toBeTruthy();
    await expect(sdk.logout()).resolves.toBeUndefined();
    expect(missing).toHaveBeenCalledWith(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID));
    expect(values).toEqual(sentinels);
  });

  it.each([
    { mode: "hosted", params: hosted() },
    { mode: "SFA", params: sfa },
  ])("preserves best-effort active $mode logout", async ({ params }) => {
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(params);
    const remoteLogout = params.idToken ? vi.mocked(StorageManager.prototype.invalidateSession) : vi.mocked(AuthSessionManager.prototype.logout);
    remoteLogout.mockRejectedValueOnce(new Error("Mock remote logout unavailable"));
    await expect(sdk.logout()).resolves.toBeUndefined();
    expect(remoteLogout).toHaveBeenCalledOnce();
    expect(sdk.connection).toBeNull();
    expect(values).toEqual(sentinels);
  });

  it.each([
    { mode: "hosted", params: hosted() },
    { mode: "SFA", params: sfa },
  ])("blocks $mode login and retries explicit logout after a failed scoped erase", async ({ params }) => {
    const { newSdk, browser, eraseFailures, values, sentinels } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(sfa);
    const failedKey = nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID);
    eraseFailures.add(failedKey);
    const disconnected = vi.fn();
    sdk.on("disconnected", disconnected);

    await expect(sdk.connectTo(params)).rejects.toThrow(/removing value/i);
    expect(sdk.connection).toBeNull();
    expect(disconnected).toHaveBeenCalledTimes(1);
    await expect(sdk.connectTo(params)).rejects.toThrow(/removing value/i);
    expect(browser.openAuthSessionAsync).not.toHaveBeenCalled();
    expect(doubles.retrieveShares).toHaveBeenCalledTimes(1);
    expect(values.has(failedKey)).toBe(true);

    eraseFailures.delete(failedKey);
    await expect(sdk.logout()).resolves.toBeUndefined();
    expect(values).toEqual(sentinels);
    expect(disconnected).toHaveBeenCalledTimes(1);
    await expect(sdk.connectTo(params)).resolves.toBeTruthy();
    expect(sdk.connected).toBe(true);
    if (!params.idToken) {
      const [url] = browser.openAuthSessionAsync.mock.lastCall!;
      const encoded = new URLSearchParams(new URL(url).hash.slice(1)).get("b64Params")!;
      const browserConfig: unknown = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
      expect(browserConfig).not.toHaveProperty("sessionNamespace");
    }
  });

  it.each(["individual", "grouped"])("retries the exact outgoing %s share after restart", async (alias) => {
    const grouped = alias === "grouped" ? alias : "";
    mockHostedUser(grouped);
    const { newSdk, browser, values, eraseFailures } = fixture(alias);
    values.set(nativeKey("unrelated"), "other recovery share");
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted(alias));
    const shareKey = nativeKey(alias);
    expect(values.get(shareKey)).toBe("mock-share");
    eraseFailures.add(shareKey);
    await expect(sdk.logout()).rejects.toThrow(/removing value/i);
    expect(sdk.connection).toBeNull();

    const restarted = newSdk();
    await restarted.init();
    await expect(restarted.connectTo(hosted(alias))).rejects.toThrow(/removing value/i);
    await expect(restarted.connectTo(sfa)).rejects.toThrow(/removing value/i);
    expect(browser.openAuthSessionAsync).toHaveBeenCalledTimes(1);
    expect(doubles.retrieveShares).not.toHaveBeenCalled();

    eraseFailures.delete(shareKey);
    mockHostedUser(grouped);
    vi.mocked(AuthSessionManager.prototype.authorize).mockResolvedValue({ privKey: "mock-key" });
    await expect(restarted.connectTo(hosted(alias))).resolves.toBeTruthy();
    expect(StorageManager.prototype.createSession).toHaveBeenLastCalledWith(expect.objectContaining({ params: hosted(alias) }));
    expect(values.has(shareKey)).toBe(false);
    expect(values.get(nativeKey("unrelated"))).toBe("other recovery share");
    await expect(restarted.logout()).resolves.toBeUndefined();
  });

  it("resumes historical share cleanup when only the checkpoint write survived", async () => {
    const { newSdk, values } = fixture();
    const restart = fixture();
    const pendingKey = cleanupKey(CLEANUP_STORAGE_KEYS.CLEANUP_PENDING);
    values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.SESSION_ID)), sessionId);
    values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), clientId);
    values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.REFRESH_TOKEN)), "mock-refresh");
    values.set(nativeKey("individual"), "historical-share");
    const sdk = newSdk();
    await sdk.init();
    for (const [key, value] of values) restart.values.set(key, value);
    vi.mocked(AuthSessionManager.prototype.logout).mockImplementationOnce(async () => {
      restart.values.set(pendingKey, values.get(pendingKey)!);
    });
    await sdk.logout();
    expect(restart.values.get(pendingKey)).toBeTruthy();
    expect(restart.values.has(cleanupKey(CLEANUP_STORAGE_KEYS.SHARE_OWNER))).toBe(false);

    vi.mocked(AuthSessionManager.prototype.authorize).mockClear();
    const restarted = restart.newSdk();
    await restarted.init();
    expect(AuthSessionManager.prototype.authorize).not.toHaveBeenCalled();
    expect(restart.values).toEqual(restart.sentinels);
  });

  it("uses the captured alias for a historical share whose restored user is known", async () => {
    const { newSdk, values, eraseFailures } = fixture();
    values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.SESSION_ID)), sessionId);
    values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), clientId);
    values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.REFRESH_TOKEN)), "mock-refresh");
    const shareKey = nativeKey("individual");
    values.set(shareKey, "historical-share");
    const sdk = newSdk();
    await sdk.init();
    expect(sdk.connected).toBe(true);
    eraseFailures.add(shareKey);
    await expect(sdk.logout()).rejects.toThrow(/removing value/i);

    const restarted = newSdk();
    await restarted.init();
    expect(restarted.connected).toBe(false);
    eraseFailures.delete(shareKey);
    await expect(restarted.logout()).resolves.toBeUndefined();
    expect(values.has(shareKey)).toBe(false);
  });

  it("does not erase the fallback share when an unreadable owner becomes available on retry", async () => {
    const { newSdk, values, readFailures, eraseFailures } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    const ownerKey = cleanupKey(CLEANUP_STORAGE_KEYS.SHARE_OWNER);
    values.set(ownerKey, "grouped");
    values.set(nativeKey("grouped"), "owned-share");
    readFailures.add(ownerKey);
    vi.mocked(AuthSessionManager.prototype.logout).mockImplementationOnce(async () => {
      readFailures.clear();
    });
    eraseFailures.add(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID));
    await expect(sdk.logout()).rejects.toThrow();
    eraseFailures.clear();
    await newSdk().init();
    expect(values.has(nativeKey("grouped"))).toBe(false);
    expect(values.get(nativeKey("individual"))).toBe("mock-share");
  });

  it("uses the persisted owner when a restored session has no user info", async () => {
    vi.mocked(AuthSessionManager.prototype.authorize).mockResolvedValue({ privKey: "mock-key" });
    const { newSdk, values, sentinels } = fixture();
    values.set(nativeKey(sessionKeyAlias(STORAGE_KEYS.SESSION_ID)), sessionId);
    values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), clientId);
    values.set(nativeKey("grouped"), "mock-share");
    values.set(cleanupKey(CLEANUP_STORAGE_KEYS.SHARE_OWNER), "grouped");
    const sdk = newSdk();
    await sdk.init();
    expect(sdk.userInfo()).toBeUndefined();
    await expect(sdk.logout()).resolves.toBeUndefined();
    expect(values).toEqual(sentinels);
  });

  it("does not restore retained credentials when restarting interrupted cleanup", async () => {
    const { newSdk, eraseFailures, values, sentinels } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    eraseFailures.add(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID));
    eraseFailures.add(nativeKey(sessionKeyAlias(STORAGE_KEYS.SESSION_ID)));
    await expect(sdk.logout()).rejects.toThrow(/removing value/i);
    const authorize = vi.mocked(AuthSessionManager.prototype.authorize);
    authorize.mockClear();
    const restarted = newSdk();
    await restarted.init();
    expect(restarted.connection).toBeNull();
    expect(authorize).not.toHaveBeenCalled();
    eraseFailures.clear();
    await expect(restarted.logout()).resolves.toBeUndefined();
    expect(values).toEqual(sentinels);
  });

  it("does not forward an ownerless historical share or erase it on first login", async () => {
    const { newSdk, values } = fixture();
    values.set(nativeKey("individual"), "ownerless-old-share");
    vi.mocked(AuthSessionManager.prototype.authorize).mockResolvedValue({ privKey: "mock-key" });
    const sdk = newSdk();
    await sdk.init();
    await expect(sdk.connectTo(hosted())).resolves.toBeTruthy();
    expect(vi.mocked(StorageManager.prototype.createSession).mock.lastCall?.[0]).not.toHaveProperty("params.dappShare");
    expect(values.get(nativeKey("individual"))).toBe("ownerless-old-share");
  });

  it("treats a failed delete with an unreadable alias as unresolved", async () => {
    const { newSdk, readFailures } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    const absentKey = nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID);
    readFailures.add(absentKey);
    await expect(sdk.logout()).rejects.toThrow(/removing value/i);
    expect(sdk.connected).toBe(false);
    readFailures.delete(absentKey);
    await expect(sdk.logout()).resolves.toBeUndefined();
  });

  it("drains a delayed sibling removal after an early manager failure before starting a retry", async () => {
    const { newSdk, browser, delays, eraseFailures, removing } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    const earlyKey = nativeKey(sessionKeyAlias(STORAGE_KEYS.SESSION_ID));
    const lateKey = nativeKey(sessionKeyAlias(STORAGE_KEYS.ACCESS_TOKEN));
    const late = deferred();
    eraseFailures.add(earlyKey);
    delays.set(lateKey, late.promise);
    const finished = vi.fn();
    const logout = sdk.logout().then(finished, finished);
    try {
      await vi.waitFor(() => expect(removing).toHaveBeenCalledWith(lateKey));
      const retry = sdk.connectTo(hosted());
      const retryOutcome = retry.catch((error: unknown) => error);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finished).not.toHaveBeenCalled();
      expect(browser.openAuthSessionAsync).toHaveBeenCalledTimes(1);
      expect(removing.mock.calls.filter(([key]) => key === lateKey)).toHaveLength(1);
      late.resolve();
      await logout;
      await retryOutcome;
      expect(browser.openAuthSessionAsync).toHaveBeenCalledTimes(1);
    } finally {
      late.resolve();
      await logout;
    }
  });

  it.each(["hosted", "SFA"])("settles delayed %s writes before a failed login can be retried", async (backend) => {
    const { newSdk, values, sentinels, writeFailures, writeDelays, writing } = fixture();
    const sdk = newSdk();
    await sdk.init();
    const isSfa = backend === "SFA";
    const failureKey = nativeKey(isSfa ? SESSION_STORAGE_KEYS.SFA_SESSION_ID : sessionKeyAlias(STORAGE_KEYS.SESSION_ID));
    const delayedKey = nativeKey(isSfa ? SESSION_STORAGE_KEYS.IS_SFA : sessionKeyAlias(STORAGE_KEYS.ACCESS_TOKEN));
    const delayed = deferred();
    writeFailures.add(failureKey);
    writeDelays.set(delayedKey, delayed.promise);
    const finished = vi.fn();
    const login = sdk.connectTo(isSfa ? sfa : hosted()).then(finished, finished);
    try {
      await vi.waitFor(() => expect(writing).toHaveBeenCalledWith(delayedKey));
      expect(finished).not.toHaveBeenCalled();
    } finally {
      delayed.resolve();
      await login;
    }
    expect(finished).toHaveBeenCalledWith(expect.any(Error));
    writeFailures.clear();
    await expect(sdk.connectTo(isSfa ? hosted() : sfa)).resolves.toBeTruthy();
    await sdk.logout();
    expect(values).toEqual(sentinels);
  });

  it("lets logout erase a login whose first native write is still pending", async () => {
    const { newSdk, values, sentinels, writeDelays, writing } = fixture();
    const sdk = newSdk();
    await sdk.init();
    const key = nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID);
    const delayed = deferred();
    writeDelays.set(key, delayed.promise);
    const login = sdk.connectTo(hosted()).catch((error: unknown) => error);
    await vi.waitFor(() => expect(writing).toHaveBeenCalledWith(key));
    const logout = sdk.logout().catch((error: unknown) => error);
    await new Promise<void>((resolve) => setImmediate(resolve));
    delayed.resolve();
    expect(await logout).toBeUndefined();
    expect(await login).toBeInstanceOf(Error);
    expect(sdk.connected).toBe(false);
    expect(values).toEqual(sentinels);
  });

  it("waits for in-flight persistence before failed refresh and logout erase the session", async () => {
    const { newSdk, values, sentinels, writeDelays, writing, removing } = fixture();
    const sdk = newSdk();
    await sdk.init();
    const key = nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID);
    const delayed = deferred();
    writeDelays.set(key, delayed.promise);
    const login = sdk.connectTo(hosted()).catch((error: unknown) => error);
    await vi.waitFor(() => expect(writing).toHaveBeenCalledWith(key));
    const refresh = sdk.refreshSession().catch((error: unknown) => error);
    // Give the unbound refresh a turn to enter cleanup before joining it via logout.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const logout = sdk.logout();
    try {
      expect(removing).not.toHaveBeenCalled();
    } finally {
      delayed.resolve();
      await Promise.allSettled([logout, login, refresh]);
    }
    expect(await login).toBeInstanceOf(Error);
    expect(await refresh).toBeInstanceOf(Error);
    expect(await logout).toBeUndefined();
    expect(values).toEqual(sentinels);
  });

  it.each([
    ["login", "distinct"],
    ["enableMFA", "distinct"],
    ["manageMFA", "distinct"],
    ["manageMFA", "no handle"],
    ["login", "shared refresh"],
    ["login", "shared handle"],
  ] as const)("revokes only superseded credentials after an account switch: %s, %s", async (flow, credentials) => {
    const { newSdk, browser, values } = fixture();
    const sdk = newSdk();
    await sdk.init();
    if (flow === "manageMFA") mockHostedUser("", true);
    if (flow !== "login") await sdk.connectTo(hosted());
    const opened = deferred();
    const release = deferred();
    browser.openAuthSessionAsync.mockImplementationOnce(async () => {
      opened.resolve();
      await release.promise;
      const handle = credentials === "shared handle" ? sessionId : `0x${"34".repeat(32)}`;
      const params = new URLSearchParams({
        accessToken: "old-access",
        refreshToken: credentials === "shared refresh" ? "mock-refresh" : "old-refresh",
      });
      if (credentials !== "no handle") params.set("sessionId", handle);
      return { type: "success", url: `${redirectUrl}#${params}` };
    });
    const earlier = flow === "login" ? sdk.connectTo(hosted()) : sdk[flow]();
    await opened.promise;
    await sdk.connectTo(hosted());
    vi.mocked(AuthSessionManager.prototype.logout).mockRestore();
    release.resolve();
    await expect(earlier).rejects.toThrow(/not logged in/i);
    if (credentials.startsWith("shared")) expect(fetch).not.toHaveBeenCalled();
    else
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        "https://citadel.invalid/v1/auth/logout",
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer old-access" }), body: '{"refresh_token":"old-refresh"}' })
      );
    expect(values.get(nativeKey(sessionKeyAlias(STORAGE_KEYS.SESSION_ID)))).toBe(sessionId);
    expect(values.get(nativeKey(sessionKeyAlias(STORAGE_KEYS.ACCESS_TOKEN)))).toBe("mock-access");
    expect(values.get(nativeKey(sessionKeyAlias(STORAGE_KEYS.REFRESH_TOKEN)))).toBe("mock-refresh");
    expect(values.get(nativeKey(sessionKeyAlias(STORAGE_KEYS.ID_TOKEN)))).toBe("mock-id");
  });

  it("revokes only the late SFA session after a newer login completes", async () => {
    const { newSdk, values } = fixture();
    const sdk = newSdk();
    await sdk.init();
    const started = deferred();
    const release = deferred();
    const create = vi.mocked(StorageManager.prototype.createSession).mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return sessionId;
    });
    const earlier = sdk.connectTo(sfa);
    await started.promise;
    const current = await sdk.connectTo(sfa);
    const handleKey = nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID);
    const currentHandle = values.get(handleKey);
    release.resolve();

    await expect(earlier).rejects.toThrow(/not logged in/i);
    const invalidate = vi.mocked(StorageManager.prototype.invalidateSession);
    expect(invalidate).toHaveBeenCalledOnce();
    expect(invalidate.mock.contexts[0]).toBe(create.mock.contexts[0]);
    expect(create.mock.contexts[0]).not.toBe(create.mock.contexts[1]);
    expect(currentHandle).toBeTruthy();
    expect(values.get(handleKey)).toBe(currentHandle);
    expect(sdk.connection).toBe(current);
  });

  it("ignores a hosted browser result that arrives after logout", async () => {
    const { newSdk, browser, values, sentinels } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    const delayed = deferred();
    browser.openAuthSessionAsync.mockImplementationOnce(async () => {
      await delayed.promise;
      return { type: "success", url: `${redirectUrl}#sessionId=${sessionId}&accessToken=late` };
    });
    const login = sdk.connectTo(hosted()).catch((error: unknown) => error);
    await vi.waitFor(() => expect(browser.openAuthSessionAsync).toHaveBeenCalledTimes(2));
    const logout = sdk.logout().catch((error: unknown) => error);
    delayed.resolve();
    expect(await login).toBeInstanceOf(Error);
    // Reconnect already removed the old session before opening the browser.
    expect(await logout).toEqual(expect.objectContaining({ message: expect.stringMatching(/not logged in/i) }));
    expect(values).toEqual(sentinels);
  });

  it.each([SESSION_STORAGE_KEYS.SFA_SESSION_ID, `${sessionKey}/${STORAGE_KEYS.SESSION_ID}`])(
    "does not save a share at reserved native alias %s",
    async (alias) => {
      mockHostedUser(alias);
      const { newSdk, values, sentinels } = fixture();
      const sdk = newSdk();
      await sdk.init();
      await sdk.connectTo(hosted());
      const expectedValue = alias.includes("/") ? sessionId : undefined;
      expect(values.get(nativeKey(alias))).toBe(expectedValue);
      const restarted = newSdk();
      await restarted.init();
      expect(restarted.connected).toBe(true);
      await restarted.logout();
      expect(values).toEqual(sentinels);
    }
  );

  it("never erases the cleanup checkpoint as a historical share alias", async () => {
    const { newSdk, values, eraseFailures } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    values.set(cleanupKey(CLEANUP_STORAGE_KEYS.SHARE_OWNER), "session/cleanup/pending");
    eraseFailures.add(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID));
    await expect(sdk.logout()).rejects.toThrow(/removing value/i);
    expect(values.has(cleanupKey(CLEANUP_STORAGE_KEYS.CLEANUP_PENDING))).toBe(true);
  });

  it("checkpoints the real share for restart when its stored owner is a reserved alias", async () => {
    const { newSdk, values, sentinels, eraseFailures } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    values.set(cleanupKey(CLEANUP_STORAGE_KEYS.SHARE_OWNER), SESSION_STORAGE_KEYS.CLIENT_ID);
    const shareKey = nativeKey("individual");
    eraseFailures.add(shareKey);
    await expect(sdk.logout()).rejects.toThrow(/removing value/i);
    const restarted = newSdk();
    await restarted.init();
    expect(restarted.connected).toBe(false);
    eraseFailures.clear();
    await restarted.logout();
    expect(values).toEqual(sentinels);
  });

  it.each(["enable", "manage"])("routes to Citadel after hosted %s MFA returns tokens for an SFA session", async (action) => {
    const { newSdk, values, sentinels } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(sfa);
    const sfaAuthorize = vi.mocked(StorageManager.prototype.authorizeSession);
    sfaAuthorize.mockResolvedValue({
      web3AuthClientId: clientId,
      privKey: "mock-sfa-key",
      userInfo: { isMfaEnabled: action === "manage", authConnection: AUTH_CONNECTION.CUSTOM },
    });
    const hostedAuthorize = vi.mocked(AuthSessionManager.prototype.authorize);
    hostedAuthorize.mockResolvedValue({ privKey: "mock-sfa-key", userInfo: { isMfaEnabled: true } as AuthUserInfo });
    const invalidate = vi.mocked(StorageManager.prototype.invalidateSession);
    invalidate.mockRejectedValueOnce(new Error("SFA service unavailable"));
    if (action === "enable") await expect(sdk.enableMFA()).resolves.toBe(true);
    else await expect(sdk.manageMFA()).resolves.toBeUndefined();
    expect(invalidate).toHaveBeenCalledOnce();
    expect(hostedAuthorize).toHaveBeenCalledOnce();
    expect(sdk.userInfo()?.isMfaEnabled).toBe(true);
    expect(values.has(nativeKey(SESSION_STORAGE_KEYS.IS_SFA))).toBe(false);
    expect(values.has(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID))).toBe(false);
    const restarted = newSdk();
    await restarted.init();
    expect(restarted.connected).toBe(true);
    expect(restarted.userInfo()?.isMfaEnabled).toBe(true);
    expect(sfaAuthorize).toHaveBeenCalledOnce();
    await restarted.logout();
    expect(values).toEqual(sentinels);
  });

  it.each(["revocation", "handle removal"])("restores hosted credentials after interruption at SFA %s", async (cut) => {
    const { newSdk, values } = fixture();
    const restart = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(sfa);
    // Only the pre-upgrade SFA authorization succeeds; the revoked session cannot be restored.
    vi.mocked(StorageManager.prototype.authorizeSession).mockResolvedValueOnce({
      web3AuthClientId: clientId,
      userInfo: { isMfaEnabled: false, authConnection: AUTH_CONNECTION.CUSTOM },
    });
    const snapshot = () => values.forEach((value, key) => restart.values.set(key, value));
    if (cut === "revocation") {
      vi.mocked(StorageManager.prototype.invalidateSession).mockImplementationOnce(async () => {
        snapshot();
        return true;
      });
    } else {
      const remove = values.delete.bind(values);
      vi.spyOn(values, "delete").mockImplementation((key) => {
        const removed = remove(key);
        if (key === nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID)) snapshot();
        return removed;
      });
    }
    await sdk.enableMFA();

    const restarted = restart.newSdk();
    await restarted.init();
    expect(restarted.connected).toBe(true);
    expect(restarted.accessToken).toBe("mock-access");
    expect(StorageManager.prototype.authorizeSession).toHaveBeenCalledOnce();
  });

  it("leaves the SFA session intact when MFA management returns without a session", async () => {
    const { newSdk, browser, values } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(sfa);
    vi.mocked(StorageManager.prototype.authorizeSession).mockResolvedValue({
      web3AuthClientId: clientId,
      userInfo: { isMfaEnabled: true, authConnection: AUTH_CONNECTION.CUSTOM },
    });
    browser.openAuthSessionAsync.mockResolvedValueOnce({ type: "success", url: redirectUrl });
    await sdk.manageMFA();
    expect(AuthSessionManager.prototype.authorize).not.toHaveBeenCalled();
    expect(values.get(nativeKey(SESSION_STORAGE_KEYS.IS_SFA))).toBe("true");
    expect(values.has(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID))).toBe(true);
  });

  it("does not replace SFA with a hosted MFA callback missing Citadel credentials", async () => {
    const { newSdk, browser, values } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(sfa);
    vi.mocked(StorageManager.prototype.authorizeSession).mockResolvedValue({
      web3AuthClientId: clientId,
      userInfo: { isMfaEnabled: false, authConnection: AUTH_CONNECTION.CUSTOM },
    });
    browser.openAuthSessionAsync.mockResolvedValueOnce({ type: "success", url: `${redirectUrl}#sessionId=${sessionId}` });
    await expect(sdk.enableMFA()).rejects.toThrow(/hosted session credentials are missing/i);
    expect(sdk.connected).toBe(true);
    expect(AuthSessionManager.prototype.authorize).not.toHaveBeenCalled();
    expect(values.get(nativeKey(SESSION_STORAGE_KEYS.IS_SFA))).toBe("true");
    expect(values.has(nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID))).toBe(true);
  });

  it("discards an MFA result that arrives after failed-refresh cleanup", async () => {
    const { newSdk, browser, values, sentinels } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());

    const opened = deferred();
    const release = deferred();
    const success = browser.openAuthSessionAsync.getMockImplementation()!;
    browser.openAuthSessionAsync.mockImplementationOnce(async (url) => {
      opened.resolve();
      await release.promise;
      return success(url);
    });
    const mfa = sdk.enableMFA();
    await opened.promise;
    vi.mocked(AuthSessionManager.prototype.authorize).mockResolvedValueOnce(null);
    await expect(sdk.refreshSession()).rejects.toThrow(/not logged in/i);
    expect(sdk.connected).toBe(false);
    expect(values).toEqual(sentinels);

    release.resolve();
    await expect(mfa).rejects.toThrow(/not logged in/i);
    expect(sdk.connected).toBe(false);
    expect(values).toEqual(sentinels);
  });

  it("does not start login while failed-refresh cleanup is still erasing storage", async () => {
    const { newSdk, browser, delays, removing } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    vi.mocked(AuthSessionManager.prototype.authorize).mockResolvedValueOnce(null);
    const erase = deferred();
    const delayedKey = nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID);
    delays.set(delayedKey, erase.promise);
    const refresh = sdk.refreshSession().catch((error: unknown) => error);
    let login: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(removing).toHaveBeenCalledWith(delayedKey));
      login = sdk.connectTo(hosted());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(browser.openAuthSessionAsync).toHaveBeenCalledTimes(1);
    } finally {
      erase.resolve();
      expect(await refresh).toMatchObject({ message: expect.stringMatching(/not logged in/i) });
      await login;
    }
    expect(browser.openAuthSessionAsync).toHaveBeenCalledTimes(2);
  });

  it("disconnects with cleared getters and keeps the selected chain", async () => {
    const { newSdk } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    await sdk.switchChain({ chainId: "0x2" });
    const observed = vi.fn(() => [sdk.connected, sdk.connection, sdk.idToken, sdk.accessToken, sdk.refreshToken, sdk.currentChainId]);
    sdk.on("disconnected", observed);
    await sdk.logout();
    expect(observed).toHaveBeenCalledTimes(1);
    expect(observed).toHaveReturnedWith([false, null, null, null, null, "0x2"]);
  });

  it("does not attach a stale wallet to the next login", async () => {
    const sdk = fixture().newSdk();
    await sdk.init();
    const started = deferred();
    const release = deferred();
    const next = wallet();
    doubles.buildWallet
      .mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return wallet();
      })
      .mockResolvedValueOnce(next);
    const staleLogin = sdk.connectTo(sfa);
    await started.promise;
    try {
      await sdk.logout();
      await expect(sdk.connectTo(hosted())).resolves.toBe(next);
    } finally {
      release.resolve();
      await expect(staleLogin).rejects.toThrow(/not logged in/i);
    }
    expect(sdk.connection).toBe(next);
  });

  it("discards a delayed wallet access-token read after disconnect", async () => {
    const { newSdk, browser } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    browser.openAuthSessionAsync.mockClear();
    vi.spyOn(sdk, "refreshSession").mockResolvedValueOnce(undefined);
    const started = deferred();
    const release = deferred();
    vi.spyOn(AuthSessionManager.prototype, "getAccessToken").mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return "stale-access";
    });

    const launch = sdk.launchWalletServices();
    const rejected = expect(launch).rejects.toThrow(/not logged in/i);
    await started.promise;
    await sdk.logout();
    release.resolve();

    await rejected;
    expect(sdk.accessToken).toBeNull();
    expect(browser.openAuthSessionAsync).not.toHaveBeenCalled();
  });

  it("discards a delayed wallet id-token read after disconnect", async () => {
    const { newSdk, browser } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    browser.openAuthSessionAsync.mockClear();
    vi.spyOn(sdk, "refreshSession").mockResolvedValueOnce(undefined);
    const started = deferred();
    const release = deferred();
    vi.spyOn(AuthSessionManager.prototype, "getIdToken").mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return "stale-id";
    });

    const launch = sdk.launchWalletServices();
    const rejected = expect(launch).rejects.toThrow(/not logged in/i);
    await started.promise;
    await sdk.logout();
    release.resolve();

    await rejected;
    expect(sdk.idToken).toBeNull();
    expect(browser.openAuthSessionAsync).not.toHaveBeenCalled();
  });

  it.each(["launchWalletServices", "request"] as const)("%s refreshes Citadel session and passes rotated accessToken and idToken", async (method) => {
    const { newSdk, browser } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    browser.openAuthSessionAsync.mockClear();
    const authorize = vi.spyOn(AuthSessionManager.prototype, "authorize");
    authorize.mockClear();
    authorize.mockImplementationOnce(async function (this: AuthSessionManager<unknown>) {
      await this.setTokens({ sessionId, accessToken: "rotated-access", refreshToken: "rotated-refresh", idToken: "rotated-id" });
      return {
        privKey: "1".repeat(64),
        userInfo: { email: "test@example.com", name: "Test", authConnection: AUTH_CONNECTION.CUSTOM, userId: "user-1" },
        web3AuthClientId: clientId,
      };
    });
    if (method === "request") {
      browser.openAuthSessionAsync.mockResolvedValueOnce({
        type: "success",
        url: `${redirectUrl}#b64Params=${Buffer.from(JSON.stringify({ success: "true", result: "0xsig" })).toString("base64url")}`,
      });
      await expect(sdk.request("personal_sign", ["Hello World", "0x0000000000000000000000000000000000000001"])).resolves.toBe("0xsig");
    } else {
      await sdk.launchWalletServices();
    }

    expect(authorize).toHaveBeenCalledTimes(1);
    const [url] = browser.openAuthSessionAsync.mock.lastCall!;
    const encoded = new URLSearchParams(new URL(url).hash.slice(1)).get("b64Params")!;
    const params = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    expect(params.accessToken).toBe("rotated-access");
    expect(params.idToken).toBe("rotated-id");
  });

  it.each(["launchWalletServices", "request"] as const)("%s omits Citadel tokens and skips refreshSession for SFA", async (method) => {
    const { newSdk, browser } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(sfa);
    browser.openAuthSessionAsync.mockClear();
    const refreshSpy = vi.spyOn(sdk, "refreshSession");
    if (method === "request") {
      browser.openAuthSessionAsync.mockResolvedValueOnce({
        type: "success",
        url: `${redirectUrl}#b64Params=${Buffer.from(JSON.stringify({ success: "true", result: "0xsig" })).toString("base64url")}`,
      });
      await expect(sdk.request("personal_sign", ["Hello World", "0x0000000000000000000000000000000000000001"])).resolves.toBe("0xsig");
    } else {
      await sdk.launchWalletServices();
    }

    expect(refreshSpy).not.toHaveBeenCalled();
    const [url] = browser.openAuthSessionAsync.mock.lastCall!;
    const encoded = new URLSearchParams(new URL(url).hash.slice(1)).get("b64Params")!;
    const params = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    expect(params.accessToken).toBeUndefined();
    expect(params.idToken).toBeUndefined();
    expect(params.sessionNamespace).toBe("sfa");
  });

  it.each(["reconnect", "enable MFA"])("discards a delayed ID-token read after %s replaces the session", async (transition) => {
    const { newSdk, browser } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    const release = deferred();
    vi.spyOn(AuthSessionManager.prototype, "getIdToken").mockImplementationOnce(async () => {
      await release.promise;
      return "stale-id";
    });

    const token = sdk.getAuthTokenInfo();
    const rejected = expect(token).rejects.toThrow(/not logged in/i);
    // Reconnect reuses the ID with a new manager; MFA changes the ID on the same manager.
    const nextId = transition === "reconnect" ? sessionId : `0x${"34".repeat(32)}`;
    browser.openAuthSessionAsync.mockResolvedValueOnce({
      type: "success",
      url: `${redirectUrl}#sessionId=${nextId}&accessToken=new-access&refreshToken=new-refresh&idToken=new-id`,
    });
    if (transition === "reconnect") await sdk.connectTo(hosted());
    else await sdk.enableMFA();
    release.resolve();

    await rejected;
    expect(sdk.idToken).toBe("new-id");
  });

  it("keeps the storage error on logout and logs in again after the erase succeeds", async () => {
    const { newSdk, browser, eraseFailures } = fixture();
    const sdk = newSdk();
    await sdk.init();
    await sdk.connectTo(hosted());
    const disconnected = vi.fn();
    sdk.on("disconnected", disconnected);
    const failedKey = nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID);
    eraseFailures.add(failedKey);
    await expect(sdk.logout()).rejects.toThrow(/removing value/i);
    expect(sdk.connection).toBeNull();
    expect(disconnected).toHaveBeenCalledTimes(1);
    eraseFailures.delete(failedKey);
    await sdk.connectTo(hosted());
    expect(sdk.connected).toBe(true);
    expect(browser.openAuthSessionAsync).toHaveBeenCalledTimes(2);
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it("keeps startup ready and retries failed init cleanup without an in-memory session", async () => {
    const { newSdk, values, sentinels, eraseFailures } = fixture();
    values.set(nativeKey(SESSION_STORAGE_KEYS.IS_SFA), "true");
    values.set(nativeKey(SESSION_STORAGE_KEYS.CLIENT_ID), clientId);
    const failedKey = nativeKey(SESSION_STORAGE_KEYS.SFA_SESSION_ID);
    values.set(failedKey, sessionId);
    eraseFailures.add(failedKey);
    const sdk = newSdk();
    await expect(sdk.init()).resolves.toBeUndefined();
    expect(sdk.ready).toBe(true);
    expect(sdk.connection).toBeNull();
    expect(sdk.connected).toBe(false);
    await expect(sdk.connectTo(hosted())).rejects.toThrow(/removing value/i);
    eraseFailures.delete(failedKey);
    await expect(sdk.logout()).resolves.toBeUndefined();
    expect(values).toEqual(sentinels);
  });
});
