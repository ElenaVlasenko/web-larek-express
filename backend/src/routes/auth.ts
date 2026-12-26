import { Router, RequestHandler } from 'express';
import type authControllers from '../controllers/auth';
import { validateLogin, validateRegistration } from '../middlewares/validation';

const authRoutes = (
  controllers: ReturnType<typeof authControllers>,
  auth: { access: RequestHandler; refresh: RequestHandler; logout: RequestHandler },
) => {
  const router = Router();
  router.get('/user', auth.access, controllers.getCurrentUser);
  router.get('/token', auth.refresh, controllers.refreshAccessToken);
  router.get('/logout', auth.logout, controllers.logout);
  router.post('/register', validateRegistration, controllers.register);
  router.post('/login', validateLogin, controllers.login);
  return router;
};

export default authRoutes;
