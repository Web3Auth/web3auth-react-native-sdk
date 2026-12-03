/**
 * @format
 */

import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';

jest.mock('@web3auth/react-native-sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    init: jest.fn().mockResolvedValue(undefined),
    connected: false,
    ready: true,
  })),
  AUTH_CONNECTION: {EMAIL_PASSWORDLESS: 'email_passwordless'},
  WEB3AUTH_NETWORK: {SAPPHIRE_MAINNET: 'sapphire_mainnet'},
}));
jest.mock('expo-web-browser', () => ({}));
jest.mock('expo-secure-store', () => ({}));
jest.mock('react-native-mmkv-storage', () => ({
  MMKVLoader: jest.fn().mockImplementation(() => ({initialize: jest.fn()})),
  useMMKVStorage: (_key: string, _storage: unknown, defaultValue: unknown) =>
    require('react').useState(defaultValue),
}));

test('renders correctly', async () => {
  await ReactTestRenderer.act(() => {
    ReactTestRenderer.create(<App />);
  });
});
