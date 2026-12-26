import dotenv from 'dotenv';

dotenv.config();

const requireSecret = (name: string, value: string | undefined): string => {
  if (value === undefined || value.trim().length === 0) {
    console.error(`Переменная окружения ${name} обязательна и не может быть пустой`);
    process.exit(1);
  }
  return value;
};

const jwtAccessSecret = requireSecret('JWT_ACCESS_SECRET', process.env.JWT_ACCESS_SECRET);
const jwtRefreshSecret = requireSecret('JWT_REFRESH_SECRET', process.env.JWT_REFRESH_SECRET);

if (jwtAccessSecret === jwtRefreshSecret) {
  console.error('Секреты подписи access- и refresh-токенов должны различаться');
  process.exit(1);
}

const config = {
  port: Number(process.env.PORT ?? 3000),
  dbAddress: process.env.DB_ADDRESS ?? 'mongodb://127.0.0.1:27017/weblarek',
  originAllow: process.env.ORIGIN_ALLOW ?? 'http://localhost:5173',
  jwtAccessSecret,
  jwtRefreshSecret,
  authAccessTokenExpiry: process.env.AUTH_ACCESS_TOKEN_EXPIRY ?? '10m',
  authRefreshTokenExpiry: process.env.AUTH_REFRESH_TOKEN_EXPIRY ?? '7d',
};

export default config;
