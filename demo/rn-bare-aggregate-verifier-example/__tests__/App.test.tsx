/**
 * @format
 */

import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';

// The SDK pulls in ESM-only crypto packages and native modules that Jest cannot load.
jest.mock('@web3auth/react-native-sdk', () => ({
  __esModule: true,
  default: jest.fn(() => ({ init: jest.fn(async () => {}), connected: false })),
  AUTH_CONNECTION: { GOOGLE: 'google', CUSTOM: 'custom' },
  WEB3AUTH_NETWORK: { SAPPHIRE_DEVNET: 'sapphire_devnet' },
}));
jest.mock('expo-web-browser', () => ({}));
jest.mock('expo-secure-store', () => ({}));

test('renders correctly', async () => {
  await ReactTestRenderer.act(() => {
    ReactTestRenderer.create(<App />);
  });
});
