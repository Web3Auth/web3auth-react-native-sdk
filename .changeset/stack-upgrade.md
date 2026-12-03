---
"@web3auth/react-native-sdk": major
---

Require Node `>=24.22.0` and npm `>=12`. Publish TypeScript declarations from `dist/lib.cjs/index.d.ts` instead of `dist/lib.cjs/types/index.d.ts`. The library build is Vite+ and still emits both `dist/lib.esm` and `dist/lib.cjs`. The `@babel/runtime` peer is removed because the Vite+ build does not emit `@babel/runtime` helpers. The `react-native` peer now requires `>=0.87.0`, and the `react` peer requires `>=19.2.3` (the React version React Native 0.87 needs). The optional `react-native-quick-crypto` peer now requires `>=1.0.0`, because 0.x needs the legacy bridge that React Native 0.87 no longer runs. `withWeb3Auth` maps `querystring` to an empty module so `ws` (reached through `@metamask/connect-multichain`) bundles.
