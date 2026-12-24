import { Schema, model } from 'mongoose';

const imageSchema = new Schema({
  fileName: { type: String, required: true },
  originalName: { type: String, required: true },
}, { _id: false });

const productSchema = new Schema({
  title: {
    type: String, required: true, unique: true, minlength: 2, maxlength: 30,
  },
  image: { type: imageSchema, required: true },
  category: { type: String, required: true },
  description: { type: String },
  price: { type: Number, default: null },
});

export default model('product', productSchema);
