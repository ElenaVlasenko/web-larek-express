import express from 'express';
import cors from 'cors';
import mongoose from 'mongoose';
import config from './config';

const app = express();

app.use(cors({ origin: config.originAllow }));
app.use(express.json());

mongoose.connect(config.dbAddress)
  .then(() => {
    app.listen(config.port);
  })
  .catch((error: unknown) => {
    console.error('Failed to connect to MongoDB:', error);
    process.exitCode = 1;
  });
