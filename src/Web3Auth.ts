import { CITADEL_SERVER_MAP, STORAGE_SERVER_MAP, STORAGE_SERVER_SOCKET_URL_MAP } from "@toruslabs/constants";
import { EIP7702_SUPPORTED_SMART_ACCOUNT_TYPES, SMART_ACCOUNT_EIP_STANDARD } from "@toruslabs/ethereum-controllers";
import { NodeDetailManager } from "@toruslabs/fetch-node-details";
import { add0x, type Hex, remove0x } from "@toruslabs/metadata-helpers";
import { AuthSessionManager, type IStorageAdapter, MemoryStorage, STORAGE_KEYS, StorageManager } from "@toruslabs/session-manager";
import { keccak256, Torus, TorusKey, VerifierParams } from "@toruslabs/torus.js";
import {
  AUTH_ACTIONS,
  AUTH_CONNECTION,
  type AuthRequestPayload,
  AuthUserInfo,
  type BaseLoginParams,
  BUILD_ENV,
  jsonToBase64,
  MFA_LEVELS,
  serializeError,
  version,
  WEB3AUTH_NETWORK,
} from "@web3auth/auth";
import { EthereumPrivateKeyProvider } from "@web3auth/ethereum-provider";
import type {
  AccountAbstractionMultiChainConfig,
  ChainNamespaceType,
  Connection,
  ConnectorNamespaceType,
  IProvider,
  SmartAccountsConfig,
} from "@web3auth/no-modal";
import {
  accountAbstractionProvider,
  CommonJRPCProvider,
  CONNECTOR_NAMESPACES,
  SMART_ACCOUNT_WALLET_SCOPE,
  WALLET_CONNECTORS,
} from "@web3auth/no-modal";
import deepmerge from "deepmerge";
import { jwtDecode, JwtPayload } from "jwt-decode";
import clonedeep from "lodash.clonedeep";
import merge from "lodash.merge";
import unionBy from "lodash.unionby";
import URI from "urijs";

import { Analytics, ANALYTICS_EVENTS, ANALYTICS_INTEGRATION_TYPE, ANALYTICS_SDK_NAME, CHAIN_NAMESPACES, log, sdkVersion } from "./base";
import { InitializationError, LoginError, RequestError } from "./errors";
import KeyStore from "./session/KeyStore";
import KeyStoreAdapter, { sanitizeKey } from "./session/KeyStoreAdapter";
import {
  CLEANUP_STORAGE_KEYS,
  deriveStorageNamespace,
  hasSessionClientIdMismatch,
  isStoredClientIdValid,
  type ProjectBoundSessionData,
  SESSION_STORAGE_KEYS,
} from "./session/storageScope";
import { EncryptedStorage } from "./types/IEncryptedStorage";
import { SecureStore } from "./types/IExpoSecureStore";
import {
  AggregateVerifierParams,
  AuthSessionData,
  type AuthTokenInfo,
  type ChainsConfig,
  IWeb3Auth,
  type ProjectConfig,
  ProviderConfig,
  SdkInitParams,
  SdkLoginParams,
  State,
  SubVerifierInfo,
  WalletLoginParams,
} from "./types/interface";
import { IWebBrowser } from "./types/IWebBrowser";
import {
  constructURL,
  fetchProjectConfig,
  generateRecordId,
  getErrorAnalyticsProperties,
  getHashQueryParams,
  getInitializationTrackData,
} from "./utils";
import { createNativeSolanaWallet } from "./wallets";

// Inlined from @web3auth/no-modal/base/utils to avoid loading the barrel file
const isHexStrict = (hex: unknown): boolean => (typeof hex === "string" || typeof hex === "number") && /^(-)?0x[0-9a-f]*$/i.test(String(hex));

const WEB3AUTH_REACT_NATIVE_SOURCE = "web3auth-react-native";
const CHECKPOINT_SHARE_PREFIX = "share:";

const isSessionHandle = (value: string | null | undefined): value is string => typeof value === "string" && /^(?:0x)?[\da-f]{64}$/i.test(value);

type CitadelCredentials = { accessToken?: string | null; refreshToken?: string | null };
type SessionAuthorization =
  | { status: "authorized"; data: AuthSessionData }
  | { status: "unavailable"; citadelBeforeAuthorize?: CitadelCredentials }
  | { status: "unbound"; tokenReadError?: unknown };

class Web3Auth implements IWeb3Auth {
  public ready = false;

  private _connection: Connection | null = null;

  private options: SdkInitParams;

  private webBrowser: IWebBrowser;

  private keyStore: KeyStore;

  private storageAdapter: KeyStoreAdapter;

  private cleanupStorage: KeyStoreAdapter;

  private state: State;

  // Citadel session manager for the main auth flow (v11). Tokens live in KeyStore via KeyStoreAdapter.
  private sessionManager!: AuthSessionManager<AuthSessionData>;

  // SFA still mints sessions client-side on session-service; citadel can only mint via auth-service.
  private sfaSessionManager?: StorageManager<AuthSessionData>;

  // AuthSessionManager has no sync sessionId getter — track connected state here.
  private currentSessionId: string | null = null;

  private activeSessionBackend?: "sfa" | "citadel";

  // Track the SDK authorization through its binding check, not just token rotation.
  private pendingAuthorization?: Promise<SessionAuthorization>;

  private failedAuthorization?: Exclude<SessionAuthorization, { status: "authorized" }>;

  private pendingCleanup?: Promise<boolean>;

  private readonly pendingSessionWork = new Set<Promise<unknown>>();

  private sessionGeneration = 0;

  private localCleanupRequired = false;

  private outgoingShareAlias?: string;

  private addVersionInUrls = true;

  private commonJRPCProvider?: CommonJRPCProvider;

  private projectConfig?: ProjectConfig;

  private analytics: Analytics;

  private fetchNodeDetails: NodeDetailManager;

  private torusUtils: Torus;

  private _listeners: Map<string, Set<() => void>> = new Map();

  constructor(webBrowser: IWebBrowser, storage: SecureStore | EncryptedStorage, options: SdkInitParams) {
    if (!options.clientId) throw InitializationError.invalidParams("clientId is required");
    if (!options.network) options.network = WEB3AUTH_NETWORK.SAPPHIRE_MAINNET;
    if (!options.buildEnv) options.buildEnv = BUILD_ENV.PRODUCTION;
    if (options.buildEnv === BUILD_ENV.DEVELOPMENT || options.buildEnv === BUILD_ENV.TESTING || options.sdkUrl) this.addVersionInUrls = false;
    if (!options.sdkUrl) {
      if (options.buildEnv === BUILD_ENV.DEVELOPMENT) {
        options.sdkUrl = "http://localhost:3000";
        options.dashboardUrl = "http://localhost:5173";
      } else if (options.buildEnv === BUILD_ENV.STAGING) {
        options.sdkUrl = "https://staging-auth.web3auth.io";
        options.dashboardUrl = "https://staging-account.web3auth.io";
      } else if (options.buildEnv === BUILD_ENV.TESTING) {
        options.sdkUrl = "https://develop-auth.web3auth.io";
        options.dashboardUrl = "https://develop-account.web3auth.io";
      } else {
        options.sdkUrl = "https://auth.web3auth.io";
        options.dashboardUrl = "https://account.web3auth.io";
      }
    }

    if (!options.walletSdkURL) {
      if (options.buildEnv === BUILD_ENV.DEVELOPMENT) {
        options.walletSdkURL = "http://localhost:4050";
      } else if (options.buildEnv === BUILD_ENV.STAGING) {
        options.walletSdkURL = "https://staging-wallet.web3auth.io";
      } else if (options.buildEnv === BUILD_ENV.TESTING) {
        options.walletSdkURL = "https://develop-wallet.web3auth.io";
      } else {
        options.walletSdkURL = "https://wallet.web3auth.io";
      }
    }
    if (!options.whiteLabel) options.whiteLabel = {};
    if (!options.authConnectionConfig) options.authConnectionConfig = [];
    if (!options.mfaSettings) options.mfaSettings = {};
    // Env-specific defaults: citadel for auth sessions, storage for login staging + SFA, socket for web parity.
    if (!options.citadelServerUrl) options.citadelServerUrl = CITADEL_SERVER_MAP[options.buildEnv];
    if (!options.storageServerUrl) options.storageServerUrl = STORAGE_SERVER_MAP[options.buildEnv];
    if (!options.sessionSocketUrl) options.sessionSocketUrl = STORAGE_SERVER_SOCKET_URL_MAP[options.buildEnv];
    if (typeof options.enableLogging === "undefined") options.enableLogging = false;
    if (options.enableLogging) {
      log.setLevel("debug");
    } else {
      log.setLevel("ERROR");
    }
    if (typeof options.includeUserDataInToken === "boolean") options.includeUserDataInToken = true;

    this.options = options;
    this.webBrowser = webBrowser;
    this.keyStore = new KeyStore(storage);
    const namespace = deriveStorageNamespace({
      redirectUrl: options.redirectUrl,
      clientId: options.clientId,
      network: options.network,
      buildEnv: options.buildEnv,
      sessionScope: options.sessionKey || "auth_store",
    });
    this.storageAdapter = new KeyStoreAdapter(this.keyStore, namespace);
    // Historical shares can use any alias under namespace, so prefix rather than append.
    this.cleanupStorage = new KeyStoreAdapter(this.keyStore, `cleanup_${namespace}`);

    this.analytics = new Analytics({ buildEnv: options.buildEnv });
    if (options.disableAnalytics) this.analytics.disable();
    this.analytics.setGlobalProperties({ integration_type: ANALYTICS_INTEGRATION_TYPE.NATIVE_SDK });

    this.fetchNodeDetails = new NodeDetailManager({ network: this.options.network, buildEnv: this.options.buildEnv });
    this.torusUtils = new Torus({
      network: this.options.network,
      clientId: this.options.clientId,
      buildEnv: this.options.buildEnv,
      serverTimeOffset: 0,
      enableOneKey: true,
      source: WEB3AUTH_REACT_NATIVE_SOURCE,
    });
    this.state = {};
  }

  get connected(): boolean {
    return Boolean(this.currentSessionId && this._connection);
  }

