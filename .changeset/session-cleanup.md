---
"@web3auth/react-native-sdk": patch
---

Fix session cleanup during logout and account switching. A new login now waits until the SDK confirms that the previous account’s locally stored session credentials have been cleared.
