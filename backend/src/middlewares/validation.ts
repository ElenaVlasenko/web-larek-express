import { celebrate, Joi, Segments } from 'celebrate';

const headers = Joi.object({
  'content-type': Joi.string().pattern(/^application\/json(?:\s*;.*)?$/i).messages({ 'string.pattern.base': 'Content-Type должен быть application/json' }).required(),
}).unknown();

const options = { convert: false };

const productId = Joi.string().pattern(/^[a-f\d]{24}$/i).messages({ 'string.pattern.base': 'Некорректный идентификатор товара' });
const product = Joi.object({
  title: Joi.string().min(2).max(30),
  image: Joi.object({
    fileName: Joi.string().required(),
    originalName: Joi.string().required(),
  }),
  category: Joi.string(),
  description: Joi.string().allow(''),
  price: Joi.number().min(0).allow(null),
}).required();

export const validateProduct = celebrate({
  [Segments.HEADERS]: headers,
  [Segments.BODY]: product.fork(['title', 'image', 'category'], (field) => field.required()),
}, options);

export const validateProductUpdate = celebrate({
  [Segments.HEADERS]: headers,
  [Segments.PARAMS]: Joi.object({ productId: productId.required() }),
  [Segments.BODY]: product,
}, options);

export const validateProductDelete = celebrate({
  [Segments.PARAMS]: Joi.object({ productId: productId.required() }),
}, options);

export const validateOrder = celebrate({
  [Segments.HEADERS]: headers,
  [Segments.BODY]: Joi.object({
    payment: Joi.string().valid('card', 'online').required(),
    email: Joi.string().email().required(),
    phone: Joi.string().allow('').required(),
    address: Joi.string().allow('').required(),
    total: Joi.number().required(),
    items: Joi.array().items(productId).min(1).required(),
  }).required(),
}, options);

const credentials = {
  email: Joi.string().email({ tlds: { allow: false } }).required(),
  password: Joi.string().required(),
};

export const validateRegistration = celebrate({
  [Segments.HEADERS]: headers,
  [Segments.BODY]: Joi.object({
    ...credentials,
    // bcrypt only considers the first 72 bytes of a password.
    password: credentials.password.min(6).max(72, 'utf8'),
    name: Joi.string().min(2).max(30),
  }).required(),
}, options);

export const validateLogin = celebrate({
  [Segments.HEADERS]: headers,
  [Segments.BODY]: Joi.object(credentials).required(),
}, options);
