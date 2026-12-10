# @web3auth/react-native-sdk

## 11.0.0

### Major Changes

- a7ce2ba: Return a `WalletResult` of `{ chainNamespace, provider, signer }`, the same shape as the Web3Auth Node SDK. It replaces the `Connection` type. `connectTo()`, `web3Auth.connection`, and `useWeb3Auth().connection` use the new type.

  - EIP-155: `signer` is a viem `WalletClient`. With ERC-4337 account abstraction, `signer` is a permissionless `SmartAccountClient` built directly from the configured smart account.
  - `provider` only answers `private_key` on every namespace. It is no longer an EIP-1193 provider on EIP-155. Sign and send with `signer`, and read with a viem public client. `eth_public_key` and `public_key` are removed. Without account abstraction, `signer.account.publicKey` gives the uncompressed key.
  - `private_key` follows the resolved key export setting. `walletServicesConfig.enableKeyExport` takes priority over the dashboard flag.
  - Solana: `signer` is a `KeyPairSigner` from `@solana/kit`.
  - Other namespaces: `signer` is `null`.
  - `ethereumProvider`, `solanaWallet`, `connectorName`, and `connectorNamespace` are removed from the result. The Solana React hooks keep their return types.
  - Add `web3Auth.switchChain({ chainId })`. When connected, it rebuilds `signer` for the new chain and emits a new `connectionUpdated` event.
  - The Wagmi connector gives `signer` to Wagmi through `getClient`. `useSwitchChain` calls `web3Auth.switchChain`. The connector has no EIP-1193 provider, so Wagmi actions that need one, such as `watchAsset`, are not supported.
  - EVM calls sign with a local viem account. The SDK no longer depends on `@web3auth/ethereum-provider`. It now depends on `permissionless`.

- 8d0da2a: Require Node `>=24.22.0` and npm `>=12`. Publish TypeScript declarations from `dist/lib.cjs/index.d.ts` instead of `dist/lib.cjs/types/index.d.ts`. The library build is Vite+ and still emits both `dist/lib.esm` and `dist/lib.cjs`. The `@babel/runtime` peer is removed because the Vite+ build does not emit `@babel/runtime` helpers. The `react-native` peer now requires `>=0.87.0`, and the `react` peer requires `>=19.2.3` (the React version React Native 0.87 needs). The optional `react-native-quick-crypto` peer now requires `>=1.0.0`, because 0.x needs the legacy bridge that React Native 0.87 no longer runs. `withWeb3Auth` maps `querystring` to an empty module so `ws` (reached through `@metamask/connect-multichain`) bundles.

### Patch Changes

- 05849ef: Fix Android startup: the `WHEN_UNLOCKED_THIS_DEVICE_ONLY` check for the `expo-secure-store` module now runs on iOS only, because the module does not define that constant on Android. Accept 64-byte (128 hex character) ed25519 keys for Solana wallets by using the 32-byte seed. Declare `@react-native-async-storage/async-storage` (`>=1.23.0`) as a peer dependency, because `@metamask/connect-multichain` imports it. The Metro polyfill from `withWeb3Auth` now defines no-op `addEventListener`, `removeEventListener` and `dispatchEvent` on the global object, so apps no longer need a `window` shim.
- b29a414: Update `@web3auth/no-modal` to 11.5.1, `@web3auth/auth` to 12.1.0, `@web3auth/ws-embed` to 7.2.1, and `@toruslabs/base-controllers` and `@toruslabs/ethereum-controllers` to 11.0.2. The new `no-modal` uses `xrpl` 5 and `ripple-keypairs` 3, so `elliptic` no longer comes from these packages.
- 40b65fc: chore(deps): bump minimatch from 11.0.9 to 11.0.10 in the npm_and_yarn group across 1 directory (#259)
- ef64f13: Store Expo SecureStore entries with `WHEN_UNLOCKED_THIS_DEVICE_ONLY` so sessions do not move to another device through an iOS backup restore. Entries saved by older versions are rewritten with this option on first read. The `storage` module passed to `Web3Auth` must expose `WHEN_UNLOCKED_THIS_DEVICE_ONLY` (the `expo-secure-store` module does). Users who restore a backup on a new device must log in again.
- 9b78b74: Fix session cleanup during logout and account switching. A new login now waits until the SDK confirms that the previous account’s locally stored session credentials have been cleared.
- 6d4a5c6: Refresh Citadel sessions and include `idToken` in `WalletLoginParams` for `launchWalletServices()` and `request()` so Wallet Services UI can rehydrate user preferences and complete signature requests.