  get connection(): Connection | null {
    return this._connection;
  }

  get currentChainId(): string | null {
    return this.state.currentChainId || this.options.defaultChainId || this.options.chains?.[0]?.chainId || null;
  }

  get currentChain(): ProviderConfig | undefined {
    if (!this.currentChainId) return undefined;
    return this.options.chains?.find((chain) => chain.chainId === this.currentChainId);
  }

  get configuredChains(): ProviderConfig[] {
    return this.options.chains || [];
  }

  get idToken(): string | null {
    return this.state.idToken || this.state.userInfo?.idToken || this.state.userInfo?.oAuthIdToken || null;
  }

  get accessToken(): string | null {
    return this.state.accessToken || null;
  }

  get refreshToken(): string | null {
    return this.state.refreshToken || null;
  }

  get currentChainNamespace(): ChainNamespaceType {
    return this.currentChain?.chainNamespace || CHAIN_NAMESPACES.EIP155;
  }

  private get baseUrl(): string {
    // testing and develop don't have versioning; otherwise pin to auth major (v11) so redirects mint citadel tokens
    if (!this.addVersionInUrls) return `${this.options.sdkUrl}`;
    return `${this.options.sdkUrl}/v${version.split(".")[0]}`;
  }

  private get walletSdkUrl(): string {
    if (!this.addVersionInUrls) return `${this.options.walletSdkURL}`;
    return `${this.options.walletSdkURL}/v6`;
  }

  private get dashboardUrl(): string {
    if (!this.addVersionInUrls) return `${this.options.dashboardUrl}`;
    return `${this.options.dashboardUrl}/v${version.split(".")[0]}`;
  }

  private get sessionKeyPrefix(): string {
    return this.options.sessionKey || "auth_store";
  }

  private get sessionStorageAliases(): string[] {
    return [
      ...Object.values(STORAGE_KEYS).map((key) => this.citadelStorageAlias(key)),
      SESSION_STORAGE_KEYS.CLIENT_ID,
      SESSION_STORAGE_KEYS.IS_SFA,
      SESSION_STORAGE_KEYS.SFA_SESSION_ID,
    ];
  }

  private get outgoingShareFromUser(): string | undefined {
    const userInfo = this.state.userInfo;
    if (!userInfo?.dappShare) return undefined;
    const alias = userInfo.groupedAuthConnectionId || userInfo.authConnectionId;
    return this.isShareAlias(alias) ? alias : undefined;
  }

  on(event: "connected" | "disconnected", listener: () => void): this {
    const listeners = this._listeners.get(event) ?? new Set<() => void>();
    this._listeners.set(event, listeners);
    listeners.add(listener);
    return this;
  }

  removeListener(event: "connected" | "disconnected", listener: () => void): this {
    this._listeners.get(event)?.delete(listener);
    return this;
  }

  async init(): Promise<void> {
    // init analytics
    const startTime = Date.now();
    this.analytics.init();
    this.analytics.identify({
      userId: this.options.clientId,
      traits: {
        web3auth_client_id: this.options.clientId,
        web3auth_network: this.options.network,
      },
    });
    this.analytics.setGlobalProperties({
      // RN has no window.location; derive origin from the configured redirect URL.
      dapp_url: new URI(this.options.redirectUrl).origin(),
      sdk_name: ANALYTICS_SDK_NAME,
      sdk_version: sdkVersion,
      // Required for organization analytics
      web3auth_client_id: this.options.clientId,
      web3auth_network: this.options.network,
    });

    try {
      this.sessionManager = this.createSessionManager();

      try {
        this.projectConfig = await fetchProjectConfig(
          this.options.clientId,
          this.options.network,
          this.options.buildEnv,
          this.options.accountAbstractionConfig?.smartAccountType
        );
      } catch (e) {
        const error = await serializeError(e);
        log.error("Failed to fetch project configurations", error);
        throw InitializationError.notReady(`Failed to fetch project configurations: ${error.message}`);
      }
      this.options.whiteLabel = merge(clonedeep(this.projectConfig.whitelabel), this.options.whiteLabel);
      this.initAccountAbstractionConfig(this.projectConfig);
      this.initChainsConfig(this.projectConfig);
      this.initCachedChainId();
      this.initWalletServicesConfig(this.projectConfig);
      this.initSessionTimeConfig(this.projectConfig);
      this.options.originData = merge(clonedeep(this.projectConfig.whitelist?.signed_urls), this.options.originData);
      this.options.authConnectionConfig = unionBy(
        this.projectConfig.embeddedWalletAuth ?? [],
        this.options.authConnectionConfig ?? [],
        "authConnectionId"
      );

      await this.setupCommonJRPCProvider();

      this.analytics.setGlobalProperties({ team_id: this.projectConfig.teamId });

      // A previous cleanup may have been interrupted before an existing handle was erased.
      const finishInitCleanup = (beforeErase?: () => Promise<void>) =>
        this.finishLocalSessionCleanup({ duringInit: true, beforeErase }).catch((e) => {
          // Remain disconnected; either login path or explicit logout can retry the erase.
          log.error("Error clearing local session during init: ", e);
        });
      const checkpoint = await this.cleanupStorage.get(CLEANUP_STORAGE_KEYS.CLEANUP_PENDING);
      let hasMalformedSessionHandle = false;
      if (checkpoint) {
        if (checkpoint.startsWith(CHECKPOINT_SHARE_PREFIX)) {
          const alias = checkpoint.slice(CHECKPOINT_SHARE_PREFIX.length);
          if (this.isShareAlias(alias)) this.outgoingShareAlias = alias;
        }
        await finishInitCleanup();
      } else if (await this.checkIsSFAFromStorage()) {
        const sessionId = await this.storageAdapter.get(SESSION_STORAGE_KEYS.SFA_SESSION_ID);
        if (isSessionHandle(sessionId)) {
          this.sfaSessionManager = this.createSfaSessionManager();
          this.sfaSessionManager.setSessionId(add0x(sessionId));
          this.activeSessionBackend = "sfa";
          this.currentSessionId = sessionId;
        } else if (sessionId !== null) {
          hasMalformedSessionHandle = true;
        }
      } else {
        const sessionId = await this.storageAdapter.get(this.citadelStorageAlias(STORAGE_KEYS.SESSION_ID));
        if (isSessionHandle(sessionId)) {
          this.activeSessionBackend = "citadel";
          this.currentSessionId = sessionId;
        } else if (sessionId !== null) {
          hasMalformedSessionHandle = true;
        }
      }
      if (hasMalformedSessionHandle) await finishInitCleanup();
      if (this.currentSessionId) {
        const generation = this.sessionGeneration;
        const result = await this.getPendingAuthorization();
        if (this.isCurrentSessionGeneration(generation) && !this.pendingCleanup) {
          if (result.status === "authorized") {
            const finalPrivKey = this.getFinalPrivKey();
            if (!finalPrivKey) return;
            await this.runTrackedSessionWork(generation, async () => {
              const wallet = await this.getWallet(finalPrivKey);
              if (this.isCurrentSessionGeneration(generation)) this._connection = wallet;
            });
          } else {
            if ("tokenReadError" in result) throw result.tokenReadError;
            await finishInitCleanup(
              result.status === "unavailable" ? () => this.revokeSessionCredentials(false, result.citadelBeforeAuthorize) : undefined
            );
          }
        }
      }
      // The cleanup caller receives the error; the next login retries any unfinished erase.
      if (this.pendingCleanup) await this.pendingCleanup.catch(() => undefined);
      this.ready = true;
      if (this.connected) this.emit("connected");

      this.analytics.track({
        event: ANALYTICS_EVENTS.SDK_INITIALIZATION_COMPLETED,
        properties: {
          ...getInitializationTrackData(this.options),
          duration: Date.now() - startTime,
        },
      });
    } catch (e) {
      this.analytics.track({
        event: ANALYTICS_EVENTS.SDK_INITIALIZATION_FAILED,
        properties: {
          ...getErrorAnalyticsProperties(e),
          duration: Date.now() - startTime,
        },
      });
      throw e;
    }
  }

  async logout(): Promise<void> {
    this.sessionGeneration += 1;
    if (!(await this.runSessionCleanup())) throw LoginError.userNotLoggedIn();
  }

  async launchWalletServices(path: string | null = "wallet"): Promise<void> {
    if (!this.ready) throw InitializationError.notInitialized("Please call init first.");
    if (!this.currentSessionId) {
      throw LoginError.userNotLoggedIn();
    }

    if (!this.projectConfig?.chains) {
      throw InitializationError.invalidParams("Project config not found");
    }

    this.analytics.track({
      event: ANALYTICS_EVENTS.WALLET_UI_CLICKED,
    });

    try {
      const dataObject: Omit<AuthRequestPayload, "options"> & {
        options: SdkInitParams & {
          chains?: ChainsConfig;
          chainId: string;
          embeddedWalletAuth?: ProjectConfig["embeddedWalletAuth"];
          externalWalletAuth?: ProjectConfig["externalWalletAuth"];
          accountAbstractionConfig?: AccountAbstractionMultiChainConfig;
        };
      } = {
        actionType: AUTH_ACTIONS.LOGIN,
        options: {
          ...this.options,
          chains: this.options.chains,
          defaultChainId: this.options.chains?.[0]?.chainId ?? this.options.defaultChainId ?? "0x1",
          chainId: this.options.chains?.[0]?.chainId ?? this.options.defaultChainId ?? "0x1",
          accountAbstractionConfig: this.options.accountAbstractionConfig ?? undefined,
          embeddedWalletAuth: this.projectConfig.embeddedWalletAuth ?? undefined,
          externalWalletAuth: this.projectConfig.externalWalletAuth ?? undefined,
        },
        params: {},
      };

      const url = `${this.walletSdkUrl}/${path}`;
      const loginId = StorageManager.generateRandomSessionKey();
      await this.createLoginSession(loginId, dataObject);

      const sessionId = this.currentSessionId;
      const isSFA = await this.checkIsSFAFromStorage();

      // Wallet v5 session-manager rejects 0x-prefixed keys ("Bad private key: expected 32 bytes, got 0").
      // Staging still uses the original loginId; hash params are unprefixed for cross-version authorizeSession.
      const configParams: WalletLoginParams = {
        loginId: remove0x(loginId),
        sessionId: remove0x(sessionId),
        // SFA has no citadel token; wallet falls back to session-service auth.
        accessToken: isSFA ? undefined : ((await this.readAndCacheAccessToken()) ?? undefined),
        platform: "react-native",
        sessionNamespace: isSFA ? "sfa" : undefined,
        recordId: generateRecordId(),
        loginSource: WEB3AUTH_REACT_NATIVE_SOURCE,
      };

      const loginUrl = constructURL({
        baseURL: url,
        hash: { b64Params: jsonToBase64(configParams) },
      });

      this.webBrowser.openAuthSessionAsync(loginUrl, this.options.redirectUrl);
    } catch (e) {
      this.analytics.track({
        event: ANALYTICS_EVENTS.WALLET_SERVICES_FAILED,
        properties: getErrorAnalyticsProperties(e),
      });
      throw e;
    }
  }

