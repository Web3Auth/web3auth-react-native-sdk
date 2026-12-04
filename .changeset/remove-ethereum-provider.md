---
"@web3auth/react-native-sdk": major
---

Return a `WalletResult` of `{ chainNamespace, provider, signer }`, the same shape as the Web3Auth Node SDK. It replaces the `Connection` type. `connectTo()`, `web3Auth.connection`, and `useWeb3Auth().connection` use the new type.

- EIP-155: `signer` is a viem `WalletClient`. With ERC-4337 account abstraction, `signer` is a permissionless `SmartAccountClient` built directly from the configured smart account.
- `provider` only answers `private_key` on every namespace. It is no longer an EIP-1193 provider on EIP-155. Sign and send with `signer`, and read with a viem public client. `eth_public_key` and `public_key` are removed. Without account abstraction, `signer.account.publicKey` gives the uncompressed key.
- `private_key` follows the resolved key export setting. `walletServicesConfig.enableKeyExport` takes priority over the dashboard flag.
- Solana: `signer` is a `KeyPairSigner` from `@solana/kit`.
- Other namespaces: `signer` is `null`.
- `ethereumProvider`, `solanaWallet`, `connectorName`, and `connectorNamespace` are removed from the result. The Solana React hooks keep their return types.
- Add `web3Auth.switchChain({ chainId })`. When connected, it rebuilds `signer` for the new chain and emits a new `connectionUpdated` event.
- The Wagmi connector gives `signer` to Wagmi through `getClient`. `useSwitchChain` calls `web3Auth.switchChain`. The connector has no EIP-1193 provider, so Wagmi actions that need one, such as `watchAsset`, are not supported.
- EVM calls sign with a local viem account. The SDK no longer depends on `@web3auth/ethereum-provider`. It now depends on `permissionless`.
