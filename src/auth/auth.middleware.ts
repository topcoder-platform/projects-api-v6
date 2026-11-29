import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { createJwtVerifier, type AuthUser } from 'tc-core-library-js';

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  private readonly verifier = createJwtVerifier({
    AUTH_SECRET: process.env.AUTH_SECRET,
    VALID_ISSUERS:
      process.env.VALID_ISSUERS ||
      '["https://api.topcoder.com","https://topcoder-dev.auth0.com/"]',
    JWT_AUDIENCE: process.env.JWT_AUDIENCE,
    AUTH0_AUDIENCE: process.env.AUTH0_AUDIENCE,
  });

  async use(
    req: Request & { id?: string; authUser?: AuthUser },
    res: Response,
    next: NextFunction,
  ) {
    if (!req.headers.authorization) return next();
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization);
    if (match) {
      try {
        const user = await this.verifier.verify(match[1]);
        if (typeof user.userId === 'string') {
          const id = Number(user.userId);
          if (!Number.isSafeInteger(id)) throw new Error('Invalid project user ID');
          user.userId = id;
        }
        req.authUser = user;
      } catch {
        this.forbidden(req, res);
        return;
      }
      return next();
    }

    this.forbidden(req, res);
  }

  private forbidden(req: Request & { id?: string }, res: Response) {
    res.status(403).json({
      id: req.id,
      version: 'v3',
      result: {
        success: false,
        status: 403,
        content: { message: 'Invalid or expired access token' },
      },
    });
  }
}
