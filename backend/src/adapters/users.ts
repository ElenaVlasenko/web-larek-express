import UserModel from '../models/user';

const toPublicUser = (
  user: InstanceType<typeof UserModel>,
): { email: string; name: string } => ({
  email: user.email,
  name: user.name,
});

export default toPublicUser;
