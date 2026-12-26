import { Schema, model } from 'mongoose';
import isEmail from 'validator/lib/isEmail';
import { hashPassword } from '../adapters/passwords';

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
    select: false,
  },
  tokens: { type: [tokenSchema], default: [], select: false },
});

userSchema.pre('save', async function hashModifiedPassword() {
  if (this.isModified('password')) this.password = await hashPassword(this.password);
});

export default model('user', userSchema);
