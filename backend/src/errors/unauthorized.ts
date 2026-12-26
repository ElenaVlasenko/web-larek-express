export default class UnauthorizedError extends Error {
  readonly status = 401;
}
