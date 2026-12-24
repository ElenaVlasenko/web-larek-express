import { RequestHandler } from 'express';
import BadRequestError from '../errors/bad-request';
import {
  createProduct, listProducts, ListProducts, CreateProduct, ProductInput,
} from '../use-cases/products';

type ProductAccess = {
  list: ListProducts;
  create: CreateProduct;
};

const isProduct = (body: unknown): body is ProductInput => (
  typeof body === 'object' && body !== null
  && 'title' in body && typeof body.title === 'string'
  && 'category' in body && typeof body.category === 'string'
  && 'image' in body && typeof body.image === 'object' && body.image !== null
  && 'fileName' in body.image && typeof body.image.fileName === 'string'
  && 'originalName' in body.image && typeof body.image.originalName === 'string'
  && (!('description' in body) || typeof body.description === 'string')
  && (!('price' in body) || body.price === null || typeof body.price === 'number')
);

const productControllers = (access: ProductAccess) => {
  const list: RequestHandler = async (_req, res, next) => {
    try {
      res.json(await listProducts(access.list));
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  };

  const create: RequestHandler<object, unknown, unknown> = async (req, res, next) => {
    try {
      if (!isProduct(req.body)) {
        return next(new BadRequestError('Некорректные данные товара'));
      }
      const {
        title, category, image, description, price,
      } = req.body;
      res.status(201).json(await createProduct(access.create, {
        title, category, image, description, price,
      }));
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  };

  return { list, create };
};

export default productControllers;
