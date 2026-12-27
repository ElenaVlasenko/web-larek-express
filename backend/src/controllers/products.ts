import { RequestHandler, Response, NextFunction } from 'express';
import BadRequestError from '../errors/bad-request';
import NotFoundError from '../errors/not-found';
import {
  createProduct, deleteProduct, listProducts, updateProduct,
  ListProducts, CreateProduct, DeleteProduct, ProductInput, MoveImage, UpdateProduct,
} from '../use-cases/products';

type ProductAccess = {
  list: ListProducts;
  create: CreateProduct;
  update: UpdateProduct;
  remove: DeleteProduct;
  move: MoveImage;
};

const respond = (
  result: Awaited<ReturnType<typeof updateProduct>>,
  res: Response,
  next: NextFunction,
  status: number,
) => {
  if (result.status === 'invalidImage') return next(new BadRequestError('Некорректное изображение'));
  if (result.status === 'missing') return next(new NotFoundError('Товар не найден'));
  return res.status(status).json(result.product);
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
      const result = await createProduct(access.create, access.move, req.body);
      return respond(result, res, next, 201);
    } catch (error: unknown) {
      return next(error);
    }
  };

  const update: RequestHandler<{ productId: string }, unknown, Partial<ProductInput>> = async (
    req,
    res,
    next,
  ) => {
    try {
      const result = await updateProduct(
        access.update,
        access.move,
        req.params.productId,
        req.body,
      );
      return respond(result, res, next, 200);
    } catch (error: unknown) {
      return next(error);
    }
  };

  const remove: RequestHandler<{ productId: string }> = async (req, res, next) => {
    try {
      const product = await deleteProduct(access.remove, req.params.productId);
      if (!product) return next(new NotFoundError('Товар не найден'));
      return res.json(product);
    } catch (error: unknown) {
      return next(error);
    }
  };

  return {
    list, create, update, remove,
  };
};

export default productControllers;
