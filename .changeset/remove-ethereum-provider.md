---
"@web3auth/react-native-sdk": major
---

Return a `WalletResult` of `{ chainNamespace, provider, signer }`, the same shape as the Web3Auth Node SDK. It replaces the `Connection` type. `connectTo()`, `web3Auth.connection`, and `useWeb3Auth().connection` use the new type.

- EIP-155: `signer` is a viem `WalletClient`. With ERC-4337 account abstraction, `signer` is a permissionless `SmartAccountClient`. `provider` stays an EIP-1193 provider for Wagmi.
- Solana: `signer` is a `KeyPairSigner` from `@solana/kit`. `provider` only answers `private_key`.
- Other namespaces: `signer` is `null`. `provider` only answers `private_key`.
- `ethereumProvider`, `solanaWallet`, `connectorName`, and `connectorNamespace` are removed from the result. The Solana React hooks keep their return types.
- After an EVM chain switch, the SDK rebuilds `signer` and emits a new `connectionUpdated` event.
- EVM calls sign with a local viem account. The SDK no longer depends on `@web3auth/ethereum-provider`. It now depends on `permissionless`.
