import { randomUUID } from 'crypto';
import type { Product } from './products';

export type OrderInput = {
  payment: 'card' | 'online';
  email: string;
  phone: string;
  address: string;
  total: number;
  items: string[];
};

export type FindPrices = (ids: string[]) => Promise<Pick<Product, '_id' | 'price'>[]>;

type OrderResult =
  | { ok: true; order: { id: string; total: number } }
  | { ok: false; reason: 'empty-order' | 'missing-product' | 'unavailable-price' | 'wrong-total' };

export const placeOrder = async (
  findPrices: FindPrices,
  { items, total }: OrderInput,
): Promise<OrderResult> => {
  if (!items.length) return { ok: false, reason: 'empty-order' };

  const products = await findPrices(items);
  const prices = new Map(products.map((product) => [product._id, product.price]));

  // Each occurrence is a separate position, even when the lookup returns a single row.
  let amount = 0;
  for (let index = 0; index < items.length; index += 1) {
    const price = prices.get(items[index]);
    if (price === undefined) return { ok: false, reason: 'missing-product' };
    if (price === null) return { ok: false, reason: 'unavailable-price' };
    amount += price;
  }

  if (amount !== total) return { ok: false, reason: 'wrong-total' };
  return { ok: true, order: { id: randomUUID(), total: amount } };
};
