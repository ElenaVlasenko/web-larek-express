export default class NotFoundError extends Error {
  readonly status = 404;

  constructor(message = 'Маршрут не найден') {
    super(message);
  }
}
