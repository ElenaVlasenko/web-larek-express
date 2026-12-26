export default class ConflictError extends Error {
  readonly status = 409;
}
