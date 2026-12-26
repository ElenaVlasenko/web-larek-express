import { Router, type RequestHandler } from 'express';
import multer from 'multer';

const uploadRoutes = (access: RequestHandler, controller: RequestHandler, sizeLimit: number) => {
  const router = Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: sizeLimit + 1 } });
  router.post('/', access, upload.single('file'), controller);
  return router;
};

export default uploadRoutes;
