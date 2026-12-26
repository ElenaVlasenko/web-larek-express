import ProductModel from '../models/product';
import type { FindPrices } from '../use-cases/orders';
import {
  DeleteProduct, IsImageShared, Product, ProductInput, UpdateProduct,
} from '../use-cases/products';

const toProduct = (document: InstanceType<typeof ProductModel>): Product => ({
  _id: document._id.toString(),
  title: document.title,
  image: {
    fileName: document.image.fileName,
    originalName: document.image.originalName,
  },
  category: document.category,
  ...(typeof document.description !== 'string' ? {} : { description: document.description }),
  price: document.price,
});

export const list = async (): Promise<Product[]> => {
  const documents = await ProductModel.find();
  return documents.map(toProduct);
};

export const create = async (input: ProductInput): Promise<Product> => {
  const document = await new ProductModel(input).save();
  return toProduct(document);
};

export const findPrices: FindPrices = async (ids) => {
  const documents = await ProductModel.find({ _id: { $in: ids } }).select('_id price');
  return documents.map((document) => ({ _id: document._id.toString(), price: document.price }));
};

export const update: UpdateProduct = async (id, changes) => {
  const document = await ProductModel.findByIdAndUpdate(
    id,
    { $set: changes },
    { runValidators: true, new: true },
  );
  return document && toProduct(document);
};

export const remove: DeleteProduct = async (id) => {
  const document = await ProductModel.findByIdAndDelete(id);
  return document && toProduct(document);
};

export const isImageShared: IsImageShared = async (fileName) => (
  await ProductModel.exists({ 'image.fileName': fileName }) !== null
);
