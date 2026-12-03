# Wallet result with a signer (major release)

## Goal

The SDK returns the same result shape as the Web3Auth Node SDK:
`{ chainNamespace, provider, signer }`. Callers sign with `signer` and do not wrap the provider themselves.

This is a breaking change. It ships in the next major release of `@web3auth/react-native-sdk`.

## Public type

`WalletResult` replaces the re-exported no-modal `Connection` type.

```ts
import type { KeyPairSigner } from "@solana/kit";
import type { IProvider } from "@web3auth/no-modal";
import type { SmartAccountClient } from "permissionless";
import type { WalletClient } from "viem";

export type EvmSigner = WalletClient | SmartAccountClient;

export type WalletResult =
  | { chainNamespace: "eip155"; provider: IProvider; signer: EvmSigner }
  | { chainNamespace: "solana"; provider: IProvider; signer: KeyPairSigner }
  | { chainNamespace: "other"; provider: IProvider; signer: null };
```

- `web3Auth.connection`, `web3Auth.connectTo()`, and `useWeb3Auth().connection` keep their names. Their type changes to `WalletResult | null`.
- `ethereumProvider`, `solanaWallet`, `connectorName`, and `connectorNamespace` are removed from the result. This SDK has only the Auth connector, so the connector fields carry no data.

## Result per namespace

`buildWallet` in `src/wallets/walletResult.ts` builds the provider and signer. It has no side effects. `Web3Auth` keeps the internal Solana wallet.

| Namespace | `provider`                                   | `signer`                                                    |
| --------- | -------------------------------------------- | ----------------------------------------------------------- |
| `eip155`  | `CommonPrivateKeyProvider` (key export only) | viem `WalletClient`, or permissionless `SmartAccountClient` |
| `solana`  | `CommonPrivateKeyProvider` (key export only) | `KeyPairSigner` from `createSignerFromKeyPair`              |
| `other`   | `CommonPrivateKeyProvider` (key export only) | `null`                                                      |

`provider` is the same on every namespace, as in the Node SDK. The SDK has no EIP-1193 provider for EVM. Callers sign and send with `signer`, and read chain data with their own viem public client.

### EVM

- The account is `privateKeyToAccount(add0x(privateKey))`.
- Without account abstraction, `signer` is `createWalletClient({ account, chain, transport: http(chain.rpcTarget) })`. `chain` comes from `defineChain` on the current chain config.
- With ERC-4337 account abstraction, `signer` is `createSmartAccountClient` from `permissionless`. The SDK builds it directly, without the no-modal account abstraction provider:
  - `account`: `new SmartAccountClass(smartAccountConfig).getSmartAccount({ walletClient, client: publicClient })`. The class comes from `@toruslabs/ethereum-controllers` and matches `smartAccountType` (Biconomy, Kernel, MetaMask, Nexus, Safe, or Trust). `walletClient` is the local EOA `WalletClient`, so the owner signs locally.
  - `client`: a viem public client on the current chain RPC.
  - `paymaster`: `createPaymasterClient` from `paymasterConfig`, when it exists. Its transport is `paymasterConfig.transport`, or `http(paymasterConfig.url)`.
  - `bundlerTransport`: `bundlerConfig.transport`, or `http(bundlerConfig.url)`, from the matching `accountAbstractionConfig.chains` item. The other `bundlerConfig` options pass through.
- With EIP-7702 (`smartAccountEipStandard === EIP_7702`), the SDK does not wrap account abstraction. `signer` is the viem `WalletClient`.

### Solana

- `signer` is `createSignerFromKeyPair(await createKeyPairFromBytes(getED25519Key(privateKey).sk))`, as in the Node SDK.
- The Solana React bridge and hooks need a Wallet Standard wallet. `Web3Auth` builds the existing `NativeSolanaWallet` from the same key. It keeps the wallet in a private field and exposes it through an internal getter for the React layer only. `useSolanaWallet()` keeps its return type.

### Other

- `provider` is `CommonPrivateKeyProvider`. `signer` is `null`.

## Chain switch

A viem client binds to one chain, so `signer` must change when the chain changes. The Node SDK has no chain switch. This SDK adds a public method for it:

