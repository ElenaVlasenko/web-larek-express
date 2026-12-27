import { Schema, model } from 'mongoose';

const strictString = (value: unknown) => {
  if (typeof value !== 'string') throw new Error('Ожидается строка');
  return value;
};

const strictNumber = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Ожидается число');
  return value;
};

const imageSchema = new Schema({
  fileName: { type: String, required: [true, 'Укажите имя файла'], cast: [strictString, 'Имя файла должно быть строкой'] },
  originalName: { type: String, required: [true, 'Укажите исходное имя файла'], cast: [strictString, 'Исходное имя файла должно быть строкой'] },
}, { _id: false });

const productSchema = new Schema({
  title: {
    type: String,
    required: [true, 'Укажите название'],
    unique: true,
    minlength: [2, 'Название должно содержать не менее 2 символов'],
    maxlength: [30, 'Название должно содержать не более 30 символов'],
    cast: [strictString, 'Название должно быть строкой'],
  },
  image: { type: imageSchema, required: [true, 'Укажите изображение'] },
  category: { type: String, required: [true, 'Укажите категорию'], cast: [strictString, 'Категория должна быть строкой'] },
  description: {
    type: String,
    cast: [strictString, 'Описание должно быть строкой'],
    validate: { validator: (value: unknown) => value !== null, message: 'Описание должно быть строкой' },
  },
  price: {
    type: Number,
    default: null,
    min: [0, 'Цена не может быть отрицательной'],
    cast: [strictNumber, 'Цена должна быть числом или null'],
  },
});

export default model('product', productSchema);
