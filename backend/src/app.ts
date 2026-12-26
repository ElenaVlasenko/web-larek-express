import path from 'path';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import mongoose from 'mongoose';
import config from './config';
import * as products from './adapters/products';
import orderController from './controllers/orders';
import productControllers from './controllers/products';
import NotFoundError from './errors/not-found';
import errorHandler from './middlewares/error-handler';
import { errorLogger, requestLogger } from './middlewares/logger';
import orderRoutes from './routes/orders';
import productRoutes from './routes/products';

const app = express();

app.use(requestLogger);
app.use(cors({ origin: config.originAllow, credentials: true }));
app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/product', productRoutes(productControllers(products)));
app.use('/order', orderRoutes(orderController(products.findPrices)));
app.use((_req, _res, next) => next(new NotFoundError()));
app.use(errorLogger);
app.use(errorHandler);

mongoose.connect(config.dbAddress)
  .then(() => {
    app.listen(config.port);
  })
  .catch((error: unknown) => {
    console.error('Failed to connect to MongoDB:', error);
    process.exitCode = 1;
  });
