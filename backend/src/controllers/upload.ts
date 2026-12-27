import type { RequestHandler } from 'express';
import BadRequestError from '../errors/bad-request';
import { uploadImage } from '../use-cases/upload';

type Store = Parameters<typeof uploadImage>[1];

const uploadController = (store: Store, sizeLimit: number, publicPath: string): RequestHandler => (
  async (req, res, next) => {
    try {
      if (!req.file || req.file.size > sizeLimit) return next(new BadRequestError('Некорректный файл'));
      const result = await uploadImage({
        bytes: req.file.buffer, originalName: req.file.originalname, mimeType: req.file.mimetype,
      }, store, publicPath);
      if (!result.ok) return next(new BadRequestError('Некорректный файл'));
      return res.status(201).json({ fileName: result.fileName, originalName: result.originalName });
    } catch (error: unknown) {
      return next(error);
    }
  }
);

export default uploadController;
