import path from 'path';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import mongoose from 'mongoose';
import { assertPrivateDirectory, type TempDirectoryAccess, tempDirectoryAccess } from './adapters/files';
import cronScheduler from './adapters/scheduler';
import uploadController from './controllers/upload';
import uploadRoutes from './routes/upload';
import config from './config';
import { comparePassword } from './adapters/passwords';
import tokenAdapter from './adapters/tokens';
import {
  changeSession, createUser, findForLogin, findUser, saveSession,
} from './adapters/users';
import authControllers from './controllers/auth';
import UserModel from './models/user';
import ProductModel, { bindImageCleanup } from './models/product';
import accessGate from './routes/access';
import authRoutes from './routes/auth';
import * as products from './adapters/products';
import orderController from './controllers/orders';
import productControllers from './controllers/products';
import NotFoundError from './errors/not-found';
import authenticateAccess, { authenticateRefresh, requireAccess } from './middlewares/auth';
import errorHandler from './middlewares/error-handler';
import { errorLogger, requestLogger } from './middlewares/logger';
import orderRoutes from './routes/orders';
import productRoutes from './routes/products';
import { removeStaleUploads } from './use-cases/cleanup';
import { discardProductImage } from './use-cases/products';

const staticRoots = ['src', 'dist'].map((directory) => path.resolve(__dirname, '..', directory, 'public'));
staticRoots.push(path.resolve('public'));
const temporaryDirectory = path.resolve(config.uploadPathTemp);
assertPrivateDirectory(temporaryDirectory, staticRoots);

const runCleanup = (access: TempDirectoryAccess): Promise<void> => removeStaleUploads(
  access,
  Date.now(),
  config.uploadCleanupMaxAge,
).then((report) => {
  if (report.failed.length > 0) {
    console.error(`Не удалось удалить временные файлы: ${report.failed.length}`);
  }
});
const app = express();
const access = tokenAdapter('access', config.jwtAccessSecret, config.authAccessTokenExpiry);
const refresh = tokenAdapter('refresh', config.jwtRefreshSecret, config.authRefreshTokenExpiry);
const auth = authControllers({
  changeSession,
  createUser,
  findForLogin,
  comparePassword,
  saveSession,
  issueTokens: (id) => ({ accessToken: access.sign(id), refreshToken: refresh.sign(id) }),
}, config.authRefreshTokenExpiry, findUser);

mongoose.connect(config.dbAddress)
  .then(() => Promise.all([UserModel.init(), ProductModel.init()]))
  .then(() => tempDirectoryAccess(temporaryDirectory, staticRoots))
  .then(async (tempAccess) => {
    const images = await tempAccess.images(config.uploadPath);
    // One pinned access serves both upload storage and cleanup, so the two
    // always operate on the same authorized directory inode.
    app.use(requestLogger);
    app.use(cors({ origin: config.originAllow, credentials: true }));
    // Must stay before the routers and the JSON parser: access is checked
    // before any body is read or path parameter is decoded.
    app.use(accessGate(authenticateAccess(access.verify)));
    app.use('/upload', uploadRoutes(
      requireAccess,
      uploadController(tempAccess.store, config.uploadSizeLimit, config.uploadPath),
      config.uploadSizeLimit,
    ));
    app.use(express.json());
    app.use(cookieParser());
    app.get(`/${config.uploadPath}/:name`, async (req, res, next) => {
      try {
        const bytes = await images.read(req.path);
        if (!bytes) return next();
        return res.type(path.extname(req.path)).send(bytes);
      } catch (error: unknown) {
        return next(error);
      }
    });
    app.use(express.static(path.join(__dirname, 'public')));
    app.use('/auth', authRoutes(auth, {
      access: requireAccess,
      refresh: authenticateRefresh(refresh.verify, 'refresh'),
      logout: authenticateRefresh(refresh.verify, 'logout'),
    }));
    bindImageCleanup((image) => discardProductImage(
      products.isImageShared,
      images.remove,
      image,
    ));
    app.use('/product', productRoutes(
      productControllers({ ...products, move: images.move }),
      requireAccess,
    ));
    app.use('/order', orderRoutes(orderController(products.findPrices)));
    app.use((_req, _res, next) => next(new NotFoundError()));
    app.use(errorLogger);
    app.use(errorHandler);
    // Scheduling starts only after successful initialization: its timer must
    // not keep the process alive or delete anything when startup fails.
    cronScheduler(config.uploadCleanupSchedule, () => runCleanup(tempAccess));
    app.listen(config.port);
  })
  .catch(async () => {
    console.error('Failed to initialize MongoDB or temporary directory');
    await mongoose.disconnect();
    process.exitCode = 1;
  });
