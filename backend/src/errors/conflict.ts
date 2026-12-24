export default class ConflictError extends Error {
  readonly status = 409;

  constructor(cause: unknown) {
    super('Товар с таким названием уже существует', { cause });
  }
}
