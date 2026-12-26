import { IProduct } from '../../../utils/types';

// Typed text comes from the form hook; a number or null is the stored price.
export interface ProductFormValues extends Pick<IProduct, 'title' | 'description'> {
	price: IProduct['price'] | string;
}



