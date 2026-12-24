export type ProductInput = {
  title: string;
  image: { fileName: string; originalName: string };
  category: string;
  description?: string;
  price?: number | null;
};

export type Product = ProductInput & { _id: string; price: number | null };

type ListProducts = () => Promise<Product[]>;
type CreateProduct = (input: ProductInput) => Promise<Product>;

export const listProducts = async (list: ListProducts) => {
  const items = await list();
  return { items, total: items.length };
};

export const createProduct = (create: CreateProduct, input: ProductInput) => create(input);
