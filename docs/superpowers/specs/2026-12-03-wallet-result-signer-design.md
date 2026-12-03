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

`buildWallet` in `src/wallets/walletResult.ts` builds the provider and signer. It has no side effects. `Web3Auth` binds the common proxy and keeps the internal Solana wallet.

| Namespace | `provider`                                             | `signer`                                                    |
| --------- | ------------------------------------------------------ | ----------------------------------------------------------- |
| `eip155`  | Common EIP-1193 proxy (signer provider or AA provider) | viem `WalletClient`, or permissionless `SmartAccountClient` |
| `solana`  | `CommonPrivateKeyProvider` (key export only)           | `KeyPairSigner` from `createSignerFromKeyPair`              |
| `other`   | `CommonPrivateKeyProvider` (key export only)           | `null`                                                      |

### EVM

- The account is `privateKeyToAccount(\`0x${privateKey}\`)`. The signer provider and the signer use the same account.
- Without account abstraction, `signer` is `createWalletClient({ account, chain, transport: http(chain.rpcTarget) })`. `chain` comes from `defineChain` on the current chain config.
- With ERC-4337 account abstraction, `signer` is `createSmartAccountClient` from `permissionless`. It uses these objects from the no-modal account abstraction provider:
  - `account`: `aaProvider.smartAccount`
  - `client`: `aaProvider.publicClient`
  - `paymaster`: `aaProvider.paymasterClient`, when it exists
  - `bundlerTransport`: `bundlerConfig.transport`, or `http(bundlerConfig.url)`, from the matching `accountAbstractionConfig.chains` item. The other `bundlerConfig` options pass through.
- With EIP-7702 (`smartAccountEipStandard === EIP_7702`), the SDK does not wrap account abstraction. `signer` is the viem `WalletClient`.
- `provider` stays EIP-1193, because wagmi and the account abstraction provider need it. This is the one difference from the Node SDK, which uses `CommonPrivateKeyProvider` for every namespace.

### Solana

- `signer` is `createSignerFromKeyPair(await createKeyPairFromBytes(getED25519Key(privateKey).sk))`, as in the Node SDK.
- The Solana React bridge and hooks need a Wallet Standard wallet. `Web3Auth` builds the existing `NativeSolanaWallet` from the same key. It keeps the wallet in a private field and exposes it through an internal getter for the React layer only. `useSolanaWallet()` keeps its return type.

### Other

- `provider` is `CommonPrivateKeyProvider`. `signer` is `null`.
- The common EIP-1193 proxy is not bound for this namespace.

## Chain switch

A viem client binds to one chain, so `signer` must change when the chain changes.

1. A caller sends `wallet_switchEthereumChain` through `provider`, for example from wagmi.
2. The signer provider emits `chainChanged`. The common proxy forwards it to `Web3Auth`.
3. `Web3Auth` sets the current chain. Then it calls `getWallet` again with the session key for the new chain.
4. `buildWallet` builds a new signer provider, a new account abstraction provider (when configured), and a new `signer`. It points the common proxy at the new provider.
5. `Web3Auth` sets `_connection` and emits a new `connectionUpdated` event.
6. The React context listens to `connectionUpdated` and calls `setConnection(web3Auth.connection)`.

Rules:

- `provider` stays the same common proxy object. Wagmi bindings do not change.
- When chain switches overlap, only the latest switch writes `_connection`. A counter that each rebuild reads at start and checks at end does this.
- When account abstraction is on, the old account abstraction provider also rebuilds once on the switch. The SDK drops it after that. This is a known cost.
- Chain switches across namespaces stay out of scope. The current SDK does not support them.

## Events

`on` and `removeListener` accept `"connected" | "disconnected" | "connectionUpdated"`.

## Errors

- When the rebuild after a chain switch fails, the SDK logs the error and keeps the last good `_connection`. It does not disconnect the user.
- When account abstraction is configured but the current chain has no bundler config, `getWallet` throws, as it does today.

## React layer

- Context: the state type changes to `WalletResult | null`. Add the `connectionUpdated` listener.
- Wagmi bridge (`src/react/wagmi/provider.ts`, `sync.ts`): read `connection.provider` when `connection.chainNamespace === "eip155"`.
- Solana bridge (`src/react/solana/provider.ts`): read the internal Solana wallet when `connection.chainNamespace === "solana"`. Remove the `connectorName` check.
- Solana hooks (`useSolanaWallet`, `useSignMessage`, `useSignTransaction`, `useSignAndSendTransaction`): read the internal Solana wallet. Their public return types stay the same.

## Dependencies

- Add `permissionless` as a direct dependency. It is already in the tree through `@toruslabs/ethereum-controllers`. Use the same major version.
- `@solana/kit` already exports `createSignerFromKeyPair`. No new Solana package.

## Demos and docs

- Change the 8 demo `App.tsx` files from `createWalletClient({ transport: custom(connection.ethereumProvider) })` to `connection.signer`.
- Update the README examples and add a migration section from `Connection` to `WalletResult`.
- Change `.changeset/remove-ethereum-provider.md` from `patch` to `major`. Describe the new result shape.

## Tests

- `getWallet` result shape for `eip155`, `solana`, and `other`.
- The EVM signer address matches the signer provider address and signs a message.
- With account abstraction, `signer` is a `SmartAccountClient` built from a mocked account abstraction provider.
- EIP-7702 config gives a `WalletClient`.
- A chain switch rebuilds `signer` on the new chain and emits `connectionUpdated`. Overlapping switches keep only the latest result. A failed rebuild keeps the last result.
- The context updates `connection` on `connectionUpdated`.
- Update the wagmi bridge, Solana bridge, and Solana hook tests to the new shape.

## Out of scope

- Chain switch across namespaces.
- New public `switchChain` API on `Web3Auth`.
- Changes to the no-modal package.
