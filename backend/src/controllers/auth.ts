import type { CookieOptions, RequestHandler, Response } from 'express';
import NotFoundError from '../errors/not-found';
import UnauthorizedError from '../errors/unauthorized';
import {
  AuthDependencies, ChangeSession, Credentials, Registration, Session, FindUser,
  refreshAccessToken as rotate, logout as endSession,
  getCurrentUser as fetchCurrentUser, login as authenticate, register as signUp,
} from '../use-cases/auth';

const authControllers = (
  dependencies: AuthDependencies & { changeSession: ChangeSession },
  refreshLifetime: number,
  findUser: FindUser,
) => {
  const cookie: CookieOptions = {
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    path: '/',
  };

  const sendSession = (
    res: Response,
    { user, accessToken, refreshToken }: Session,
    status = 200,
  ) => {
    res.cookie('refreshToken', refreshToken, {
      ...cookie,
      maxAge: refreshLifetime * 1000,
    });
    res.status(status).json({ user, success: true, accessToken });
  };

  const register: RequestHandler<object, unknown, Registration> = async (req, res, next) => {
    try {
      sendSession(res, await signUp(dependencies, req.body), 201);
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  };

  const login: RequestHandler<object, unknown, Credentials> = async (req, res, next) => {
    try {
      const session = await authenticate(dependencies, req.body);
      if (!session) return next(new UnauthorizedError('Неверная почта или пароль'));
      sendSession(res, session);
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  };

  const getCurrentUser: RequestHandler = async (req, res, next) => {
    try {
      if (!req.auth) return next(new UnauthorizedError('Необходима авторизация'));
      const user = await fetchCurrentUser(findUser, req.auth._id);
      if (!user) return next(new NotFoundError('Пользователь не найден'));
      res.json({ user, success: true });
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  };

  const refreshAccessToken: RequestHandler = async (req, res, next) => {
    try {
      if (!req.refreshSession) return next(new UnauthorizedError('Необходима авторизация'));
      const result = await rotate(dependencies, req.refreshSession);
      if (result.status === 'missing-user') return next(new NotFoundError('Пользователь не найден'));
      if (result.status === 'revoked') return next(new UnauthorizedError('Сессия завершена'));
      sendSession(res, result.session);
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  };

  const logout: RequestHandler = async (req, res, next) => {
    try {
      if (!req.refreshSession) return next(new UnauthorizedError('Необходима авторизация'));
      const result = await endSession(dependencies.changeSession, req.refreshSession);
      if (result.status === 'missing-user') return next(new NotFoundError('Пользователь не найден'));
      if (result.status === 'revoked') return next(new UnauthorizedError('Сессия завершена'));
      res.clearCookie('refreshToken', cookie);
      res.json({ success: true });
    } catch (error: unknown) {
      return next(error);
    }
    return undefined;
  };

  return {
    register, login, getCurrentUser, refreshAccessToken, logout,
  };
};

export default authControllers;
