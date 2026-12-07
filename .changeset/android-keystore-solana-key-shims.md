---
"@web3auth/react-native-sdk": patch
---

Fix Android startup: the `WHEN_UNLOCKED_THIS_DEVICE_ONLY` check for the `expo-secure-store` module now runs on iOS only, because the module does not define that constant on Android. Accept 64-byte (128 hex character) ed25519 keys for Solana wallets by using the 32-byte seed. Declare `@react-native-async-storage/async-storage` (`>=1.23.0`) as a peer dependency, because `@metamask/connect-multichain` imports it. The Metro polyfill from `withWeb3Auth` now defines no-op `addEventListener`, `removeEventListener` and `dispatchEvent` on the global object, so apps no longer need a `window` shim.