  async request(method: string, params: unknown[], path: string = "wallet/request"): Promise<string> {
    if (!this.ready) throw InitializationError.notInitialized("Please call init first.");
    if (!this.currentSessionId) {
      throw LoginError.userNotLoggedIn();
    }

    if (!this.projectConfig?.chains) {
      throw InitializationError.invalidParams("Project config not found");
    }

    this.analytics.track({
      event: ANALYTICS_EVENTS.REQUEST_FUNCTION_STARTED,
    });

    const startTime = Date.now();

    try {
      const dataObject: Omit<AuthRequestPayload, "options"> & {
        options: SdkInitParams & {
          chains?: ChainsConfig;
          chainId: string;
          accountAbstractionConfig?: AccountAbstractionMultiChainConfig | null;
          embeddedWalletAuth?: ProjectConfig["embeddedWalletAuth"];
          externalWalletAuth?: ProjectConfig["externalWalletAuth"];
        };
      } = {
        actionType: AUTH_ACTIONS.LOGIN,
        options: {
          ...this.options,
          chains: this.options.chains,
          defaultChainId: this.options.chains?.[0]?.chainId ?? this.options.defaultChainId ?? "0x1",
          chainId: this.options.chains?.[0]?.chainId ?? this.options.defaultChainId ?? "0x1",
          accountAbstractionConfig: this.options.accountAbstractionConfig,
          embeddedWalletAuth: this.projectConfig.embeddedWalletAuth ?? undefined,
          externalWalletAuth: this.projectConfig.externalWalletAuth ?? undefined,
        },
        params: {},
      };

      const url = `${this.walletSdkUrl}/${path}`;
      const loginId = StorageManager.generateRandomSessionKey();
      await this.createLoginSession(loginId, dataObject);

      const sessionId = this.currentSessionId;
      const isSFA = await this.checkIsSFAFromStorage();
      // See launchWalletServices: unprefixed ids for wallet session-manager compatibility.
      const configParams: WalletLoginParams = {
        loginId: remove0x(loginId),
        sessionId: remove0x(sessionId),
        accessToken: isSFA ? undefined : ((await this.readAndCacheAccessToken()) ?? undefined),
        request: {
          method,
          params,
        },
        platform: "react-native",
        sessionNamespace: isSFA ? "sfa" : undefined,
        recordId: generateRecordId(),
        loginSource: WEB3AUTH_REACT_NATIVE_SOURCE,
      };

      const loginUrl = constructURL({
        baseURL: url,
        hash: { b64Params: jsonToBase64(configParams) },
      });

      const result = await this.webBrowser.openAuthSessionAsync(loginUrl, this.options.redirectUrl);
      if (result.type !== "success" || !result.url) {
        log.error(`[Web3Auth] login flow failed with error type ${result.type}`);
        throw LoginError.loginFailed(`login flow failed with error type ${result.type}`);
      }

      const { success, result: requestResult, error } = getHashQueryParams(result.url);
      if (error || success === "false" || !success) {
        throw RequestError.fromCode(5000, error);
      }

      this.analytics.track({
        event: ANALYTICS_EVENTS.REQUEST_FUNCTION_COMPLETED,
        properties: {
          duration: Date.now() - startTime,
        },
      });

      if (requestResult === undefined) throw RequestError.fromCode(5000, "Request result is missing");
      return requestResult;
    } catch (e) {
      this.analytics.track({
        event: ANALYTICS_EVENTS.REQUEST_FUNCTION_FAILED,
        properties: {
          ...getErrorAnalyticsProperties(e),
          duration: Date.now() - startTime,
        },
      });
      throw e;
    }
  }

  async enableMFA(): Promise<boolean> {
    if (!this.ready) throw InitializationError.notInitialized("Please call init first.");
    if (!this.currentSessionId) {
      throw LoginError.userNotLoggedIn();
    }
    const generation = this.sessionGeneration;
    await this.refreshSession();
    if (this.state.userInfo?.isMfaEnabled) {
      throw LoginError.mfaAlreadyEnabled();
    }

    this.analytics.track({
      event: ANALYTICS_EVENTS.MFA_ENABLEMENT_STARTED,
      properties: {
        connector: "auth",
      },
    });

    try {
      const authConnection = this.state.userInfo?.authConnection;
      if (!authConnection) throw InitializationError.invalidParams("authConnection is required");
      const loginParams: SdkLoginParams = {
        authConnection,
        mfaLevel: MFA_LEVELS.MANDATORY,
        extraLoginOptions: {
          login_hint: this.state.userInfo?.userId,
        },
      };

      const dataObject: AuthRequestPayload = {
        actionType: AUTH_ACTIONS.ENABLE_MFA,
        options: this.options,
        params: {
          ...loginParams,
          mfaLevel: "mandatory",
        },
        sessionId: this.currentSessionId,
        accessToken: (await this.readAndCacheAccessToken()) ?? undefined,
      };

      const result = await this.authHandler(`${this.baseUrl}/start`, dataObject);

      if (result.type !== "success" || !result.url) {
        log.error(`[Web3Auth] enableMFA flow failed with error type ${result.type}`);
        throw LoginError.loginFailed(`enableMFA flow failed with error type ${result.type}`);
      }

      const { sessionId, accessToken, refreshToken, idToken, error } = getHashQueryParams(result.url);
      if (error || !sessionId) {
        throw LoginError.loginFailed(error || "SessionId is missing");
      }

      await this.setCitadelTokens(generation, {
        sessionId: add0x(sessionId),
        accessToken: accessToken || "",
        refreshToken: refreshToken || "",
        idToken: idToken || "",
      });
      this.assertNotLoggedOut(generation);
      this.currentSessionId = sessionId;

      await this.refreshSession();

      await this.runTrackedSessionWork(generation, () => this.saveSessionShare());
      this.assertNotLoggedOut(generation);

      this.analytics.track({
        event: ANALYTICS_EVENTS.MFA_ENABLEMENT_COMPLETED,
        properties: {
          connector: "auth",
        },
      });

      return Boolean(this.state.userInfo?.isMfaEnabled);
    } catch (e) {
      this.analytics.track({
        event: ANALYTICS_EVENTS.MFA_ENABLEMENT_FAILED,
        properties: getErrorAnalyticsProperties(e),
      });
      throw e;
    }
  }

  async manageMFA(): Promise<void> {
    if (!this.ready) throw InitializationError.notInitialized("Please call init first.");
    if (!this.currentSessionId) {
      throw LoginError.userNotLoggedIn();
    }
    const generation = this.sessionGeneration;
    await this.refreshSession();
    // manageMFA requires MFA already enabled; use enableMFA() first when it is not.
    if (!this.state.userInfo?.isMfaEnabled) {
      throw LoginError.mfaNotEnabled();
    }

    this.analytics.track({
      event: ANALYTICS_EVENTS.MFA_MANAGEMENT_SELECTED,
      properties: {
        connector: "auth",
      },
    });
    try {
      const authConnection = this.state.userInfo?.authConnection;
      if (!authConnection) throw InitializationError.invalidParams("authConnection is required");
      const loginParams: SdkLoginParams = {
        authConnection,
        mfaLevel: MFA_LEVELS.MANDATORY,
        extraLoginOptions: {
          login_hint: this.state.userInfo?.userId,
        },
        dappUrl: this.options.redirectUrl,
      };

      // Pre-generate IDs so appState can embed them (authHandler generates IDs after the payload is built).
      const loginId = StorageManager.generateRandomSessionKey();
      const recordId = generateRecordId();

      // Dashboard is the MFA UI redirect; the browser session still returns to the dapp redirectUrl.
      const dataObject: AuthRequestPayload = {
        actionType: AUTH_ACTIONS.MANAGE_MFA,
        options: {
          ...this.options,
          redirectUrl: `${this.dashboardUrl}/wallet/account`,
        },
        params: {
          ...loginParams,
          mfaLevel: "mandatory",
          appState: jsonToBase64({ loginId, recordId }),
        },
        sessionId: this.currentSessionId,
        accessToken: (await this.readAndCacheAccessToken()) ?? undefined,
      };

      const result = await this.openAuthSession(`${this.baseUrl}/start`, dataObject, {
        loginId,
        recordId,
      });

      if (result.type !== "success" || !result.url) {
        log.error(`[Web3Auth] manageMFA flow failed with error type ${result.type}`);
        throw LoginError.loginFailed(`manageMFA flow failed with error type ${result.type}`);
      }

      const { sessionId, accessToken, refreshToken, idToken, error } = getHashQueryParams(result.url);
      if (error) {
        throw LoginError.loginFailed(error);
      }
      if (sessionId) {
        await this.setCitadelTokens(generation, {
          sessionId: add0x(sessionId),
          accessToken: accessToken || "",
          refreshToken: refreshToken || "",
          idToken: idToken || "",
        });
        this.assertNotLoggedOut(generation);
        this.currentSessionId = sessionId;
        await this.refreshSession();
      } else if (!this.isCurrentSessionGeneration(generation)) {
        await this.rejectSupersededCitadelCallback({ accessToken, refreshToken });
      }

      this.analytics.track({
        event: ANALYTICS_EVENTS.MFA_MANAGEMENT_COMPLETED,
        properties: {
          connector: "auth",
        },
      });
    } catch (e) {
      this.analytics.track({
        event: ANALYTICS_EVENTS.MFA_MANAGEMENT_FAILED,
        properties: getErrorAnalyticsProperties(e),
      });
      throw e;
    }
  }

