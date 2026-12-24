import { RequestHandler } from 'express';
import {
  createProduct, listProducts, Product, ProductInput,
} from '../use-cases/products';

type ProductAccess = {
  list: () => Promise<Product[]>;
  create: (input: ProductInput) => Promise<Product>;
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

  const create: RequestHandler = async (req, res, next) => {
    try {
      res.status(201).json(await createProduct(access.create, req.body));
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  };

  return { list, create };
};

export default productControllers;
