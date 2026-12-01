module.exports = {
  preset: '@react-native/jest-preset',
  setupFiles: ['<rootDir>/jest.setup.js'],
  transform: {
    '^.+\\.mjs$': 'babel-jest',
  },
  moduleNameMapper: {
    // Its "react-native" export condition has only an "import" entry, which Jest's require cannot resolve.
    '^@metamask/connect-multichain$':
      '<rootDir>/node_modules/@metamask/connect-multichain/dist/react-native/es/connect-multichain.mjs',
    '^@react-native-async-storage/async-storage$':
      '@react-native-async-storage/async-storage/jest/async-storage-mock',
  },
  // The Web3Auth SDK depends on ESM-only packages that Jest must transform.
  transformIgnorePatterns: [
    'node_modules/(?!.*node_modules/)(?!((jest-)?react-native|@react-native(-community)?|@scure|@noble|@sentry|uuid|@solana|@metamask|react-native-[^/]+|@toruslabs|permissionless|ox)/)',
  ],
};
