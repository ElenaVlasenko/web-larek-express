export type ProductInput = {
  title: string;
  image: { fileName: string; originalName: string };
  category: string;
  description?: string;
  price?: number | null;
};

export type Product = ProductInput & { _id: string; price: number | null };

export type ListProducts = () => Promise<Product[]>;
export type CreateProduct = (input: ProductInput) => Promise<Product>;

export const listProducts = async (list: ListProducts) => {
  const items = await list();
  return { items, total: items.length };
};

export type UpdateProduct = (id: string, changes: Partial<ProductInput>) => Promise<Product | null>;

/** The moved file stays hidden until the caller publishes it after a successful save. */
export type MoveImage = (fileName: string) => Promise<null | {
  publish: () => void;
  rollback: () => Promise<void>;
}>;

const saveProduct = async (
  move: MoveImage,
  image: ProductInput['image'] | undefined,
  save: () => Promise<Product | null>,
) => {
  const transfer = image && await move(image.fileName);
  if (transfer === null) return { status: 'invalidImage' as const };

  let product;
  try {
    product = await save();
  } catch (error: unknown) {
    try {
      await transfer?.rollback();
    } catch (rollbackError: unknown) {
      throw new AggregateError([error, rollbackError], 'Не удалось отменить перенос', { cause: error });
    }
    throw error;
  }
  if (!product) {
    await transfer?.rollback();
    return { status: 'missing' as const };
  }
  transfer?.publish();
  return { status: 'saved' as const, product };
};

export const createProduct = (create: CreateProduct, move: MoveImage, input: ProductInput) => (
  saveProduct(move, input.image, () => create(input))
);

export const updateProduct = (
  update: UpdateProduct,
  move: MoveImage,
  id: string,
  changes: Partial<ProductInput>,
) => saveProduct(move, changes.image, () => update(id, changes));
