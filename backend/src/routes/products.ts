import { Router, RequestHandler } from 'express';
import { validateProduct } from '../middlewares/validation';

type ProductControllers = { list: RequestHandler; create: RequestHandler };

const productRoutes = (controllers: ProductControllers) => {
  const router = Router();
  router.get('/', controllers.list);
  router.post('/', validateProduct, controllers.create);
  return router;
};

export default productRoutes;
