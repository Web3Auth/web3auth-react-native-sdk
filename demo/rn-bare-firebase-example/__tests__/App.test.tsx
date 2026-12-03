/**
 * @format
 */

import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';

// Native modules are not available in Jest.
jest.mock('@react-native-firebase/auth', () => ({
  getAuth: jest.fn(),
  signInAnonymously: jest.fn(),
}));
jest.mock('expo-web-browser', () => ({}));
jest.mock('expo-secure-store', () => ({}));
jest.mock('@web3auth/react-native-sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    init: jest.fn().mockResolvedValue(undefined),
    connected: false,
  })),
  AUTH_CONNECTION: {CUSTOM: 'custom'},
  BUILD_ENV: {},
  WEB3AUTH_NETWORK: {SAPPHIRE_MAINNET: 'sapphire_mainnet'},
}));

test('renders correctly', async () => {
  await ReactTestRenderer.act(() => {
    ReactTestRenderer.create(<App />);
  });
});
