import { compare, hash, truncates } from 'bcryptjs';

export const fitsPasswordLimit = (password: string): boolean => !truncates(password);

export const hashPassword = (password: string): Promise<string> => hash(password, 12);
export const comparePassword = async (password: string, passwordHash: string): Promise<boolean> => (
  fitsPasswordLimit(password) && compare(password, passwordHash)
);
