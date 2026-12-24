import { RequestHandler } from 'express';
import BadRequestError from '../errors/bad-request';
import { FindPrices, OrderInput, placeOrder } from '../use-cases/orders';

const orderMessages = {
  'empty-order': 'Заказ не содержит товаров',
  'missing-product': 'Товар из заказа не найден',
  'unavailable-price': 'Товар без цены нельзя заказать',
  'wrong-total': 'Неверная сумма заказа',
};

const orderController = (findPrices: FindPrices): RequestHandler<object, unknown, OrderInput> => (
  async (req, res, next) => {
    try {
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
