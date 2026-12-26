import { Router, RequestHandler } from 'express';
import { validateLogin, validateRegistration } from '../middlewares/validation';

const authRoutes = (
  controllers: { register: RequestHandler; login: RequestHandler; getCurrentUser: RequestHandler },
  auth: RequestHandler,
) => {
  const router = Router();
  router.get('/user', auth, controllers.getCurrentUser);
  router.post('/register', validateRegistration, controllers.register);
  router.post('/login', validateLogin, controllers.login);
  return router;
};

export default authRoutes;
