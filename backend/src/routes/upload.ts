import { Router, type RequestHandler } from 'express';
import multer from 'multer';
import { Joi } from 'celebrate';
import BadRequestError from '../errors/bad-request';

const uploadRoutes = (access: RequestHandler, controller: RequestHandler, sizeLimit: number) => {
  const router = Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: sizeLimit + 1 },
    defParamCharset: 'utf8',
  }).single('file');
  // Busboy reports malformed multipart syntax as plain errors, not MulterError.
  const syntaxErrors = new Set([
    'Malformed content type', 'Multipart: Boundary not found', 'Malformed part header',
    'Unexpected end of form', 'Unexpected end of file',
  ]);
  const parse: RequestHandler = (req, res, next) => upload(req, res, (error: unknown) => {
    if (error instanceof Error && syntaxErrors.has(error.message)) {
      return next(new BadRequestError('Некорректный файл', { cause: error }));
    }
    return next(error);
  });
  const headers = Joi.object({
    'content-type': Joi.string().pattern(/^multipart\/form-data(?:\s*;|$)/i).required(),
  }).unknown();
  const validateContentType: RequestHandler = (req, _res, next) => {
    const { error } = headers.validate(req.headers, { convert: false });
    if (error) return next(new BadRequestError('Некорректный запрос', { cause: error }));
    return next();
  };
  router.post('/', access, validateContentType, parse, controller);
  return router;
};

export default uploadRoutes;
