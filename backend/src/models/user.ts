import { Schema, model } from 'mongoose';
import isEmail from 'validator/lib/isEmail';
import { fitsPasswordLimit, hashPassword } from '../adapters/passwords';

const strictString = (value: unknown) => {
  if (typeof value !== 'string') throw new Error('Ожидается строка');
  return value;
};

const tokenSchema = new Schema({
  token: { type: String, required: [true, 'Укажите токен'], cast: [strictString, 'Токен должен быть строкой'] },
}, { _id: false });

const userSchema = new Schema({
  name: {
    type: String,
    default: 'Ё-мое',
    minlength: [2, 'Имя должно содержать не менее 2 символов'],
    maxlength: [30, 'Имя должно содержать не более 30 символов'],
    cast: [strictString, 'Имя должно быть строкой'],
    validate: { validator: (value: unknown): boolean => value !== null, message: 'Имя должно быть строкой' },
  },
  email: {
    type: String,
    required: [true, 'Укажите email'],
    unique: true,
    cast: [strictString, 'Email должен быть строкой'],
    validate: { validator: (value: string): boolean => isEmail(value), message: 'Укажите корректный email' },
  },
  password: {
    type: String,
    required: [true, 'Укажите пароль'],
    minlength: [6, 'Пароль должен содержать не менее 6 символов'],
    cast: [strictString, 'Пароль должен быть строкой'],
    validate: {
      validator: fitsPasswordLimit,
      message: 'Пароль должен занимать не более 72 байт в UTF-8',
    },
    select: false,
  },
  tokens: {
    type: [tokenSchema],
    default: [],
    select: false,
    validate: {
      validator: (value: unknown): boolean => Array.isArray(value)
        && value.every((token: unknown) => token !== null && typeof token === 'object'),
      message: 'Сессии должны быть массивом объектов с токенами',
    },
  },
});

userSchema.pre('save', async function hashModifiedPassword() {
  if (this.isModified('password')) this.password = await hashPassword(this.password);
});

// Password writes must go through document validation and save middleware.
userSchema.pre('insertMany', () => {
  throw new Error('Создавайте пользователей через save');
});
userSchema.pre('bulkWrite', () => {
  throw new Error('Изменяйте пользователей через save или операции с сессиями');
});
userSchema.pre(['replaceOne', 'findOneAndReplace'], () => {
  throw new Error('Заменяйте пользователей через save');
});

const isToken = (value: unknown): boolean => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length === 1 && entries[0][0] === 'token'
    && typeof entries[0][1] === 'string' && entries[0][1].length > 0;
};

// Query writes are limited to session updates; upserts and pipelines bypass save.
userSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate'], function guardUpdates() {
  const update = this.getUpdate();
  if (!update || Array.isArray(update) || this.getOptions().upsert) {
    throw new Error('Используйте save для изменения пользователя');
  }
  const valid = Object.entries(update).every(([operator, fields]: [string, unknown]) => {
    if (!['$set', '$push', '$addToSet', '$pull'].includes(operator)
      || fields === null || typeof fields !== 'object' || Array.isArray(fields)) return false;
    return Object.entries(fields).every(([key, value]) => {
      if (operator === '$set' && key === 'tokens.$') return isToken(value);
      if (key !== 'tokens') return false;
      if (operator === '$set') return Array.isArray(value) && value.every(isToken);
      if (operator === '$pull') return value !== null && typeof value === 'object';
      return isToken(value);
    });
  });
  if (!valid) throw new Error('Разрешены только операции с сессиями');
  this.setOptions({ runValidators: true });
});

export default model('user', userSchema);
