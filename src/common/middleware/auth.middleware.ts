import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../../config/jwt';
import { isAdminSessionActive } from '../security/adminAccess';

export interface AuthRequest extends Request {
    user?: any;
}

export const authMiddleware = async (req: AuthRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, message: 'Authorization token required' });
    }

    const token = authHeader.split(' ')[1];

    let decoded: any;
    try {
        decoded = jwt.verify(token, JWT_SECRET);
    } catch (err) {
        return res.status(401).json({ success: false, message: 'Invalid or expired token' });
    }

    // Admin tokens carry a sessionId. They only work while that session is live on the server,
    // so signing out, resetting a password, or deactivating an account takes effect immediately.
    if (decoded && typeof decoded === 'object' && decoded.sessionId && decoded.id) {
        try {
            const active = await isAdminSessionActive(String(decoded.sessionId), String(decoded.id));
            if (!active) {
                return res.status(401).json({ success: false, message: 'Your session has ended. Sign in again.' });
            }
        } catch (err) {
            console.error('[SESSION] Could not verify admin session:', (err as Error).message);
            return res.status(503).json({ success: false, message: 'Could not verify your session. Try again.' });
        }
    }

    req.user = decoded;
    next();
};