  public userInfo(): State["userInfo"] {
    if (this.connected) {
      return this.state.userInfo;
    }
    throw LoginError.userNotLoggedIn();
  }

  public async getAccessToken(): Promise<string> {
    if (!this.currentSessionId) throw LoginError.userNotLoggedIn();
    // May come from KeyStore or a custom accessTokenProvider — keep sync getter in sync.
    const token = await this.readAndCacheAccessToken();
    // SFA sessions live on session-service and have no citadel access token.
    if (!token) throw LoginError.userNotLoggedIn();
    return token;
  }

  public async getAuthTokenInfo(): Promise<AuthTokenInfo> {
    if (!this.currentSessionId) throw LoginError.userNotLoggedIn();

    const trackData = { connector: "auth" };
    try {
      this.analytics.track({
        event: ANALYTICS_EVENTS.IDENTITY_TOKEN_STARTED,
        properties: trackData,
      });
      // Citadel-stored idToken is authoritative; fall back to session state for SFA.
      const idToken = await this.readAndCacheIdToken();
      this.analytics.track({
        event: ANALYTICS_EVENTS.IDENTITY_TOKEN_COMPLETED,
        properties: trackData,
      });
      return { idToken };
    } catch (e) {
      this.analytics.track({
        event: ANALYTICS_EVENTS.IDENTITY_TOKEN_FAILED,
        properties: {
          ...trackData,
          ...getErrorAnalyticsProperties(e),
        },
      });
      throw e;
    }
  }

  /** @deprecated Use {@link getAuthTokenInfo} instead. */
  public async getIdentityToken(): Promise<string | null> {
    const { idToken } = await this.getAuthTokenInfo();
    return idToken;
  }

  public async refreshSession(): Promise<void> {
    if (this.pendingCleanup || this.localCleanupRequired) {
      await this.runSessionCleanup(false);
      throw LoginError.userNotLoggedIn();
    }
    const result = await this.getPendingAuthorization();
    if (!this.pendingCleanup) {
      if (result.status === "authorized") return;
      if ("tokenReadError" in result) throw result.tokenReadError;
      this.sessionGeneration += 1;
    }
    await this.runSessionCleanup(false);
    throw LoginError.userNotLoggedIn();
  }

  public async connectTo(loginParams: SdkLoginParams): Promise<Connection | null> {
    if (!this.ready) throw InitializationError.notInitialized("Please call init first.");
    const generation = ++this.sessionGeneration;
    await this.runSessionCleanup();
    if (!this.commonJRPCProvider) await this.setupCommonJRPCProvider();
    this.assertNotLoggedOut(generation);

    const isSFA = !!loginParams.idToken;

    let connection: Connection | null = null;
    if (isSFA) {
      const idToken = loginParams.idToken;
      const authConnectionId = loginParams.authConnectionId;
      if (!idToken) throw InitializationError.invalidParams("idToken is required");
      if (!authConnectionId) throw InitializationError.invalidParams("authConnectionId is required");
      // Keep citadel sessionManager intact; SFA uses its own StorageManager on session-service.
      this.sfaSessionManager = this.createSfaSessionManager();
      if (loginParams.groupedAuthConnectionId) {
        const aggregateLoginParams: SdkLoginParams = {
          authConnection: AUTH_CONNECTION.CUSTOM,
          authConnectionId: loginParams.groupedAuthConnectionId,
          idToken,
        };
        const subVerifierInfoArray: SubVerifierInfo[] = [
          {
            verifier: authConnectionId,
            idToken,
          },
        ];
        connection = await this.connect(aggregateLoginParams, generation, subVerifierInfoArray);
      } else {
        connection = await this.connect(loginParams, generation);
      }
    } else {
      connection = await this.login(loginParams, generation);
    }

    this.assertNotLoggedOut(generation);
    this._connection = connection;
    if (this.connected) this.emit("connected");
    return connection;
  }

  public setAnalyticsProperties(properties: Record<string, unknown>) {
    this.analytics.setGlobalProperties(properties);
  }

  protected initCachedChainId() {
    // init chainId using cached chainId if it exists and is valid, otherwise use the defaultChainId or the first chain
    const cachedChainId = this.currentChainId;
    const chains = this.options.chains;
    if (!chains || chains.length === 0) throw InitializationError.invalidParams("chains are required");
    const firstChain = chains[0];
    if (!firstChain) throw InitializationError.invalidParams("chains are required");
    const isCachedChainIdValid = cachedChainId && chains.some((chain) => chain.chainId === cachedChainId);
    if (this.options.defaultChainId && !isHexStrict(this.options.defaultChainId))
      throw InitializationError.invalidParams("Please provide a valid defaultChainId in constructor");
    const currentChainId = isCachedChainIdValid ? cachedChainId : this.options.defaultChainId || firstChain.chainId;
    this.updateState({ ...this.state, currentChainId });
  }

  protected initChainsConfig(projectConfig: ProjectConfig) {
    // merge chains from project config with core options, core options chains will take precedence over project config chains
    const chainMap = new Map<string, ProviderConfig>();
    const allChains = [...(projectConfig.chains || []), ...(this.options.chains || [])];
    for (const chain of allChains) {
      const existingChain = chainMap.get(chain.chainId);
      if (!existingChain) chainMap.set(chain.chainId, chain);
      else chainMap.set(chain.chainId, { ...existingChain, ...chain });
    }
    this.options.chains = Array.from(chainMap.values());

    // validate chains and namespaces
    if (this.options.chains.length === 0) {
      log.error("chain info not found. Please configure chains on dashboard at https://dashboard.web3auth.io");
      throw InitializationError.invalidParams("Please configure chains on dashboard at https://dashboard.web3auth.io");
    }
    const validChainNamespaces = new Set(Object.values(CHAIN_NAMESPACES));
    for (const chain of this.options.chains) {
      if (!chain.chainNamespace || !validChainNamespaces.has(chain.chainNamespace)) {
        log.error(`Please provide a valid chainNamespace in chains for chain ${chain.chainId}`);
        throw InitializationError.invalidParams(`Please provide a valid chainNamespace in chains for chain ${chain.chainId}`);
      }
      if (chain.chainNamespace !== CHAIN_NAMESPACES.OTHER && !isHexStrict(chain.chainId)) {
        log.error(`Please provide a valid chainId in chains for chain ${chain.chainId}`);
        throw InitializationError.invalidParams(`Please provide a valid chainId as hex string in chains for chain ${chain.chainId}`);
      }
      if (chain.chainNamespace !== CHAIN_NAMESPACES.OTHER) {
        try {
          new URL(chain.rpcTarget);
        } catch (error) {
          // TODO: add support for chain.wsTarget
          log.error(`Please provide a valid rpcTarget in chains for chain ${chain.chainId}`, error);
          throw InitializationError.invalidParams(`Please provide a valid rpcTarget in chains for chain ${chain.chainId}`);
        }
      }
    }

    // if AA is enabled and smart account is not 7702, validate AA-supported chains/bundlers
    const is7702SmartAccount = this.options.accountAbstractionConfig?.smartAccountEipStandard === SMART_ACCOUNT_EIP_STANDARD.EIP_7702;
    if (this.options.accountAbstractionConfig && !is7702SmartAccount) {
      // write a for loop over accountAbstractionConfig.chains and check if the chainId is valid
      const aaChains = this.options.accountAbstractionConfig.chains;
      if (!aaChains || aaChains.length === 0) {
        log.error("Please configure chains for smart accounts on dashboard at https://dashboard.web3auth.io");
        throw InitializationError.invalidParams("Please configure chains for smart accounts on dashboard at https://dashboard.web3auth.io");
      }
      for (const chain of aaChains) {
        if (!chain || !isHexStrict(chain.chainId)) {
          log.error(`Please provide a valid chainId in accountAbstractionConfig.chains for chain ${chain?.chainId}`);
          throw InitializationError.invalidParams(`Please provide a valid chainId in accountAbstractionConfig.chains for chain ${chain?.chainId}`);
        }
        const bundlerUrl = chain.bundlerConfig?.url;
        try {
          if (bundlerUrl === undefined) throw new TypeError("bundlerConfig.url is missing");
          new URL(bundlerUrl);
        } catch (error) {
          log.error(`Please provide a valid bundlerConfig.url in accountAbstractionConfig.chains for chain ${chain.chainId}`, error);
          throw InitializationError.invalidParams(
            `Please provide a valid bundlerConfig.url in accountAbstractionConfig.chains for chain ${chain.chainId}`
          );
        }
        if (!chainMap.has(chain.chainId)) {
          log.error(`Please provide chain config for AA chain in accountAbstractionConfig.chains for chain ${chain.chainId}`);
          throw InitializationError.invalidParams(
            `Please provide chain config for AA chain in accountAbstractionConfig.chains for chain ${chain.chainId}`
          );
        }
      }
      // const aaSupportedChainIds = new Set(
      //   this.coreOptions.accountAbstractionConfig?.chains
      //     ?.filter((chain) => chain.chainId && chain.bundlerConfig?.url)
      //     .map((chain) => chain.chainId) || []
      // );
      // this.coreOptions.chains = this.coreOptions.chains.filter(
      //   (chain) => chain.chainNamespace !== CHAIN_NAMESPACES.EIP155 || aaSupportedChainIds.has(chain.chainId)
      // );
      // if (this.coreOptions.chains.length === 0) {
      //   log.error("Account Abstraction is enabled but no supported chains found");
      //   throw WalletInitializationError.invalidParams("Account Abstraction is enabled but no supported chains found");
      // }
    }
  }

