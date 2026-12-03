import { CITADEL_SERVER_MAP, STORAGE_SERVER_MAP, STORAGE_SERVER_SOCKET_URL_MAP } from "@toruslabs/constants";
import { EIP7702_SUPPORTED_SMART_ACCOUNT_TYPES, SMART_ACCOUNT_EIP_STANDARD } from "@toruslabs/ethereum-controllers";
import { NodeDetailManager } from "@toruslabs/fetch-node-details";
import { add0x, type Hex, remove0x } from "@toruslabs/metadata-helpers";
import { AuthSessionManager, StorageManager } from "@toruslabs/session-manager";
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
import KeyStoreAdapter from "./session/KeyStoreAdapter";
import {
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

class Web3Auth implements IWeb3Auth {
  public ready = false;

  private _connection: Connection | null = null;

  private options: SdkInitParams;

  private webBrowser: IWebBrowser;

  private keyStore: KeyStore;

  private storageAdapter: KeyStoreAdapter;

  private state: State;

  // Citadel session manager for the main auth flow (v11). Tokens live in KeyStore via KeyStoreAdapter.
  private sessionManager!: AuthSessionManager<AuthSessionData>;

  // SFA still mints sessions client-side on session-service; citadel can only mint via auth-service.
  private sfaSessionManager?: StorageManager<AuthSessionData>;

  // AuthSessionManager has no sync sessionId getter — track connected state here.
  private currentSessionId: string | null = null;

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
    this.storageAdapter = new KeyStoreAdapter(
      this.keyStore,
      deriveStorageNamespace({
        redirectUrl: options.redirectUrl,
        clientId: options.clientId,
        network: options.network,
        buildEnv: options.buildEnv,
        sessionScope: options.sessionKey || "auth_store",
      })
    );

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
    return Boolean(this.currentSessionId);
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
      const isSFA = await this.checkIsSFAFromStorage();
      const citadelServerUrl = this.options.citadelServerUrl;
      if (!citadelServerUrl) throw InitializationError.invalidParams("citadelServerUrl is required");

      // Same adapter for all four slots so refreshToken uses KeyStore instead of web CookieStorage.
      this.sessionManager = new AuthSessionManager({
        storageKeyPrefix: this.options.sessionKey || "auth_store",
        apiClientConfig: { baseURL: citadelServerUrl },
        storage: {
          sessionId: this.storageAdapter,
          accessToken: this.storageAdapter,
          refreshToken: this.storageAdapter,
          idToken: this.storageAdapter,
        },
        accessTokenProvider: this.options.accessTokenProvider,
      });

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

      // SFA: restore from legacy session-service KeyStore entry.
      // Citadel: restore from AuthSessionManager tokens.
      if (isSFA) {
        this.sfaSessionManager = new StorageManager<AuthSessionData>({
          sessionServerBaseUrl: this.requireStorageServerUrl(),
          sessionTime: this.options.sessionTime,
          sessionNamespace: "sfa",
        });
        const sessionId = await this.storageAdapter.get(SESSION_STORAGE_KEYS.SFA_SESSION_ID);
        if (sessionId) {
          this.sfaSessionManager.setSessionId(add0x(sessionId));
          this.currentSessionId = sessionId;
          const data = await this.authorizeSession();
          if (Object.keys(data).length > 0) {
            await this.applyAuthorizedSessionData(data);
            const finalPrivKey = this.getFinalPrivKey();
            if (!finalPrivKey) return;
            this._connection = await this.getWallet(finalPrivKey);
          } else {
            try {
              await this.clearNamespacedSessionAliases();
            } catch (e) {
              if (!(await this.handleKeyStoreCorruptedError(e))) {
                throw e;
              }
              this.analytics.track({
                event: ANALYTICS_EVENTS.SDK_INITIALIZATION_KEYSTORE_CORRUPTED,
                properties: getErrorAnalyticsProperties(e),
              });
            }
            this.currentSessionId = null;
            this.updateState({
              currentChainId: this.currentChainId,
              idToken: null,
              accessToken: null,
              refreshToken: null,
            });
            this._connection = null;
          }
        }
      } else {
        const sessionId = await this.sessionManager.getSessionId();
        if (sessionId) {
          this.currentSessionId = sessionId;
          const data = await this.authorizeSession();
          if (Object.keys(data).length > 0) {
            await this.applyAuthorizedSessionData(data);
            const finalPrivKey = this.getFinalPrivKey();
            if (!finalPrivKey) return;
            this._connection = await this.getWallet(finalPrivKey);
          } else {
            await this.clearNamespacedSessionAliases();
            this.currentSessionId = null;
            this.updateState({
              currentChainId: this.currentChainId,
              idToken: null,
              accessToken: null,
              refreshToken: null,
            });
            this._connection = null;
          }
        }
      }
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
    if (!this.currentSessionId) {
      throw LoginError.userNotLoggedIn();
    }

    this.analytics.track({
      event: ANALYTICS_EVENTS.LOGOUT_STARTED,
    });

    try {
      const currentUserInfo = this.userInfo();
      const isSFA = await this.checkIsSFAFromStorage();

      // Remote invalidation is best-effort. An expired or unreachable session
      // must still clear this project's namespace.
      if (isSFA) {
        try {
          await this.sfaSessionManager!.invalidateSession();
        } catch (e) {
          log.error("Error invalidating SFA session: ", e);
        }
        try {
          await this.storageAdapter.remove(SESSION_STORAGE_KEYS.SFA_SESSION_ID);
          await this.clearSFAFromStorage();
        } catch (e) {
          if (!(await this.handleKeyStoreCorruptedError(e))) {
            throw e;
          }
          this.analytics.track({
            event: ANALYTICS_EVENTS.LOGOUT_KEYSTORE_CORRUPTED,
            properties: getErrorAnalyticsProperties(e),
          });
        }
      } else {
        try {
          await this.sessionManager.logout();
        } catch (e) {
          log.error("Error during session logout: ", e);
        }
      }
      await this.clearNamespacedSessionAliases();

      try {
        if (currentUserInfo && currentUserInfo.authConnectionId && currentUserInfo.dappShare && currentUserInfo.dappShare.length > 0) {
          const verifier = currentUserInfo.groupedAuthConnectionId || currentUserInfo.authConnectionId;
          await this.storageAdapter.remove(verifier);
        }
      } catch (e) {
        if (!(await this.handleKeyStoreCorruptedError(e))) {
          throw e;
        }
        this.analytics.track({
          event: ANALYTICS_EVENTS.LOGOUT_KEYSTORE_CORRUPTED,
          properties: getErrorAnalyticsProperties(e),
        });
      }

      await this.clearLocalSessionState();
      this.analytics.track({
        event: ANALYTICS_EVENTS.LOGOUT_COMPLETED,
      });
    } catch (e) {
      this.analytics.track({
        event: ANALYTICS_EVENTS.LOGOUT_FAILED,
        properties: getErrorAnalyticsProperties(e),
      });
      throw e;
    }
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

      await this.setCitadelTokens({
        sessionId: add0x(sessionId),
        accessToken: accessToken || "",
        refreshToken: refreshToken || "",
        idToken: idToken || "",
      });
      this.currentSessionId = sessionId;

      await this.refreshSession();

      await this.storeDappShare();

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
        await this.setCitadelTokens({
          sessionId: add0x(sessionId),
          accessToken: accessToken || "",
          refreshToken: refreshToken || "",
          idToken: idToken || "",
        });
        this.currentSessionId = sessionId;
        await this.refreshSession();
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
    const data = await this.authorizeSession();
    if (!data || Object.keys(data).length === 0) {
      try {
        await this.sessionManager.logout();
      } catch (e) {
        // session may already be invalid on the server
        log.error("Error during session refresh: ", e);
      }
      await this.clearNamespacedSessionAliases();
      await this.clearLocalSessionState();
      throw LoginError.userNotLoggedIn();
    }
    this.updateState({ ...data, currentChainId: this.currentChainId });
    await this.syncSessionTokensToState();
  }

  public async connectTo(loginParams: SdkLoginParams): Promise<Connection | null> {
    // connectTo while connected is an explicit account switch. A failed remote
    // logout must not keep the old namespace or block the next login.
    if (this.currentSessionId) {
      try {
        await this.logout();
      } catch (e) {
        log.error("Error during account switch logout: ", e);
        try {
          await this.clearNamespacedSessionAliases();
        } catch (clearError) {
          log.error("Error clearing session namespace during account switch: ", clearError);
        }
        if (this.currentSessionId) await this.clearLocalSessionState();
      }
    }

    const isSFA = !!loginParams.idToken;

    let connection: Connection | null = null;
    if (isSFA) {
      const idToken = loginParams.idToken;
      const authConnectionId = loginParams.authConnectionId;
      if (!idToken) throw InitializationError.invalidParams("idToken is required");
      if (!authConnectionId) throw InitializationError.invalidParams("authConnectionId is required");
      // Keep citadel sessionManager intact; SFA uses its own StorageManager on session-service.
      this.sfaSessionManager = new StorageManager<AuthSessionData>({
        sessionServerBaseUrl: this.requireStorageServerUrl(),
        sessionTime: this.options.sessionTime,
        sessionNamespace: "sfa",
      });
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
        connection = await this.connect(aggregateLoginParams, subVerifierInfoArray);
      } else {
        connection = await this.connect(loginParams);
      }
    } else {
      connection = await this.login(loginParams);
    }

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
    if (this.currentChainNamespace === CHAIN_NAMESPACES.EIP155) {
      let ethereumProvider: IProvider = eoaProvider;
      const is7702SmartAccount = this.options.accountAbstractionConfig?.smartAccountEipStandard === SMART_ACCOUNT_EIP_STANDARD.EIP_7702;
      // EIP-7702 uses EOA + 5792/7702 RPC only; skip ERC-4337 AA provider wrapping
      if (this.options.accountAbstractionConfig && !is7702SmartAccount) {
        const aaChainIds = new Set(this.options.accountAbstractionConfig?.chains?.map((chain) => chain.chainId) || []);
        const configuredChains = this.options.chains;
        if (!configuredChains) throw InitializationError.invalidParams("chains are required");
        const aaProvider = await accountAbstractionProvider({
          accountAbstractionConfig: this.options.accountAbstractionConfig,
          provider: eoaProvider,
          chain,
          chains: configuredChains.filter((configuredChain) => aaChainIds.has(configuredChain.chainId)),
        });
        ethereumProvider = aaProvider;
      }

      this.commonJRPCProvider?.updateProviderEngineProxy(ethereumProvider);
      return {
        ethereumProvider: this.commonJRPCProvider ?? ethereumProvider,
        solanaWallet: null,
        connectorName: WALLET_CONNECTORS.AUTH,
        connectorNamespace: CONNECTOR_NAMESPACES.EIP155,
      };
    }

    // OTHER (and any non-Solana / non-EIP-155 namespace): keep the EOA provider for key/RPC
    // access, but do not wrap AA or claim an EIP-155 connector namespace.
    // Mirrors the previous WalletResult OTHER branch (provider set, signer null).
    this.commonJRPCProvider?.updateProviderEngineProxy(eoaProvider as IProvider);
    return {
      ethereumProvider: this.commonJRPCProvider ?? eoaProvider,
      solanaWallet: null,
      connectorName: WALLET_CONNECTORS.AUTH,
      // CONNECTOR_NAMESPACES has no OTHER; preserve the chain namespace at runtime.
      connectorNamespace: this.currentChainNamespace as ConnectorNamespaceType,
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
    this.commonJRPCProvider = await CommonJRPCProvider.getProviderInstance({
      chain,
      chains,
    });

    // sync chainId
    this.commonJRPCProvider.on("chainChanged", (chainId) => this.setCurrentChain(chainId));
  }

  private emit(event: "connected" | "disconnected"): void {
    this._listeners.get(event)?.forEach((l) => l());
  }

  private async login(loginParams: SdkLoginParams): Promise<Connection | null> {
    if (!this.ready) throw InitializationError.notInitialized("Please call init first.");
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
      // check for share
      if (this.options.authConnectionConfig) {
        const authConnectionConfigItem = this.options.authConnectionConfig[0];
        if (authConnectionConfigItem) {
          const share = await this.storageAdapter.get(authConnectionConfigItem.authConnectionId);
          if (share) {
            loginParams.dappShare = share;
          }
        }
      }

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

      await this.setCitadelTokens({
        sessionId: add0x(sessionId),
        accessToken: accessToken || "",
        refreshToken: refreshToken || "",
        idToken: idToken || "",
      });
      this.currentSessionId = sessionId;

      await this.refreshSession();

      await this.storeDappShare();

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

  /**
   * Clears local session and connection state and notifies listeners.
   * Used by logout and failed session refresh; does not perform remote logout.
   */
  private async clearLocalSessionState(): Promise<void> {
    this.currentSessionId = null;

    // re-setup commonJRPCProvider
    const provider = this.commonJRPCProvider;
    if (!provider) throw InitializationError.notInitialized();
    provider.removeAllListeners();
    await this.setupCommonJRPCProvider();
    this._connection = null;

    this.updateState({
      privKey: "",
      coreKitKey: "",
      coreKitEd25519PrivKey: "",
      ed25519PrivKey: "",
      walletKey: "",
      oAuthPrivateKey: "",
      tKey: "",
      metadataNonce: "",
      keyMode: undefined,
      userInfo: {
        name: "",
        profileImage: "",
        dappShare: "",
        idToken: "",
        oAuthIdToken: "",
        oAuthAccessToken: "",
        appState: "",
        email: "",
        userId: "",
        authConnection: "",
        authConnectionId: "",
        groupedAuthConnectionId: "",
        isMfaEnabled: false,
      },
      authToken: "",
      sessionId: "",
      signatures: [],
      currentChainId: this.currentChainId,
      idToken: null,
      accessToken: null,
      refreshToken: null,
    });

    this.emit("disconnected");
  }

  /**
   * Handle user SFA login.
   * @param loginParams - The login parameters.
   * @param subVerifierInfoArray - The sub-verifier information array.
   * @returns The connected user information.
   */
  private async connect(loginParams: SdkLoginParams, subVerifierInfoArray?: SubVerifierInfo[]): Promise<Connection | null> {
    const idToken = loginParams.idToken;
    const authConnectionId = loginParams.authConnectionId;
    if (!idToken) throw InitializationError.invalidParams("idToken is required");
    if (!authConnectionId) throw InitializationError.invalidParams("authConnectionId is required");
    const torusKey = await this.getTorusKey({ ...loginParams, idToken, authConnectionId }, subVerifierInfoArray);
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
    this.sfaSessionManager!.setSessionId(add0x(sessionId));
    await this.sfaSessionManager!.createSession(authSessionData);
    await Promise.all([
      this.storageAdapter.set(SESSION_STORAGE_KEYS.SFA_SESSION_ID, sessionId),
      this.storageAdapter.set(SESSION_STORAGE_KEYS.IS_SFA, "true"),
      this.storageAdapter.set(SESSION_STORAGE_KEYS.CLIENT_ID, this.options.clientId),
    ]);
    this.currentSessionId = sessionId;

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

  private async setCitadelTokens(tokens: { sessionId: Hex; accessToken: string; refreshToken: string; idToken: string }): Promise<void> {
    await this.storageAdapter.set(SESSION_STORAGE_KEYS.CLIENT_ID, this.options.clientId);
    await this.sessionManager.setTokens(tokens);
    this.updateState({
      ...this.state,
      accessToken: tokens.accessToken || null,
      refreshToken: tokens.refreshToken || null,
      idToken: tokens.idToken || this.state.userInfo?.idToken || null,
    });
  }

  private async syncSessionTokensToState(): Promise<void> {
    const isSFA = await this.checkIsSFAFromStorage();
    if (isSFA) {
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
    const token = (await this.sessionManager.getAccessToken()) || null;
    if (this.state.accessToken !== token) {
      this.updateState({ ...this.state, accessToken: token });
    }
    return token;
  }

  /** Read id token from KeyStore (with SFA/userInfo fallbacks) and mirror into sync getter state. */
  private async readAndCacheIdToken(): Promise<string | null> {
    const idToken = (await this.sessionManager.getIdToken()) || this.state.userInfo?.idToken || this.state.userInfo?.oAuthIdToken || null;
    if (this.state.idToken !== idToken) {
      this.updateState({ ...this.state, idToken });
    }
    return idToken;
  }

  private requireStorageServerUrl(): string {
    const storageServerUrl = this.options.storageServerUrl;
    if (!storageServerUrl) throw InitializationError.invalidParams("storageServerUrl is required");
    return storageServerUrl;
  }

  private async storeDappShare(): Promise<void> {
    const userInfo = this.state.userInfo;
    const dappShare = userInfo?.dappShare;
    const shareKey = userInfo?.groupedAuthConnectionId || userInfo?.authConnectionId;
    if (!dappShare || dappShare.length === 0 || !shareKey) return;
    await this.storageAdapter.set(shareKey, dappShare);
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

  private async clearSFAFromStorage(): Promise<void> {
    const sfaValue = await this.storageAdapter.get(SESSION_STORAGE_KEYS.IS_SFA);
    if (sfaValue) {
      await this.storageAdapter.remove(SESSION_STORAGE_KEYS.IS_SFA);
    }
  }

  private async clearNamespacedSessionAliases(): Promise<void> {
    await this.sessionManager.clearSessionData();
    await Promise.all([
      this.storageAdapter.remove(SESSION_STORAGE_KEYS.CLIENT_ID),
      this.storageAdapter.remove(SESSION_STORAGE_KEYS.IS_SFA),
      this.storageAdapter.remove(SESSION_STORAGE_KEYS.SFA_SESSION_ID),
    ]);
  }

  /**
   * Handle key store corrupted error.
   * @param e - The error.
   * @returns True if the key store is corrupted, false otherwise.
   */
  private async handleKeyStoreCorruptedError(e: unknown): Promise<boolean> {
    if (e instanceof Error && e.message.includes("error occured while removing value")) {
      // Never clear the injected storage globally: it may contain another
      // project's namespace or unrelated host application secrets.
      await Promise.allSettled([
        this.sessionManager.clearSessionData(),
        this.storageAdapter.remove(SESSION_STORAGE_KEYS.CLIENT_ID),
        this.storageAdapter.remove(SESSION_STORAGE_KEYS.IS_SFA),
        this.storageAdapter.remove(SESSION_STORAGE_KEYS.SFA_SESSION_ID),
      ]);
      return true;
    }

    return false;
  }

  private async authorizeSession(): Promise<AuthSessionData> {
    try {
      const isSFA = await this.checkIsSFAFromStorage();
      const storedClientId = await this.storageAdapter.get(SESSION_STORAGE_KEYS.CLIENT_ID);
      if (!isStoredClientIdValid(storedClientId, this.options.clientId)) {
        await this.clearNamespacedSessionAliases();
        return {};
      }

      if (isSFA) {
        // session-service authorize requires Origin; citadel authorize() uses stored tokens instead.
        const data = (await this.sfaSessionManager!.authorizeSession({
          headers: {
            Origin: new URI(this.options.redirectUrl).origin(),
          },
        })) as AuthSessionData & ProjectBoundSessionData;
        if (!isStoredClientIdValid(data.web3AuthClientId ?? null, this.options.clientId)) {
          await this.clearNamespacedSessionAliases();
          return {};
        }
        return data;
      }

      const data = (await this.sessionManager.authorize()) as (AuthSessionData & ProjectBoundSessionData) | null;
      if (hasSessionClientIdMismatch(data, this.options.clientId)) {
        await this.clearNamespacedSessionAliases();
        return {};
      }
      return data ?? {};
    } catch (e) {
      log.error("Error during session authorize: ", e);
      return {};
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
