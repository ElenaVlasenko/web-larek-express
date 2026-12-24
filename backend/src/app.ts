import path from 'path';
import express from 'express';
import cors from 'cors';
import mongoose from 'mongoose';
import config from './config';
import * as products from './adapters/products';
import productControllers from './controllers/products';
import productRoutes from './routes/products';

const app = express();

app.use(cors({ origin: config.originAllow }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/product', productRoutes(productControllers(products)));

mongoose.connect(config.dbAddress)
  .then(() => {
    app.listen(config.port);
  })
  .catch((error: unknown) => {
    console.error('Failed to connect to MongoDB:', error);
    process.exitCode = 1;
  });
