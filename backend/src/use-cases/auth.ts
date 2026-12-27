export type Credentials = { email: string; password: string };
export type Registration = Credentials & { name?: string };
export type PublicUser = { email: string; name: string };
export type FindUser = (id: string) => Promise<PublicUser | null>;
type Account = { id: string; user: PublicUser };
type Tokens = { accessToken: string; refreshToken: string };
export type Session = Tokens & { user: PublicUser };

type Sessions = {
  issueTokens: (id: string) => Tokens;
  saveSession: (id: string, token: string) => Promise<void>;
};

export type AuthDependencies = Sessions & {
  createUser: (input: Registration) => Promise<Account>;
  findForLogin: (email: string) => Promise<(Account & { passwordHash: string }) | null>;
  comparePassword: (password: string, passwordHash: string) => Promise<boolean>;
};

const startSession = async (
  { issueTokens, saveSession }: Sessions,
  { id, user }: Account,
): Promise<Session> => {
  const tokens = issueTokens(id);
  await saveSession(id, tokens.refreshToken);
  return { user, ...tokens };
};

export const register = async (
  dependencies: Sessions & Pick<AuthDependencies, 'createUser'>,
  input: Registration,
): Promise<Session> => startSession(dependencies, await dependencies.createUser(input));

export const login = async (
  dependencies: Omit<AuthDependencies, 'createUser'>,
  { email, password }: Credentials,
): Promise<Session | null> => {
  const account = await dependencies.findForLogin(email);
  if (!account || !await dependencies.comparePassword(password, account.passwordHash)) return null;
  return startSession(dependencies, account);
};

export const getCurrentUser = async (
  findUser: FindUser,
  id: string,
): Promise<PublicUser | null> => findUser(id);

export type ActiveSession = { id: string; token: string };
type SessionFailure = { status: 'revoked' } | { status: 'missing-user' };
export type ChangeSession = (
  session: ActiveSession,
  change: { action: 'replace'; token: string } | { action: 'remove' },
) => Promise<{ status: 'ok'; user: PublicUser } | SessionFailure>;

export const refreshAccessToken = async (
  { issueTokens, changeSession }: Pick<Sessions, 'issueTokens'> & { changeSession: ChangeSession },
  session: ActiveSession,
): Promise<{ status: 'ok'; session: Session } | SessionFailure> => {
  const tokens = issueTokens(session.id);
  const result = await changeSession(session, { action: 'replace', token: tokens.refreshToken });
  if (result.status !== 'ok') return result;
  return { status: 'ok', session: { user: result.user, ...tokens } };
};

export const logout = (changeSession: ChangeSession, session: ActiveSession) => (
  changeSession(session, { action: 'remove' })
);
