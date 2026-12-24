export default class NotFoundError extends Error {
  readonly status = 404;

  constructor() {
    super('Маршрут не найден');
  }
}