  protected initAccountAbstractionConfig(projectConfig?: ProjectConfig) {
    const isAAEnabled = Boolean(this.options.accountAbstractionConfig || projectConfig?.smartAccounts);
    if (!isAAEnabled) return;

    // merge smart account config from project config with core options, core options will take precedence over project config
    const { walletScope, eipStandard, ...configWithoutWalletScope } = (projectConfig?.smartAccounts || {}) as SmartAccountsConfig;
    const aaChainMap = new Map<string, NonNullable<AccountAbstractionMultiChainConfig["chains"]>[number]>();
    const allAaChains = [...(configWithoutWalletScope?.chains || []), ...(this.options.accountAbstractionConfig?.chains || [])];
    for (const chain of allAaChains) {
      const existingChain = aaChainMap.get(chain.chainId);
      if (!existingChain) aaChainMap.set(chain.chainId, chain);
      else aaChainMap.set(chain.chainId, { ...existingChain, ...chain });
    }

    const mergedAaConfig = deepmerge(configWithoutWalletScope || {}, this.options.accountAbstractionConfig || {});
    this.options.accountAbstractionConfig =
      this.options.accountAbstractionConfig === null
        ? undefined
        : {
            ...mergedAaConfig,
            smartAccountEipStandard: mergedAaConfig.smartAccountEipStandard !== undefined ? mergedAaConfig.smartAccountEipStandard : eipStandard,
            chains: Array.from(aaChainMap.values()),
          };

    // if eipStandard is 7702, validate smart account type
    const { smartAccountEipStandard, smartAccountType } = (this.options.accountAbstractionConfig || {}) as {
      smartAccountEipStandard?: string;
      smartAccountType?: string;
    };
    const is7702SmartAccount = smartAccountEipStandard === SMART_ACCOUNT_EIP_STANDARD.EIP_7702;
    if (is7702SmartAccount && smartAccountType && !(EIP7702_SUPPORTED_SMART_ACCOUNT_TYPES as readonly string[]).includes(smartAccountType)) {
      throw InitializationError.invalidParams(
        `Smart account type "${smartAccountType}" does not support EIP-7702. Supported: ${EIP7702_SUPPORTED_SMART_ACCOUNT_TYPES.join(", ")}`
      );
    }

    // determine if we should use AA with external wallet
    if (this.options.useAAWithExternalWallet === undefined) {
      this.options.useAAWithExternalWallet = walletScope === SMART_ACCOUNT_WALLET_SCOPE.ALL;
    }
  }

  protected initSessionTimeConfig(projectConfig: ProjectConfig) {
    if (this.options.sessionTime) return;
    if (projectConfig.sessionTime) {
      this.options.sessionTime = projectConfig.sessionTime;
      return;
    }
    this.options.sessionTime = 86400;
  }

  protected async getWallet(privateKey: string): Promise<Connection> {
    if (this.currentChainNamespace === CHAIN_NAMESPACES.SOLANA) {
      const solanaChainConfigs = (this.options.chains || []).filter((chain) => chain.chainNamespace === CHAIN_NAMESPACES.SOLANA);
      const solanaWallet = await createNativeSolanaWallet({
        privateKey,
        solanaChainConfigs,
        // Fallback when Wallet Standard callers omit `chain`; preferred path uses chain config rpcTarget.
        getRpcUrl: () => this.currentChain?.rpcTarget,
      });
      return {
        ethereumProvider: null,
        solanaWallet,
        connectorName: WALLET_CONNECTORS.AUTH,
        connectorNamespace: CONNECTOR_NAMESPACES.SOLANA,
      };
    }

    const commonProvider = this.commonJRPCProvider;
    const chain = this.currentChain;
    if (!chain) throw InitializationError.invalidParams("current chain is required");
    const eoaProvider = new EthereumPrivateKeyProvider({
      config: {
        keyExportEnabled: this.projectConfig?.enableKeyExport,
        chainConfig: chain,
      },
    });
    await eoaProvider.setupProvider(privateKey);

    // EIP-155: optional AA wrapping, then expose the common EIP-1193 proxy.
    const chainNamespace = this.currentChainNamespace;
    let ethereumProvider: IProvider = eoaProvider;
    if (chainNamespace === CHAIN_NAMESPACES.EIP155) {
      const is7702SmartAccount = this.options.accountAbstractionConfig?.smartAccountEipStandard === SMART_ACCOUNT_EIP_STANDARD.EIP_7702;
      // EIP-7702 uses EOA + 5792/7702 RPC only; skip ERC-4337 AA provider wrapping
      if (this.options.accountAbstractionConfig && !is7702SmartAccount) {
        const aaChainIds = new Set(this.options.accountAbstractionConfig?.chains?.map((chain) => chain.chainId) || []);
        const configuredChains = this.options.chains;
        if (!configuredChains) throw InitializationError.invalidParams("chains are required");
        ethereumProvider = await accountAbstractionProvider({
          accountAbstractionConfig: this.options.accountAbstractionConfig,
          provider: eoaProvider,
          chain,
          chains: configuredChains.filter((configuredChain) => aaChainIds.has(configuredChain.chainId)),
        });
      }
    }

    if (commonProvider !== this.commonJRPCProvider) throw LoginError.userNotLoggedIn();
    commonProvider?.updateProviderEngineProxy(ethereumProvider);
    return {
      ethereumProvider: commonProvider ?? ethereumProvider,
      solanaWallet: null,
      connectorName: WALLET_CONNECTORS.AUTH,
      // CONNECTOR_NAMESPACES has no OTHER; preserve the chain namespace at runtime.
      connectorNamespace: chainNamespace as ConnectorNamespaceType,
    };
  }

  protected initWalletServicesConfig(projectConfig: ProjectConfig) {
    const { enableKeyExport, walletUi } = projectConfig;
    const {
      enablePortfolioWidget = false,
      enableTokenDisplay = true,
      enableNftDisplay = true,
      enableWalletConnect = true,
      enableBuyButton = true,
      enableSendButton = true,
      enableSwapButton = true,
      enableReceiveButton = true,
      enableShowAllTokensButton = true,
      enableConfirmationModal = false,
      enableDefiPositionsDisplay = true,
      portfolioWidgetPosition = "bottom-left",
      defaultPortfolio = "token",
    } = walletUi || {};
    const projectConfigWhiteLabel = {
      showWidgetButton: enablePortfolioWidget,
      hideNftDisplay: !enableNftDisplay,
      hideTokenDisplay: !enableTokenDisplay,
      hideTransfers: !enableSendButton,
      hideTopup: !enableBuyButton,
      hideReceive: !enableReceiveButton,
      hideSwap: !enableSwapButton,
      hideShowAllTokens: !enableShowAllTokensButton,
      hideWalletConnect: !enableWalletConnect,
      hideDefiPositionsDisplay: !enableDefiPositionsDisplay,
      buttonPosition: portfolioWidgetPosition,
      defaultPortfolio,
    };
    const whiteLabel = merge(projectConfigWhiteLabel, this.options.walletServicesConfig?.whiteLabel || {});
    const confirmationStrategy = this.options.walletServicesConfig?.confirmationStrategy ?? (enableConfirmationModal ? "modal" : "auto-approve");
    const isKeyExportEnabled = this.options.walletServicesConfig?.enableKeyExport ?? enableKeyExport ?? true;
    this.options.walletServicesConfig = {
      ...this.options.walletServicesConfig,
      loginMode: this.options.walletServicesConfig?.loginMode ?? "embed",
      confirmationStrategy,
      whiteLabel: {
        ...whiteLabel,
        logoLight: whiteLabel?.logoLight || "",
        logoDark: whiteLabel?.logoDark || "",
      },
      enableKeyExport: isKeyExportEnabled,
    };
  }

  protected async setupCommonJRPCProvider() {
    const chain = this.currentChain;
    const chains = this.options.chains;
    if (!chain || !chains) throw InitializationError.invalidParams("chain config is required");
    const provider = await CommonJRPCProvider.getProviderInstance({ chain, chains });
    provider.on("chainChanged", this.onProviderChainChanged);
    this.commonJRPCProvider = provider;
  }

  private isShareAlias(alias: string | null | undefined): alias is string {
    // Historical verifier aliases are raw; compare the actual native key shape.
    if (!alias) return false;
    const nativeAlias = sanitizeKey(alias);
    return !this.sessionStorageAliases.some((key) => sanitizeKey(key) === nativeAlias);
  }

  private readonly onProviderChainChanged = (chainId: string) => this.setCurrentChain(chainId);

  private runSessionCleanup(trackAnalytics = true): Promise<boolean> {
    this.pendingCleanup ??= this.drainSessionWork()
      .then(() => this.cleanupSessionIfNeeded(trackAnalytics))
      .finally(() => {
        this.pendingCleanup = undefined;
      });
    return this.pendingCleanup;
  }

  private async cleanupSessionIfNeeded(trackAnalytics: boolean): Promise<boolean> {
    const active = Boolean(this.currentSessionId);
    if (!active && !this.localCleanupRequired && !(await this.hasSessionResidue())) {
      this.failedAuthorization = undefined;
      return false;
    }

    if (trackAnalytics) this.analytics.track({ event: ANALYTICS_EVENTS.LOGOUT_STARTED });
    try {
      const authorization = (await this.pendingAuthorization) ?? this.failedAuthorization;
      this.failedAuthorization = undefined;
      const unavailable = authorization?.status === "unavailable" ? authorization : undefined;
      // A retry after an interrupted (possibly unbound) cleanup is local-only.
      const canRevoke =
        !this.localCleanupRequired &&
        authorization?.status !== "unbound" &&
        (await this.readCleanupEvidence(CLEANUP_STORAGE_KEYS.CLEANUP_PENDING, this.cleanupStorage)) === null;
      await this.finishLocalSessionCleanup({
        beforeErase: canRevoke ? () => this.revokeSessionCredentials(active && !unavailable, unavailable?.citadelBeforeAuthorize) : undefined,
      });
      if (trackAnalytics) this.analytics.track({ event: ANALYTICS_EVENTS.LOGOUT_COMPLETED });
      return true;
    } catch (e) {
      if (trackAnalytics) this.analytics.track({ event: ANALYTICS_EVENTS.LOGOUT_FAILED, properties: getErrorAnalyticsProperties(e) });
      throw e;
    }
  }

  private isCurrentSessionGeneration(generation: number): boolean {
    return generation === this.sessionGeneration;
  }

