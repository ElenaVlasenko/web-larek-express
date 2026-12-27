export default class InternalServerError extends Error {
  readonly status = 500;

  constructor(cause: unknown) {
    super('Внутренняя ошибка сервера', { cause });
  }
}
