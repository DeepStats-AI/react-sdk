import { describe, expect, it } from 'vitest';
import { resolveNetworkConfig, validateApiHost, NetworkDefault, Endpoint } from '../src/ServiceEndpoints.js';

describe('validateApiHost', () => {
  it('accepts the production host over HTTPS and strips trailing slashes', () => {
    expect(validateApiHost('https://api.deepstats.co/')).toBe('https://api.deepstats.co');
    expect(validateApiHost('api.deepstats.co')).toBe('https://api.deepstats.co');
  });

  it('allows local hosts over HTTP, defaulting to http when no scheme is given', () => {
    expect(validateApiHost('localhost:8080')).toBe('http://localhost:8080');
    expect(validateApiHost('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
  });

  it.each([
    ['', /cannot be empty/],
    ['http://api.deepstats.co', /must use HTTPS/],
    ['https://evil.example.com', /not allowed/],
    ['https://user:pw@api.deepstats.co', /credentials/],
    ['https://api.deepstats.co/v1', /path/],
    ['ftp://api.deepstats.co', /DeepStats API host/],
  ])('rejects %j', (input, error) => {
    expect(() => validateApiHost(input)).toThrow(error);
  });
});

describe('resolveNetworkConfig', () => {
  it('falls back to the default host', () => {
    expect(resolveNetworkConfig()).toEqual(NetworkDefault);
  });

  it('applies valid overrides and ignores blank ones', () => {
    expect(resolveNetworkConfig({ [Endpoint._api]: 'localhost:8080' })[Endpoint._api]).toBe('http://localhost:8080');
    expect(resolveNetworkConfig({ [Endpoint._api]: '   ' })).toEqual(NetworkDefault);
  });
});
