import { Request, Response, NextFunction } from 'express';

export const notFoundHandler = (req: Request, res: Response) => {
    res.status(404).json({
        success: false,
        message: `Route not found: ${req.method} ${req.path}`,
    });
};

export const errorHandler = (err: any, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);

    const rawStatus = Number(err?.status ?? err?.statusCode);
    const statusCode = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;

    let message: string;
    if (err?.type === 'entity.parse.failed') {
        message = 'The request body is not valid JSON.';
    } else if (err?.type === 'entity.too.large') {
        message = 'The request is too large.';
    } else if (err?.message === 'Not allowed by CORS') {
        message = 'This origin is not allowed to call the Sendo API.';
    } else if (statusCode >= 500 && process.env.NODE_ENV === 'production') {
        message = 'Something went wrong on the server. Please try again.';
    } else {
        message = err?.message || 'Something went wrong on the server. Please try again.';
    }

    console.error(`[error] ${req.method} ${req.originalUrl} -> ${statusCode}`, err);

    res.status(err?.message === 'Not allowed by CORS' ? 403 : statusCode).json({
        success: false,
        message,
        ...(process.env.NODE_ENV === 'development' && { stack: err?.stack }),
    });
};
