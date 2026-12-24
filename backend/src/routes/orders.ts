import { Router, RequestHandler } from 'express';
import { validateOrder } from '../middlewares/validation';

const orderRoutes = (create: RequestHandler) => {
  const router = Router();
  router.post('/', validateOrder, create);
  return router;
};

export default orderRoutes;