  private assertNotLoggedOut(generation: number): void {
    if (!this.isCurrentSessionGeneration(generation)) throw LoginError.userNotLoggedIn();
  }

  private runTrackedSessionWork(generation: number, work: () => Promise<void>): Promise<void> {
    this.assertNotLoggedOut(generation);
    if (this.pendingCleanup || this.localCleanupRequired) throw LoginError.userNotLoggedIn();
    const pending = work().finally(async () => {
      await this.storageAdapter.drainWrites();
      this.pendingSessionWork.delete(pending);
    });
    this.pendingSessionWork.add(pending);
    return pending;
  }

  private async drainSessionWork(): Promise<void> {
    await Promise.allSettled(this.pendingSessionWork);
    await this.storageAdapter.drainWrites();
  }

  private async readCleanupEvidence(key: string, storage = this.storageAdapter): Promise<string | null | undefined> {
    try {
      return await storage.get(key);
    } catch (e) {
      // An unreadable alias is not evidence of ownership or absence.
      log.error("Error reading session cleanup evidence: ", e);
      return undefined;
    }
  }

  private async readCitadelCredentials(): Promise<CitadelCredentials> {
    const [accessToken, refreshToken] = await Promise.all([
      this.readCleanupEvidence(this.citadelStorageAlias(STORAGE_KEYS.ACCESS_TOKEN)),
      this.readCleanupEvidence(this.citadelStorageAlias(STORAGE_KEYS.REFRESH_TOKEN)),
    ]);
    return { accessToken, refreshToken };
  }

  private async revokeSessionCredentials(allowActiveHosted: boolean, beforeAuthorize?: CitadelCredentials): Promise<void> {
    const [binding, sfaId, citadelId, current] = await Promise.all([
      this.readCleanupEvidence(SESSION_STORAGE_KEYS.CLIENT_ID),
      this.readCleanupEvidence(SESSION_STORAGE_KEYS.SFA_SESSION_ID),
      this.readCleanupEvidence(this.citadelStorageAlias(STORAGE_KEYS.SESSION_ID)),
      this.readCitadelCredentials(),
    ]);
    if (binding !== this.options.clientId) return;

    // Only fall back if authorize cleared the entire token pair, not if a fresh read failed.
    const { accessToken, refreshToken } =
      current.accessToken === null && current.refreshToken === null && beforeAuthorize ? beforeAuthorize : current;

    if (isSessionHandle(sfaId)) {
      try {
        const manager = this.sfaSessionManager ?? this.createSfaSessionManager();
        manager.setSessionId(add0x(sfaId));
        await manager.invalidateSession();
      } catch (e) {
        log.error("Error during SFA session logout: ", e);
      }
    }

    try {
      const activeHosted = allowActiveHosted && this.activeSessionBackend === "citadel" && sfaId === null;
      const matchingHandle = isSessionHandle(citadelId) && this.currentSessionId !== null && add0x(citadelId) === add0x(this.currentSessionId);
      const hasStoredCredential = Boolean(accessToken?.trim() || refreshToken?.trim());
      const canUseActiveManager = activeHosted && matchingHandle && accessToken !== undefined && refreshToken !== undefined;
      if (canUseActiveManager && (hasStoredCredential || this.options.accessTokenProvider)) {
        // The active manager retains its logout/refresh ordering and the supported app callback.
        await this.sessionManager.logout();
      } else {
        await this.revokeCitadelSnapshot({ accessToken, refreshToken });
      }
    } catch (e) {
      log.error("Error during Citadel session logout: ", e);
    }
  }

  private async revokeCitadelSnapshot({ accessToken, refreshToken }: CitadelCredentials): Promise<void> {
    if (!accessToken?.trim() && !refreshToken?.trim()) return;
    const storage = new MemoryStorage();
    if (accessToken?.trim()) await storage.set(this.citadelStorageAlias(STORAGE_KEYS.ACCESS_TOKEN), accessToken);
    if (refreshToken?.trim()) await storage.set(this.citadelStorageAlias(STORAGE_KEYS.REFRESH_TOKEN), refreshToken);
    await this.createSessionManager(storage).logout();
  }

  private emit(event: "connected" | "disconnected"): void {
    this._listeners.get(event)?.forEach((l) => l());
  }

  private async login(loginParams: SdkLoginParams, generation: number): Promise<Connection | null> {
    if (!this.options.redirectUrl) throw InitializationError.invalidParams("redirectUrl is required");
    if (!loginParams.authConnection) throw InitializationError.invalidParams("authConnection is required");

    const analyticsProperties = {
      connector: "auth",
      auth_connection: loginParams.authConnection,
      auth_connection_id: loginParams.authConnectionId,
      group_auth_connection_id: loginParams.groupedAuthConnectionId,
      chain_id: this.options.defaultChainId,
      dapp_url: loginParams.dappUrl,
      chains: this.options.chains?.map((chain) => chain.chainId),
    };
    this.analytics.track({
      event: ANALYTICS_EVENTS.CONNECTION_STARTED,
      properties: analyticsProperties,
    });

    try {
      // Do not attach a historical share just because its verifier matches the
      // next login. The browser has not identified the incoming user yet.
      const dataObject: AuthRequestPayload = {
        actionType: AUTH_ACTIONS.LOGIN,
        options: this.options,
        params: loginParams,
      };

      const result = await this.authHandler(`${this.baseUrl}/start`, dataObject);

      if (result.type !== "success" || !result.url) {
        log.error(`[Web3Auth] login flow failed with error type ${result.type}`);
        throw LoginError.loginFailed(`login flow failed with error type ${result.type}`);
      }

      // Persist citadel tokens from the v11 redirect; do not write a legacy KeyStore "sessionId".
      const { sessionId, accessToken, refreshToken, idToken, error } = getHashQueryParams(result.url);
      if (error || !sessionId) {
        throw LoginError.loginFailed(error || "SessionId is missing");
      }

      await this.setCitadelTokens(generation, {
        sessionId: add0x(sessionId),
        accessToken: accessToken || "",
        refreshToken: refreshToken || "",
        idToken: idToken || "",
      });
      this.assertNotLoggedOut(generation);
      this.currentSessionId = sessionId;

      await this.refreshSession();

      await this.runTrackedSessionWork(generation, () => this.saveSessionShare());
      this.assertNotLoggedOut(generation);

      const finalPrivKey = this.getFinalPrivKey();
      if (!finalPrivKey) throw LoginError.loginFailed("final private key not found");
      const connection = await this.getWallet(finalPrivKey);

      this.analytics.track({
        event: ANALYTICS_EVENTS.CONNECTION_COMPLETED,
        properties: analyticsProperties,
      });

      return connection;
    } catch (e) {
      this.analytics.track({
        event: ANALYTICS_EVENTS.CONNECTION_FAILED,
        properties: {
          ...analyticsProperties,
          ...getErrorAnalyticsProperties(e),
        },
      });
      throw e;
    }
  }

  private clearLocalSessionState(): void {
    const wasConnected = this.connected;
    const oldProvider = this.commonJRPCProvider;
    const currentChainId = this.currentChainId;
    this.currentSessionId = null;
    this.activeSessionBackend = undefined;
    this.failedAuthorization = undefined;
    this._connection = null;
    this.updateState({ currentChainId });
    this.commonJRPCProvider = undefined;
    this.sfaSessionManager = undefined;
    this.sessionManager = this.createSessionManager();

    // Detach only the SDK's own listener; integrations own their listeners.
    oldProvider?.removeListener("chainChanged", this.onProviderChainChanged);
    if (wasConnected) this.emit("disconnected");
  }

  /**
   * Handle user SFA login.
   * @param loginParams - The login parameters.
   * @param subVerifierInfoArray - The sub-verifier information array.
   * @returns The connected user information.
   */
  private async connect(loginParams: SdkLoginParams, generation: number, subVerifierInfoArray?: SubVerifierInfo[]): Promise<Connection | null> {
    const { idToken, authConnectionId } = loginParams;
    if (!idToken) throw InitializationError.invalidParams("idToken is required");
    if (!authConnectionId) throw InitializationError.invalidParams("authConnectionId is required");
    const torusKey = await this.getTorusKey(loginParams, subVerifierInfoArray);
    const privateKey = torusKey.finalKeyData?.privKey ?? torusKey.oAuthKeyData?.privKey;
    if (!privateKey) throw LoginError.loginFailed("final private key not found");
    const decodedUserInfo = jwtDecode<JwtPayload & { email?: string; name?: string; nickname?: string; picture?: string; user_id?: string }>(idToken);
    const userId = decodedUserInfo.user_id;
    if (!userId) throw InitializationError.invalidParams("user_id is required");
    const userInfo: AuthUserInfo = {
      email: decodedUserInfo.email,
      name: decodedUserInfo.name ?? decodedUserInfo.nickname,
      profileImage: decodedUserInfo.picture,
      userId,
      authConnectionId,
      authConnection: AUTH_CONNECTION.CUSTOM,
      groupedAuthConnectionId: loginParams.groupedAuthConnectionId,
      oAuthIdToken: idToken,
    };

    const signatures = this.getSessionSignatures(torusKey.sessionData);

    const authSessionData: AuthSessionData & ProjectBoundSessionData = {
      privKey: privateKey,
      userInfo,
      signatures,
      web3AuthClientId: this.options.clientId,
    };
    // SFA sessions are minted client-side on session-service and keyed in KeyStore for rehydrate.
    const sessionId = StorageManager.generateRandomSessionKey();
    this.assertNotLoggedOut(generation);
    const manager = this.sfaSessionManager!;
    manager.setSessionId(add0x(sessionId));
    await manager.createSession(authSessionData);
    if (!this.isCurrentSessionGeneration(generation)) {
      try {
        await manager.invalidateSession();
      } catch (e) {
        log.error("Error revoking superseded SFA session: ", e);
      }
      throw LoginError.userNotLoggedIn();
    }
    await this.runTrackedSessionWork(generation, async () => {
      await Promise.all([
        this.storageAdapter.set(SESSION_STORAGE_KEYS.SFA_SESSION_ID, sessionId),
        this.storageAdapter.set(SESSION_STORAGE_KEYS.IS_SFA, "true"),
        this.storageAdapter.set(SESSION_STORAGE_KEYS.CLIENT_ID, this.options.clientId),
      ]);
    });
    this.assertNotLoggedOut(generation);
    this.currentSessionId = sessionId;
    this.activeSessionBackend = "sfa";

    this.updateState({
      ...authSessionData,
      currentChainId: this.currentChainId,
      idToken: loginParams.idToken || null,
      accessToken: null,
      refreshToken: null,
    });

    const result = await this.getWallet(privateKey);
    return result;
  }

