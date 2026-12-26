import { Router } from 'express';
import type productControllers from '../controllers/products';
import { validateProduct, validateProductUpdate } from '../middlewares/validation';

type ProductControllers = ReturnType<typeof productControllers>;

const productRoutes = (controllers: ProductControllers) => {
  const router = Router();
  router.get('/', controllers.list);
  router.post('/', validateProduct, controllers.create);
  router.patch('/:productId', validateProductUpdate, controllers.update);
  return router;
};

export default productRoutes;
