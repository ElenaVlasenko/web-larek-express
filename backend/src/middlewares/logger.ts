import { errorLogger as expressErrorLogger, logger as expressLogger } from 'express-winston';
import winston from 'winston';

// Without headers and body so that tokens and personal data never reach the files.
const requestWhitelist = ['url', 'method', 'httpVersion', 'originalUrl', 'query'];

export const requestLogger = expressLogger({
  transports: [new winston.transports.File({ filename: 'request.log' })],
  format: winston.format.json(),
  requestWhitelist,
});

export const errorLogger = expressErrorLogger({
  transports: [new winston.transports.File({ filename: 'error.log' })],
  format: winston.format.json(),
  requestWhitelist,
  msg: '{{err.message}}',
});
