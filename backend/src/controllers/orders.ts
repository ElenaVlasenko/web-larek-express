import { RequestHandler } from 'express';
import { FindPrices, OrderInput, placeOrder } from '../use-cases/orders';

const orderController = (findPrices: FindPrices): RequestHandler<object, unknown, OrderInput> => (
  async (req, res, next) => {
    try {
      const result = await placeOrder(findPrices, {
        ...req.body,
        items: req.body.items.map((id) => id.toLowerCase()),
      });
      if (!result.ok) {
        return next(Object.assign(new Error(result.reason), { status: 400 }));
      }
      res.json(result.order);
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  }
);

export default orderController;
