import type { ErrorRequestHandler } from 'express';
import multer from 'multer';
import { isCelebrateError } from 'celebrate';
import { Error as MongooseError, mongo } from 'mongoose';
import UnauthorizedError from '../errors/unauthorized';
import BadRequestError from '../errors/bad-request';
import ConflictError from '../errors/conflict';
import InternalServerError from '../errors/internal-server';
import NotFoundError from '../errors/not-found';

export const toHttpError = (error: unknown) => {
  if (error instanceof BadRequestError || error instanceof NotFoundError
    || error instanceof UnauthorizedError
    || error instanceof ConflictError || error instanceof InternalServerError) {
    return error;
  }

  if (error instanceof multer.MulterError) {
    return new BadRequestError('Некорректный файл', { cause: error });
  }

  if (error instanceof URIError && 'status' in error && error.status === 400) {
    return new BadRequestError('Некорректный путь', { cause: error });
  }

  if (isCelebrateError(error)) {
    return new BadRequestError('Некорректный запрос', { cause: error });
  }

  if (error instanceof SyntaxError && 'type' in error && error.type === 'entity.parse.failed') {
    return new BadRequestError('Некорректный JSON', { cause: error });
  }

  if (error instanceof Error && 'type' in error && error.type === 'charset.unsupported'
    && 'status' in error && error.status === 415) {
    return new BadRequestError('Неподдерживаемая кодировка JSON', { cause: error });
  }

  if (error instanceof MongooseError.ValidationError) {
    return new BadRequestError('Некорректные данные', { cause: error });
  }

  if (error instanceof MongooseError.CastError && error.path === '_id') {
    return new BadRequestError('Некорректный идентификатор', { cause: error });
  }

  if (error instanceof mongo.MongoServerError && error.code === 11000) {
    if (error.keyPattern?.title === 1) {
      return new ConflictError('Товар с таким названием уже существует', { cause: error });
    }
    if (error.keyPattern?.email === 1) {
      return new ConflictError('Пользователь с такой почтой уже существует', { cause: error });
    }
  }

  return new InternalServerError(error);
};

const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) return next(error);

  const { status, message } = toHttpError(error);
  return res.status(status).json({ message });
};

export default errorHandler;
