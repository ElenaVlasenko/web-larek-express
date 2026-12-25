import { celebrate, Joi, Segments } from 'celebrate';

const headers = Joi.object({
  'content-type': Joi.string().pattern(/^application\/json(?:\s*;.*)?$/i).messages({ 'string.pattern.base': 'Content-Type должен быть application/json' }).required(),
}).unknown();

const options = { convert: false };

export const validateProduct = celebrate({
  [Segments.HEADERS]: headers,
  [Segments.BODY]: Joi.object({
    title: Joi.string().min(2).max(30).required(),
    image: Joi.object({
      fileName: Joi.string().required(),
      originalName: Joi.string().required(),
    }).required(),
    category: Joi.string().required(),
    description: Joi.string().allow(''),
    price: Joi.number().min(0).allow(null),
  }).required(),
}, options);

export const validateOrder = celebrate({
  [Segments.HEADERS]: headers,
  [Segments.BODY]: Joi.object({
    payment: Joi.string().valid('card', 'online').required(),
    email: Joi.string().email().required(),
    phone: Joi.string().allow('').required(),
    address: Joi.string().allow('').required(),
    total: Joi.number().required(),
    items: Joi.array().items(Joi.string().pattern(/^[a-f\d]{24}$/i).messages({ 'string.pattern.base': 'Некорректный идентификатор товара' })).min(1).required(),
  }).required(),
}, options);
