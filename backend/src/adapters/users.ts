import type {
  AuthDependencies, ChangeSession, FindUser, PublicUser,
} from '../use-cases/auth';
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

export const findUser: FindUser = async (id) => {
  const document = await UserModel.findById(id);
  return document ? toPublicUser(document) : null;
};

// Match and consume in one write so a concurrent replay cannot win twice.
export const changeSession: ChangeSession = async ({ id, token }, change) => {
  const document = await UserModel.findOneAndUpdate(
    { _id: id, 'tokens.token': token },
    change.action === 'replace'
      ? { $set: { 'tokens.$': { token: change.token } } }
      : { $pull: { tokens: { token } } },
    { new: true, runValidators: true },
  );
  if (document) return { status: 'ok', user: toPublicUser(document) };
  return await UserModel.exists({ _id: id }) ? { status: 'revoked' } : { status: 'missing-user' };
};
