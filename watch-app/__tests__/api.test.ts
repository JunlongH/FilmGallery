import AsyncStorage from '@react-native-async-storage/async-storage';
jest.mock('@filmgallery/api-client', () => {
  const client = { http: { post: jest.fn() }, setAuthToken: jest.fn(), clearAuthToken: jest.fn(),
    getAuthToken: () => null, setBaseUrl: jest.fn(), setOnUnauthorized: jest.fn() };
  return { createApiClient: () => client, __testClient: client };
});
const client = require('@filmgallery/api-client').__testClient;
const { api } = require('../src/services/api');
beforeEach(async () => { jest.clearAllMocks(); await AsyncStorage.clear(); });
test('login stores and installs the returned token', async () => {
  client.http.post.mockResolvedValueOnce({ token: 'test-token' });
  await api.login('alice', 'test-password');
  expect(client.http.post).toHaveBeenCalledWith('/api/auth/login', { username: 'alice', password: 'test-password' });
  expect(await AsyncStorage.getItem('@auth_token')).toBe('test-token');
  expect(client.setAuthToken).toHaveBeenCalledWith('test-token');
});
test('logout clears the token even when offline', async () => {
  await AsyncStorage.setItem('@auth_token', 'old-token');
  client.http.post.mockRejectedValueOnce(new Error('offline'));
  await expect(api.logout()).rejects.toThrow('offline');
  expect(await AsyncStorage.getItem('@auth_token')).toBeNull();
  expect(client.clearAuthToken).toHaveBeenCalled();
});
