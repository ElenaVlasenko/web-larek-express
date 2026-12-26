import { Router, RequestHandler } from 'express';
import type productControllers from '../controllers/products';
import {
  validateProduct, validateProductDelete, validateProductUpdate,
} from '../middlewares/validation';

type ProductControllers = ReturnType<typeof productControllers>;

const productRoutes = (controllers: ProductControllers, auth: RequestHandler) => {
  const router = Router();
  router.get('/', controllers.list);
  // Access is checked before data and identifier, so an unknown caller cannot probe products.
  router.post('/', auth, validateProduct, controllers.create);
  router.patch('/:productId', auth, validateProductUpdate, controllers.update);
  router.delete('/:productId', auth, validateProductDelete, controllers.remove);
  return router;
};

export default productRoutes;
