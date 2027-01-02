export const OXY_CLIENT_ID =
  process.env.EXPO_PUBLIC_OXY_CLIENT_ID ||
  'oxy_dk_7b2fab6623e0ac753b38319664d4f0c6bb164e5fc219f60f';
export const OXY_BASE_URL = 'https://api.oxy.so';
export const HOMIIO_URL = 'https://api.homiio.com';
// A published embed has no relationship with the host's development server.
export const ALLO_PUBLIC_ORIGIN = 'https://api.allo.you';
export const ALLO_PLATFORM_URL =
  process.env.NODE_ENV === 'production' ? ALLO_PUBLIC_ORIGIN : 'http://localhost:4140';
