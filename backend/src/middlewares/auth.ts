import { celebrate, Joi, Segments } from 'celebrate';
import type { RequestHandler } from 'express';
import type { ActiveSession } from '../use-cases/auth';
import BadRequestError from '../errors/bad-request';
import UnauthorizedError from '../errors/unauthorized';

declare module 'express-serve-static-core' {
  interface Request {
    refreshSession?: ActiveSession;
    auth?: { _id: string };
  }
}

const validate = celebrate({
  [Segments.HEADERS]: Joi.object({
    authorization: Joi.string().pattern(/^Bearer [^\s]+$/i).required(),
  }).unknown(),
}, { convert: false });

type Verify = (token: string) => { id: string | null } | null;

const authenticateAccess = (verify: Verify): RequestHandler => {
  const handler: RequestHandler = (req, res, next) => {
    // celebrate makes each validated segment read-only on the object it
    // receives. A child object keeps the headers of the request replaceable,
    // so a later celebrate check of them does not fail.
    validate(Object.create(req), res, (error?: unknown) => {
      if (error) return next(new UnauthorizedError('Необходима авторизация', { cause: error }));
      try {
        const header = req.headers.authorization;
        if (!header) return next(new UnauthorizedError('Необходима авторизация'));
        const id = verify(header.slice(7))?.id;
        if (!id) return next(new UnauthorizedError('Необходима авторизация'));
        req.auth = { _id: id };
        return next();
      } catch (caught: unknown) {
        return next(caught);
      }
    });
  };
  return handler;
};

export default authenticateAccess;

/** Passes only a request that `authenticateAccess` admitted earlier in the chain. */
export const requireAccess: RequestHandler = (req, _res, next) => (
  req.auth ? next() : next(new UnauthorizedError('Необходима авторизация'))
);

const validateCookie = celebrate({
  [Segments.COOKIES]: Joi.object({ refreshToken: Joi.string().required() }).unknown().required(),
}, { convert: false });

export const authenticateRefresh = (verify: Verify, action: 'refresh' | 'logout'): RequestHandler => (
  (req, res, next) => {
    validateCookie(req, res, (error?: unknown) => {
      if (error) return next(new UnauthorizedError('Необходима авторизация', { cause: error }));
      try {
        const token: unknown = req.cookies.refreshToken;
        if (typeof token !== 'string') return next(new UnauthorizedError('Необходима авторизация'));
        const payload = verify(token);
        if (payload && !payload.id && action === 'logout') {
          return next(new BadRequestError('Некорректный идентификатор'));
        }
        if (!payload?.id) return next(new UnauthorizedError('Необходима авторизация'));
        req.refreshSession = { id: payload.id, token };
        return next();
      } catch (caught: unknown) {
        return next(caught);
      }
    });
  }
);
