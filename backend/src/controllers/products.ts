import { RequestHandler } from 'express';
import {
  createProduct, listProducts, ListProducts, CreateProduct, ProductInput,
} from '../use-cases/products';

type ProductAccess = {
  list: ListProducts;
  create: CreateProduct;
};

const productControllers = (access: ProductAccess) => {
  const list: RequestHandler = async (_req, res, next) => {
    try {
      res.json(await listProducts(access.list));
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  };

  const create: RequestHandler<object, unknown, ProductInput> = async (req, res, next) => {
    try {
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