```ts
switchChain(params: { chainId: string }): Promise<void>;
```

1. `switchChain` sets the current chain. It throws when the chain id is not configured.
2. When not connected, it stops there. The next login uses the new chain.
3. When connected, it calls `buildWallet` with the session key for the new chain.
4. `Web3Auth` sets `_connection` and emits a new `connectionUpdated` event.
5. The React context listens to `connectionUpdated` and calls `setConnection(web3Auth.connection)`.

Rules:

- When chain switches overlap, only the latest switch writes `_connection`. A counter that each build reads at start and checks at end does this. Logout also increments the counter.
- When the rebuild fails, `switchChain` restores the previous chain id, keeps the last `_connection`, and throws the error.
- `switchChain` accepts any configured chain id. `buildWallet` picks the namespace from the chain.

## Events

`on` and `removeListener` accept `"connected" | "disconnected" | "connectionUpdated"`.

## Errors

- When the rebuild after a chain switch fails, `switchChain` throws. It does not disconnect the user.
- When account abstraction is configured but the current chain has no bundler config, or the smart account type is not supported, `buildWallet` throws.

## React layer

- Context: the state type changes to `WalletResult | null`. Add the `connectionUpdated` listener.
- Wagmi connector (`src/react/wagmi/connector.ts`): read `connection.signer` when `connection.chainNamespace === "eip155"`.
  - `getClient` returns `signer`. Wagmi 3 uses it for all connector actions, so `useSignMessage` and `useSendTransaction` sign locally. With account abstraction, wagmi calls the `SmartAccountClient` actions.
  - `getAccounts` and `getChainId` read `signer.account.address` and `signer.chain.id`.
  - `getProvider` throws `ProviderNotFoundError`. Wagmi actions that need an EIP-1193 provider, such as `watchAsset`, are not supported.
  - `switchChain` calls `web3Auth.switchChain` with the configured hex chain id, then emits a wagmi `change` event.
- Wagmi bridge (`sync.ts`): bind by signer address and chain id. When the signer changes in the same session, emit a wagmi `change` event. Do not disconnect and reconnect.
- Solana bridge (`src/react/solana/provider.ts`): read the internal Solana wallet when `connection.chainNamespace === "solana"`. Remove the `connectorName` check.
- Solana hooks (`useSolanaWallet`, `useSignMessage`, `useSignTransaction`, `useSignAndSendTransaction`): read the internal Solana wallet. Their public return types stay the same.

## Removed

- `EvmSignerProvider`, the local EIP-1193 provider for EVM.
- The `CommonJRPCProvider` proxy and its `chainChanged` handler in `Web3Auth`.
- The no-modal `accountAbstractionProvider` call.

## Dependencies

- Add `permissionless` as a direct dependency. It is already in the tree through `@toruslabs/ethereum-controllers`. Use the same major version.
- `@solana/kit` already exports `createSignerFromKeyPair`. No new Solana package.

## Demos and docs

- Change the demo `App.tsx` files from `createWalletClient({ transport: custom(connection.ethereumProvider) })` to `connection.signer`. Read balances with `createPublicClient({ chain: connection.signer.chain, transport: http() })`.
- Update the README examples and add a migration section from `Connection` to `WalletResult`.
- Change `.changeset/remove-ethereum-provider.md` from `patch` to `major`. Describe the new result shape.

## Tests

- `buildWallet` result shape for `eip155`, `solana`, and `other`. The EVM `provider` answers `private_key` only.
- The EVM signer signs a message with the local account.
- With account abstraction, the smart account class gets the local `WalletClient` as owner, and `signer` is a `SmartAccountClient` on the bundler URL.
- EIP-7702 config gives a `WalletClient`.
- `switchChain` rebuilds `signer` on the new chain and emits `connectionUpdated`. Overlapping switches keep only the latest result. A failed rebuild keeps the last result and the last chain id.
- The context updates `connection` on `connectionUpdated`.
- The wagmi connector returns `signer` from `getClient` and switches chain through `web3Auth.switchChain`. The bridge updates the chain in place.

## Out of scope

- Changes to the no-modal package.
- An EIP-1193 provider for EVM.
