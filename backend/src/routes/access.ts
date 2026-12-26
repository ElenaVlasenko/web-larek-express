import { Router, type RequestHandler } from 'express';

// Express decodes a path parameter while matching a layer, before any handler
// of that layer runs, and answers 400 when decoding fails. Without a parameter
// this pattern matches exactly the paths `/:productId` matches.
const oneSegment = /^\/[^/]+\/?$/i;

/**
 * Admits the protected routes before the request body is parsed, a path
 * parameter is decoded or a file is read, so a caller without access always
 * gets 401. It is the only place where an access token is verified: mount it
 * before the routers, before the JSON parser and after CORS, and give every
 * protected route `requireAccess` as its first handler.
 */
const accessGate = (access: RequestHandler) => {
  const router = Router();
  const upload = Router();
  upload.post('/', access);
  router.use('/upload', upload);
  const session = Router();
  session.get('/user', access);
  router.use('/auth', session);
  const catalog = Router();
  catalog.post('/', access);
  catalog.patch(oneSegment, access);
  catalog.delete(oneSegment, access);
  router.use('/product', catalog);
  return router;
};

export default accessGate;
