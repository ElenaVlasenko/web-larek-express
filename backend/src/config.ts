import dotenv from 'dotenv';

dotenv.config();

const config = {
  port: Number(process.env.PORT ?? 3000),
  dbAddress: process.env.DB_ADDRESS ?? 'mongodb://127.0.0.1:27017/weblarek',
  originAllow: process.env.ORIGIN_ALLOW ?? 'http://localhost:5173',
};

export default config;
