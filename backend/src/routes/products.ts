import { Router, RequestHandler } from 'express';

type ProductControllers = { list: RequestHandler; create: RequestHandler };

const productRoutes = (controllers: ProductControllers) => {
  const router = Router();
  router.get('/', controllers.list);
  router.post('/', controllers.create);
  return router;
};

export default productRoutes;
