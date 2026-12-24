import type { ErrorRequestHandler } from 'express';
import { isCelebrateError } from 'celebrate';
import { Error as MongooseError, mongo } from 'mongoose';
import BadRequestError from '../errors/bad-request';
import ConflictError from '../errors/conflict';
import InternalServerError from '../errors/internal-server';
import NotFoundError from '../errors/not-found';

export const toHttpError = (error: unknown) => {
  if (error instanceof BadRequestError || error instanceof NotFoundError
    || error instanceof ConflictError || error instanceof InternalServerError) {
    return error;
  }

  if (isCelebrateError(error)) {
    const detail = error.details.values().next().value;
    return new BadRequestError(detail?.details[0]?.message ?? 'Некорректный запрос', { cause: error });
  }

  if (error instanceof SyntaxError && 'type' in error && error.type === 'entity.parse.failed') {
    return new BadRequestError('Некорректный JSON', { cause: error });
  }

  if (error instanceof Error && 'type' in error && error.type === 'charset.unsupported'
    && 'status' in error && error.status === 415) {
    return new BadRequestError('Неподдерживаемая кодировка JSON', { cause: error });
  }

  if (error instanceof MongooseError.ValidationError) {
    return new BadRequestError('Некорректные данные товара', { cause: error });
  }

  if (error instanceof MongooseError.CastError && error.path === '_id') {
    return new BadRequestError('Некорректный идентификатор товара', { cause: error });
  }

  if (error instanceof mongo.MongoServerError && error.code === 11000
    && error.keyPattern?.title === 1) {
    return new ConflictError(error);
  }

  return new InternalServerError(error);
};

const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) return next(error);

  const { status, message } = toHttpError(error);
  return res.status(status).json({ message });
};

export default errorHandler;