  private async getTorusKey(loginParams: SdkLoginParams, subVerifierInfoArray?: SubVerifierInfo[]) {
    const idToken = loginParams.idToken;
    const authConnectionId = loginParams.authConnectionId;
    const authConnection = loginParams.authConnection;
    if (!idToken) throw InitializationError.invalidParams("idToken is required");
    if (!authConnectionId) throw InitializationError.invalidParams("authConnectionId is required");
    if (!authConnection) throw InitializationError.invalidParams("authConnection is required");
    const userId = this.getUserIdFromJWT(idToken);
    const { torusNodeEndpoints, torusNodePub, torusIndexes } = await this.fetchNodeDetails.getNodeDetails({
      verifier: authConnectionId,
      verifierId: userId,
    });

    // Hermes-safe recordId so torus.js uses /v1/auth/audit instead of generating one via crypto.randomUUID.
    const recordId = generateRecordId();
    let retrieveSharesResponse: TorusKey;

    if (subVerifierInfoArray && subVerifierInfoArray.length > 0) {
      const aggregateIdTokenSeeds: string[] = [];
      const subVerifierIds: string[] = [];
      const verifyParams: { verifier_id: string; idtoken: string }[] = [];

      for (const subVerifierInfo of subVerifierInfoArray) {
        const subVerifierId = this.getUserIdFromJWT(subVerifierInfo.idToken);
        subVerifierIds.push(subVerifierId);
        aggregateIdTokenSeeds.push(subVerifierInfo.idToken);
        verifyParams.push({ verifier_id: userId, idtoken: subVerifierInfo.idToken });
      }

      aggregateIdTokenSeeds.sort();

      const verifierParams: AggregateVerifierParams = {
        verifier_id: userId,
        verify_params: verifyParams,
        sub_verifier_ids: subVerifierIds,
      };

      const separator = String.fromCharCode(29);
      const joined = aggregateIdTokenSeeds.join(separator);
      const aggregateIdToken = keccak256(Buffer.from(joined, "utf8")).replace(/^0x/, "");

      retrieveSharesResponse = await this.torusUtils.retrieveShares({
        endpoints: torusNodeEndpoints,
        nodePubkeys: torusNodePub,
        indexes: torusIndexes,
        verifier: authConnectionId,
        verifierParams: verifierParams,
        idToken: aggregateIdToken,
        recordId,
        authConnection,
      });
    } else {
      const verifierParams: VerifierParams = {
        verifier_id: userId,
      };
      retrieveSharesResponse = await this.torusUtils.retrieveShares({
        endpoints: torusNodeEndpoints,
        nodePubkeys: torusNodePub,
        indexes: torusIndexes,
        verifier: authConnectionId,
        verifierParams: verifierParams,
        idToken,
        recordId,
        authConnection,
      });
    }

    const isUpgraded = retrieveSharesResponse.metadata?.upgraded;
    if (isUpgraded) {
      throw LoginError.mfaAlreadyEnabled();
    }

    return retrieveSharesResponse;
  }

  private getSessionSignatures(sessionData: TorusKey["sessionData"]): string[] {
    return sessionData.sessionTokenData.filter((i) => Boolean(i)).map((session) => JSON.stringify({ data: session.token, sig: session.signature }));
  }

  private getUserIdFromJWT(token: string): string {
    const decoded = jwtDecode<JwtPayload & { user_id: string }>(token);
    return decoded["user_id"];
  }

  private setCurrentChain(chainId: string) {
    if (chainId === this.currentChainId) return;
    const chains = this.options.chains;
    if (!chains) throw InitializationError.invalidParams("chains are required");
    const newChain = chains.find((chain) => chain.chainId === chainId);
    if (!newChain) throw InitializationError.invalidParams(`Invalid chainId: ${chainId}`);
    this.updateState({ ...this.state, currentChainId: chainId });
  }

  private updateState(newState: State) {
    this.state = { ...newState };
  }

  private async applyAuthorizedSessionData(data: AuthSessionData): Promise<void> {
    this.updateState({
      ...data,
      currentChainId: this.currentChainId,
    });
    await this.syncSessionTokensToState();
  }

  private async rejectSupersededCitadelCallback(tokens: CitadelCredentials & { sessionId?: Hex }): Promise<never> {
    const matchesCurrent =
      this.activeSessionBackend === "citadel" &&
      ((tokens.sessionId && this.currentSessionId && tokens.sessionId === add0x(this.currentSessionId)) ||
        (tokens.accessToken && tokens.accessToken === this.state.accessToken) ||
        (tokens.refreshToken && tokens.refreshToken === this.state.refreshToken));
    if (!matchesCurrent) {
      try {
        await this.revokeCitadelSnapshot(tokens);
      } catch (e) {
        log.error("Error revoking superseded Citadel session: ", e);
      }
    }
    throw LoginError.userNotLoggedIn();
  }

  private async setCitadelTokens(
    generation: number,
    tokens: { sessionId: Hex; accessToken: string; refreshToken: string; idToken: string }
  ): Promise<void> {
    if (!this.isCurrentSessionGeneration(generation)) return this.rejectSupersededCitadelCallback(tokens);
    const replacingSfa = this.activeSessionBackend === "sfa";
    if (replacingSfa && !tokens.accessToken && !tokens.refreshToken) {
      throw LoginError.loginFailed("Hosted session credentials are missing");
    }
    await this.runTrackedSessionWork(generation, async () => {
      await this.storageAdapter.set(SESSION_STORAGE_KEYS.CLIENT_ID, this.options.clientId);
      await this.sessionManager.setTokens(tokens);
      if (replacingSfa) {
        // Restart must restore the hosted session before we retire the SFA session.
        await this.storageAdapter.remove(SESSION_STORAGE_KEYS.IS_SFA);
        try {
          await this.sfaSessionManager!.invalidateSession();
        } catch (e) {
          log.error("Error invalidating SFA session during hosted transition: ", e);
        }
        await this.storageAdapter.remove(SESSION_STORAGE_KEYS.SFA_SESSION_ID);
      }
    });
    this.assertNotLoggedOut(generation);
    if (replacingSfa) this.sfaSessionManager = undefined;
    this.activeSessionBackend = "citadel";
    this.updateState({
      ...this.state,
      accessToken: tokens.accessToken || null,
      refreshToken: tokens.refreshToken || null,
      idToken: tokens.idToken || this.state.userInfo?.idToken || null,
    });
  }

  private async syncSessionTokensToState(): Promise<void> {
    if (this.activeSessionBackend === "sfa") {
      this.updateState({
        ...this.state,
        idToken: this.state.userInfo?.oAuthIdToken || this.state.userInfo?.idToken || null,
        accessToken: null,
        refreshToken: null,
      });
      return;
    }

    const [accessToken, refreshToken, idToken] = await Promise.all([
      this.sessionManager.getAccessToken(),
      this.sessionManager.getRefreshToken(),
      this.sessionManager.getIdToken(),
    ]);

    this.updateState({
      ...this.state,
      accessToken: accessToken || null,
      refreshToken: refreshToken || null,
      idToken: idToken || this.state.userInfo?.idToken || null,
    });
  }

  /** Read access token from KeyStore/provider and mirror into sync getter state. */
  private async readAndCacheAccessToken(): Promise<string | null> {
    const { sessionManager, currentSessionId } = this;
    if (!currentSessionId) throw LoginError.userNotLoggedIn();
    const token = (await sessionManager.getAccessToken()) || null;
    this.assertSessionUnchanged(sessionManager, currentSessionId);
    if (this.state.accessToken !== token) {
      this.updateState({ ...this.state, accessToken: token });
    }
    return token;
  }

  /** Read id token from KeyStore (with SFA/userInfo fallbacks) and mirror into sync getter state. */
  private async readAndCacheIdToken(): Promise<string | null> {
    const { sessionManager, currentSessionId } = this;
    if (!currentSessionId) throw LoginError.userNotLoggedIn();
    const storedIdToken = await sessionManager.getIdToken();
    this.assertSessionUnchanged(sessionManager, currentSessionId);
    const idToken = storedIdToken || this.state.userInfo?.idToken || this.state.userInfo?.oAuthIdToken || null;
    if (this.state.idToken !== idToken) {
      this.updateState({ ...this.state, idToken });
    }
    return idToken;
  }

  private assertSessionUnchanged(manager: AuthSessionManager<AuthSessionData>, sessionId: string): void {
    // Reconnect can reuse a session ID; MFA can change it without replacing the manager.
    if (manager !== this.sessionManager || sessionId !== this.currentSessionId) throw LoginError.userNotLoggedIn();
  }

  private requireStorageServerUrl(): string {
    const storageServerUrl = this.options.storageServerUrl;
    if (!storageServerUrl) throw InitializationError.invalidParams("storageServerUrl is required");
    return storageServerUrl;
  }

  private async createLoginSession(loginId: Hex, data: AuthRequestPayload, timeout = 600): Promise<Hex> {
    if (!this.sessionManager) throw InitializationError.notInitialized();

    // Login payload staging still uses session-service until auth-service migrates that storage.
    const isSFA = await this.checkIsSFAFromStorage();
    const loginSessionMgr = new StorageManager<AuthRequestPayload>({
      sessionServerBaseUrl: this.requireStorageServerUrl(),
      sessionTime: timeout, // each login key must be used with 10 mins (might be used at the end of popup redirect)
      sessionId: loginId,
      sessionNamespace: isSFA ? "sfa" : undefined,
    });

    await loginSessionMgr.createSession(JSON.parse(JSON.stringify(data)));

    return loginId;
  }

