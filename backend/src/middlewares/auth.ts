import { celebrate, Joi, Segments } from 'celebrate';
import type { RequestHandler } from 'express';
import UnauthorizedError from '../errors/unauthorized';

declare global {
  // Express request augmentation requires its declared namespace.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: { _id: string };
    }
  }
}

const validate = celebrate({
  [Segments.HEADERS]: Joi.object({
    authorization: Joi.string().pattern(/^Bearer [^\s]+$/i).required(),
  }).unknown(),
}, { convert: false });

const authenticateAccess = (verify: (token: string) => string | null): RequestHandler => {
  const handler: RequestHandler = (req, res, next) => {
    validate(req, res, (error?: unknown) => {
      if (error) return next(new UnauthorizedError());
      try {
        const header = req.headers.authorization;
        if (!header) return next(new UnauthorizedError());
        const id = verify(header.slice(7));
        if (!id) return next(new UnauthorizedError());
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
