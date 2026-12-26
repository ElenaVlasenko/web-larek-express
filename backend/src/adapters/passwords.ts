import { compare, hash, truncates } from 'bcryptjs';

export const hashPassword = (password: string): Promise<string> => hash(password, 12);
export const comparePassword = async (password: string, passwordHash: string): Promise<boolean> => (
  !truncates(password) && compare(password, passwordHash)
);
