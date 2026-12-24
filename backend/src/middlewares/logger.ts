import {
  errorLogger as expressErrorLogger, logger as expressLogger, type RequestFilter,
} from 'express-winston';
import winston from 'winston';
import { toHttpError } from './error-handler';

// The query string carries tokens, so everywhere below only the path is kept.
const pathOf = (value: string | undefined) => (value ?? '').split('?')[0];

const requestFilter: RequestFilter = (req, propName) => {
  if (propName === 'url' || propName === 'originalUrl') return pathOf(req[propName]);
  return req[propName];
};

// Without query, headers and body so that secrets never reach the files.
const requestWhitelist = ['url', 'method', 'httpVersion', 'originalUrl'];

// The message is fixed on purpose: express-winston re-interprets a function
// result containing {{ }} as a template, and a user-controlled path must
// never be evaluated as one. Method and path stay in the filtered metadata.
export const requestLogger = expressLogger({
  transports: [new winston.transports.File({ filename: 'request.log' })],
  format: winston.format.json(),
  requestWhitelist,
  requestFilter,
  msg: 'HTTP request',
});

// Only the status category of the central handler and the filtered request are
// logged; the thrown value with its message, cause and stack never reaches the
// file, so parser bodies or adapter details cannot leak.
export const errorLogger = expressErrorLogger({
  transports: [new winston.transports.File({ filename: 'error.log' })],
  format: winston.format.json(),
  requestWhitelist,
  requestFilter,
  msg: 'Ошибка при обработке запроса',
  exceptionToMeta: (error) => ({ status: toHttpError(error).status }),
});
