import { Request } from 'express';

const DETERMINISTIC_TEST_JWT_SECRET = 'yimly_deterministic_test_jwt_secret_ci_only_32_bytes_safe';

const KNOWN_WEAK_JWT_SECRETS = new Set([
  'fallback_secret_for_dev',
  'change_this_to_a_long_random_secret_in_production',
  'yimly_production_secure_secret_change_me',
  'yimly_super_secret_jwt_key_change_in_prod',
]);

export function isTestEnvironment(): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  return process.env.NODE_ENV === 'test' || Boolean(process.env.DATA_DIR?.includes('test'));
}

export function getJwtSecret(): string {
  const configured = process.env.JWT_SECRET;
  const isProd = process.env.NODE_ENV === 'production';

  if (configured && configured.trim().length > 0) {
    if (isProd && (KNOWN_WEAK_JWT_SECRETS.has(configured) || configured.trim().length < 16)) {
      throw new Error('A strong non-default JWT_SECRET (minimum 16 characters) must be configured in production.');
    }
    return configured;
  }

  if (isTestEnvironment()) {
    return DETERMINISTIC_TEST_JWT_SECRET;
  }

  throw new Error('JWT_SECRET must be set in environment variables');
}

export function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string') {
    const firstProto = forwardedProto.split(',')[0].trim().toLowerCase();
    if (firstProto === 'https') return true;
  }
  const forwardedSsl = req.headers['x-forwarded-ssl'];
  if (typeof forwardedSsl === 'string' && forwardedSsl.trim().toLowerCase() === 'on') {
    return true;
  }
  return false;
}

export function getAuthCookieOptions(req: Request, maxAgeMs?: number): Record<string, any> {
  const https = isHttpsRequest(req);
  const baseOptions: Record<string, any> = https
    ? {
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        partitioned: true,
      }
    : {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
      };

  if (maxAgeMs !== undefined) {
    baseOptions.maxAge = maxAgeMs;
  }

  return baseOptions;
}
