import type { RequestHandler, Response } from 'express';
import UnauthorizedError from '../errors/unauthorized';
import {
  AuthDependencies, Credentials, Registration, Session, login as authenticate, register as signUp,
} from '../use-cases/auth';

const authControllers = (dependencies: AuthDependencies, refreshLifetime: number) => {
  const sendSession = (res: Response, { user, accessToken, refreshToken }: Session) => {
    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: false,
      path: '/',
      maxAge: refreshLifetime * 1000,
    });
    res.json({ user, success: true, accessToken });
  };

  const register: RequestHandler<object, unknown, Registration> = async (req, res, next) => {
    try {
      sendSession(res, await signUp(dependencies, req.body));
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

  return { register, login };
};

export default authControllers;
