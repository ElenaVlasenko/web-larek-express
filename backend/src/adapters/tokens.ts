import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';

const tokenAdapter = (purpose: 'access' | 'refresh', secret: string, lifetime: number) => {
  const sign = (_id: string) => jwt.sign({ _id }, secret, {
    algorithm: 'HS256',
    audience: purpose,
    expiresIn: lifetime,
    jwtid: randomUUID(),
  });

  const verify = (token: string): { id: string | null } | null => {
    try {
      const payload = jwt.verify(token, secret, { algorithms: ['HS256'], audience: purpose });
      if (typeof payload === 'string' || payload.aud !== purpose
        || typeof payload.exp !== 'number') return null;
      const id: unknown = payload._id;
      return { id: typeof id === 'string' && /^[a-f\d]{24}$/i.test(id) ? id : null };
    } catch (error: unknown) {
      if (error instanceof jwt.JsonWebTokenError || error instanceof SyntaxError) return null;
      throw error;
    }
  };

  return { sign, verify };
};

export default tokenAdapter;
