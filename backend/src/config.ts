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

const lifetimeSeconds = (value: string): number => {
  const match = /^(\d+)([smhd])$/.exec(value);
  const units: Record<string, number> = {
    s: 1, m: 60, h: 3600, d: 86400,
  };
  const seconds = match && Number(match[1]) * units[match[2]];
  if (!seconds || !Number.isSafeInteger(seconds * 1000)) {
    throw new Error('Укажите положительный срок действия JWT в s, m, h или d');
  }
  return seconds;
};

const uploadSize = (value: string): number => {
  const match = /^(\d+)(B|KB|MB)$/.exec(value);
  const units: Record<string, number> = { B: 1, KB: 1024, MB: 1024 * 1024 };
  const bytes = match && Number(match[1]) * units[match[2]];
  if (!bytes || !Number.isSafeInteger(bytes + 1) || bytes > 100 * 1024 * 1024) {
    throw new Error('Укажите положительный лимит файла до 100MB в B, KB или MB');
  }
  return bytes;
};

const uploadPublicPath = (value: string): string => {
  if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(value)) {
    throw new Error('UPLOAD_PATH должен быть безопасным относительным путём');
  }
  return value;
};

const config = {
  uploadPathTemp: process.env.UPLOAD_PATH_TEMP ?? 'temp',
  uploadPath: uploadPublicPath(process.env.UPLOAD_PATH ?? 'images'),
  uploadSizeLimit: uploadSize(process.env.UPLOAD_SIZE_LIMIT ?? '5MB'),
  port: Number(process.env.PORT ?? 3000),
  dbAddress: process.env.DB_ADDRESS ?? 'mongodb://127.0.0.1:27017/weblarek',
  originAllow: process.env.ORIGIN_ALLOW ?? 'http://localhost:5173',
  jwtAccessSecret,
  jwtRefreshSecret,
  authAccessTokenExpiry: lifetimeSeconds(process.env.AUTH_ACCESS_TOKEN_EXPIRY ?? '10m'),
  authRefreshTokenExpiry: lifetimeSeconds(process.env.AUTH_REFRESH_TOKEN_EXPIRY ?? '7d'),
};

export default config;
