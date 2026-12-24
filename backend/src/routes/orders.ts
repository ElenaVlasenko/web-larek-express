import { Router, RequestHandler } from 'express';

const orderRoutes = (create: RequestHandler) => {
  const router = Router();
  router.post('/', create);
  return router;
};

export default orderRoutes;
