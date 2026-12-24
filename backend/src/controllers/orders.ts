import { RequestHandler } from 'express';
import isEmail from 'validator/lib/isEmail';
import BadRequestError from '../errors/bad-request';
import { FindPrices, OrderInput, placeOrder } from '../use-cases/orders';

const isOrder = (body: unknown): body is OrderInput => (
  typeof body === 'object' && body !== null
  && 'payment' in body && (body.payment === 'card' || body.payment === 'online')
  && 'email' in body && typeof body.email === 'string' && isEmail(body.email)
  && 'phone' in body && typeof body.phone === 'string'
  && 'address' in body && typeof body.address === 'string'
  && 'total' in body && typeof body.total === 'number'
  && 'items' in body && Array.isArray(body.items)
  && body.items.every((id: unknown) => typeof id === 'string')
);

const orderMessages = {
  'empty-order': 'Заказ не содержит товаров',
  'missing-product': 'Товар из заказа не найден',
  'unavailable-price': 'Товар без цены нельзя заказать',
  'wrong-total': 'Неверная сумма заказа',
};

const orderController = (findPrices: FindPrices): RequestHandler<object, unknown, unknown> => (
  async (req, res, next) => {
    try {
      if (!isOrder(req.body)) {
        return next(new BadRequestError('Некорректные данные заказа'));
      }
      const result = await placeOrder(findPrices, {
        ...req.body,
        items: req.body.items.map((id) => id.toLowerCase()),
      });
      if (!result.ok) {
        return next(new BadRequestError(orderMessages[result.reason]));
      }
      res.json(result.order);
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  }
);

export default orderController;
