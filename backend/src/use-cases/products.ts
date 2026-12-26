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

/** A successful move returns compensation scoped to this particular file. */
export type MoveImage = (fileName: string) => Promise<null | (() => Promise<void>)>;

const saveProduct = async (
  move: MoveImage,
  image: ProductInput['image'] | undefined,
  save: () => Promise<Product | null>,
) => {
  const undo = image && await move(image.fileName);
  if (undo === null) return { status: 'invalidImage' as const };

  let product;
  try {
    product = await save();
  } catch (error: unknown) {
    try {
      await undo?.();
    } catch (rollbackError: unknown) {
      throw new AggregateError([error, rollbackError], 'Не удалось отменить перенос', { cause: error });
    }
    throw error;
  }
  if (!product) {
    await undo?.();
    return { status: 'missing' as const };
  }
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
