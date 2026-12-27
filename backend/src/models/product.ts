import { Schema, model } from 'mongoose';
import type { ProductInput } from '../use-cases/products';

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

type ImageCleanup = (image: ProductInput['image']) => Promise<void>;

// Mongoose copies query middleware when the model is compiled, so the hook has
// to exist at import. The pinned image directory only opens later during
// startup, therefore its cleanup is bound separately.
let release: ImageCleanup = async () => {
  throw new Error('Очистка изображений не настроена');
};

/** Sets the cleanup that runs after a product is deleted; call before serving requests. */
export const bindImageCleanup = (cleanup: ImageCleanup): void => {
  release = cleanup;
};

// The document is already deleted when this runs. A failed cleanup is only
// reported: a rejection would fail a request whose effect cannot be undone.
productSchema.post('findOneAndDelete', async (product: Pick<ProductInput, 'image'> | null) => {
  if (!product) return;
  try {
    await release(product.image);
  } catch {
    console.error('Не удалось удалить изображение удалённого товара');
  }
});

export default model('product', productSchema);
