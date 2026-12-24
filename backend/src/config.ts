import dotenv from 'dotenv';

dotenv.config();

const config = {
  port: Number(process.env.PORT ?? 3000),
  originAllow: process.env.ORIGIN_ALLOW ?? 'http://localhost:5173',
};

export default config;