  /**
   * Stage the auth payload on session-service and open the browser auth session.
   * Pass pre-generated loginId/recordId when the payload must embed them (manageMFA appState).
   */
  private async openAuthSession(url: string, dataObject: AuthRequestPayload, options?: { loginId?: Hex; recordId?: string }) {
    const loginId = options?.loginId ?? StorageManager.generateRandomSessionKey();
    const recordId = options?.recordId ?? generateRecordId();
    await this.createLoginSession(loginId, dataObject);

    const isSFA = await this.checkIsSFAFromStorage();
    const configParams: BaseLoginParams = {
      loginId,
      recordId,
      sessionNamespace: isSFA ? "sfa" : undefined,
      storageServerUrl: this.options.storageServerUrl,
      loginSource: WEB3AUTH_REACT_NATIVE_SOURCE,
    };

    const loginUrl = constructURL({
      baseURL: url,
      hash: { b64Params: jsonToBase64(configParams) },
    });

    // Always return to the dapp redirectUrl; payload.options.redirectUrl may point elsewhere (e.g. dashboard).
    return this.webBrowser.openAuthSessionAsync(loginUrl, this.options.redirectUrl);
  }

  /** Shared path for login / enableMFA — generates loginId/recordId internally. */
  private async authHandler(url: string, dataObject: AuthRequestPayload) {
    return this.openAuthSession(url, dataObject);
  }

  private async checkIsSFAFromStorage(): Promise<boolean> {
    const isSFAValue = await this.storageAdapter.get(SESSION_STORAGE_KEYS.IS_SFA);
    return isSFAValue === "true";
  }

  private citadelStorageAlias(key: string): string {
    return `${this.sessionKeyPrefix}:${key}`;
  }

  private createSessionManager(logoutSnapshot?: IStorageAdapter): AuthSessionManager<AuthSessionData> {
    const citadelServerUrl = this.options.citadelServerUrl;
    if (!citadelServerUrl) throw InitializationError.invalidParams("citadelServerUrl is required");
    const storage = logoutSnapshot ?? this.storageAdapter;
    return new AuthSessionManager({
      storageKeyPrefix: this.sessionKeyPrefix,
      apiClientConfig: { baseURL: citadelServerUrl },
      storage: { sessionId: storage, accessToken: storage, refreshToken: storage, idToken: storage },
      accessTokenProvider: logoutSnapshot ? undefined : this.options.accessTokenProvider,
    });
  }

  private createSfaSessionManager(): StorageManager<AuthSessionData> {
    return new StorageManager({
      sessionServerBaseUrl: this.requireStorageServerUrl(),
      sessionTime: this.options.sessionTime,
      sessionNamespace: "sfa",
    });
  }

  private async hasSessionResidue(): Promise<boolean> {
    const values = await Promise.allSettled([
      ...this.sessionStorageAliases.map((key) => this.storageAdapter.get(key)),
      ...Object.values(CLEANUP_STORAGE_KEYS).map((key) => this.cleanupStorage.get(key)),
    ]);
    // An unreadable session alias is not an empty namespace. Try erasing it.
    return values.some((value) => value.status === "rejected" || value.value !== null);
  }

  private async saveSessionShare(): Promise<void> {
    const alias = this.outgoingShareFromUser;
    const dappShare = this.state.userInfo?.dappShare;
    if (!alias || !dappShare) return;
    const ownerKey = CLEANUP_STORAGE_KEYS.SHARE_OWNER;
    const previousAlias = await this.cleanupStorage.get(ownerKey);
    if (this.isShareAlias(previousAlias) && previousAlias !== alias) await this.storageAdapter.remove(previousAlias);
    await this.cleanupStorage.set(ownerKey, alias);
    await this.storageAdapter.set(alias, dappShare);
  }

  private async clearOwnedSessionShare(owner: PromiseSettledResult<string | null>): Promise<void> {
    if (owner.status === "rejected") throw owner.reason;
    if (this.outgoingShareAlias) await this.storageAdapter.remove(this.outgoingShareAlias);
    if (owner.value !== null) await this.cleanupStorage.remove(CLEANUP_STORAGE_KEYS.SHARE_OWNER);
    this.outgoingShareAlias = undefined;
  }

  private async clearNamespacedSessionAliases(owner: PromiseSettledResult<string | null>): Promise<void> {
    await this.storageAdapter.drainRemovals();
    const results = await Promise.allSettled([
      ...this.sessionStorageAliases.map((key) => this.storageAdapter.remove(key)),
      this.clearOwnedSessionShare(owner),
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  private async finishLocalSessionCleanup({
    duringInit = false,
    beforeErase,
  }: { duringInit?: boolean; beforeErase?: () => Promise<void> } = {}): Promise<void> {
    this.outgoingShareAlias ||= this.outgoingShareFromUser;
    this.localCleanupRequired = true;
    const [storageResult] = await Promise.allSettled([this.eraseLocalSessionStorage(beforeErase)]);
    try {
      this.clearLocalSessionState();
    } catch (e) {
      if (storageResult.status === "fulfilled") throw e;
      log.error("Error clearing local session state: ", e);
    }
    if (storageResult.status === "rejected") {
      this.analytics.track({
        event: duringInit ? ANALYTICS_EVENTS.SDK_INITIALIZATION_KEYSTORE_CORRUPTED : ANALYTICS_EVENTS.LOGOUT_KEYSTORE_CORRUPTED,
        properties: getErrorAnalyticsProperties(storageResult.reason),
      });
      throw storageResult.reason;
    }
    if (this.ready || duringInit) await this.setupCommonJRPCProvider();
  }

  private async eraseLocalSessionStorage(beforeErase?: () => Promise<void>): Promise<void> {
    const pendingKey = CLEANUP_STORAGE_KEYS.CLEANUP_PENDING;
    // Capture each result so neither storage error skips credential cleanup.
    // An unreadable owner blocks share deletion; a failed checkpoint still prevents reporting success.
    const [owner] = await Promise.allSettled([this.cleanupStorage.get(CLEANUP_STORAGE_KEYS.SHARE_OWNER)]);
    if (owner.status === "fulfilled" && this.isShareAlias(owner.value)) this.outgoingShareAlias = owner.value;
    const marker = this.outgoingShareAlias ? `${CHECKPOINT_SHARE_PREFIX}${this.outgoingShareAlias}` : "true";
    const [checkpoint] = await Promise.allSettled([this.cleanupStorage.set(pendingKey, marker)]);
    await beforeErase?.();
    await this.clearNamespacedSessionAliases(owner);
    if (checkpoint.status === "rejected") throw checkpoint.reason;
    await this.cleanupStorage.remove(pendingKey);
    this.localCleanupRequired = false;
  }

  private getPendingAuthorization(): Promise<SessionAuthorization> {
    this.pendingAuthorization ??= this.refreshSessionData().finally(() => {
      this.pendingAuthorization = undefined;
    });
    return this.pendingAuthorization;
  }

  private async refreshSessionData(): Promise<SessionAuthorization> {
    const result = await this.authorizeSession();
    if (result.status !== "authorized") {
      this.failedAuthorization = result;
      return result;
    }
    this.failedAuthorization = undefined;
    if (this.pendingCleanup) return result;
    try {
      await this.applyAuthorizedSessionData(result.data);
      return result;
    } catch (e) {
      log.error("Error reading session tokens: ", e);
      return { status: "unbound", tokenReadError: e };
    }
  }

  private async authorizeSession(): Promise<SessionAuthorization> {
    const binding = await this.readCleanupEvidence(SESSION_STORAGE_KEYS.CLIENT_ID);
    if (binding !== this.options.clientId) return { status: "unbound" };

    const backend = this.activeSessionBackend;
    // The dependency clears its native tokens inside authorize() on refresh/decryption failure.
    const citadelBeforeAuthorize = backend === "citadel" ? await this.readCitadelCredentials() : undefined;
    try {
      if (!backend) return { status: "unavailable" };
      const data: (AuthSessionData & ProjectBoundSessionData) | null =
        backend === "sfa"
          ? await this.sfaSessionManager!.authorizeSession({ headers: { Origin: new URI(this.options.redirectUrl).origin() } })
          : await this.sessionManager.authorize();
      const mismatched =
        backend === "sfa"
          ? !isStoredClientIdValid(data?.web3AuthClientId ?? null, this.options.clientId)
          : hasSessionClientIdMismatch(data, this.options.clientId);
      if (mismatched) return { status: "unbound" };
      return data && Object.keys(data).length > 0 ? { status: "authorized", data } : { status: "unavailable", citadelBeforeAuthorize };
    } catch (e) {
      log.error("Error during session authorize: ", e);
      // Citadel may have already tried to erase tokens and rejected on a native
      // storage error. Drain and retry locally; do not use potentially partial credentials.
      return { status: backend === "citadel" ? "unbound" : "unavailable" };
    }
  }

  private getFinalPrivKey() {
    if (this.currentChainNamespace === CHAIN_NAMESPACES.SOLANA) return this.getFinalEd25519PrivKey();
    return this.getFinalCommonPrivKey();
  }

  private getFinalCommonPrivKey() {
    let finalPrivKey = this.state.privKey;
    // coreKitKey is available only for custom verifiers by default
    if (this.options.useCoreKitKey) {
      // this is to check if the user has already logged in but coreKitKey is not available.
      // when useCoreKitKey is set to true.
      // This is to ensure that when there is no user session active, we don't throw an exception.
      if (this.state.privKey && !this.state.coreKitKey) {
        throw LoginError.coreKitKeyNotFound();
      }
      finalPrivKey = this.state.coreKitKey;
    }
    return finalPrivKey;
  }

  private getFinalEd25519PrivKey() {
    let finalPrivKey = this.state.ed25519PrivKey;
    // coreKitKey is available only for custom verifiers by default
    if (this.options.useCoreKitKey) {
      // this is to check if the user has already logged in but coreKitKey is not available.
      // when useCoreKitKey is set to true.
      // This is to ensure that when there is no user session active, we don't throw an exception.
      if (this.state.ed25519PrivKey && !this.state.coreKitEd25519PrivKey) {
        throw LoginError.coreKitKeyNotFound();
      }
      finalPrivKey = this.state.coreKitEd25519PrivKey;
    }
    return finalPrivKey;
  }
}

export default Web3Auth;
