import type { AuthDependencies, PublicUser } from '../use-cases/auth';
import UserModel from '../models/user';

const toPublicUser = (
  user: InstanceType<typeof UserModel>,
): PublicUser => ({
  email: user.email,
  name: user.name,
});

export default toPublicUser;

export const createUser: AuthDependencies['createUser'] = async ({ email, password, name }) => {
  const document = await new UserModel({ email, password, name }).save();
  return { id: document._id.toString(), user: toPublicUser(document) };
};

export const findForLogin: AuthDependencies['findForLogin'] = async (email) => {
  const document = await UserModel.findOne({ email }).select('+password');
  if (!document) return null;
  return {
    id: document._id.toString(),
    user: toPublicUser(document),
    passwordHash: document.password,
  };
};

export const saveSession: AuthDependencies['saveSession'] = async (id, token) => {
  const result = await UserModel.updateOne({ _id: id }, { $push: { tokens: { token } } });
  if (result.modifiedCount !== 1) throw new Error('Не удалось сохранить сессию');
};

export const findUser = async (id: string): Promise<PublicUser | null> => {
  const document = await UserModel.findById(id);
  return document ? toPublicUser(document) : null;
};
