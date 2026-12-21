import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import routes from './routes';
import { PaymentsController } from './modules/payments/payments.controller';
import { errorHandler, notFoundHandler } from './common/middleware/error.middleware';

dotenv.config();

const app = express();
const paymentsController = new PaymentsController();

app.disable('x-powered-by');
app.set('trust proxy', 1);

// Basic security headers
app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
});

const allowedOrigins = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

app.use(
    cors({
        origin: (origin, callback) => {
            // Mobile apps / curl / server-to-server have no Origin header
            if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
                return callback(null, true);
            }
            return callback(new Error('Not allowed by CORS'));
        },
        credentials: true,
    })
);

// Lightweight rate limiter for auth endpoints (OTP / login brute-force protection)
const authBuckets = new Map<string, { count: number; resetAt: number }>();
app.use('/api/auth', (req, res, next) => {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    const bucket = authBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) {
        authBuckets.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
        return next();
    }
    bucket.count += 1;
    if (bucket.count > 60) {
        return res.status(429).json({
            success: false,
            message: 'Too many authentication requests. Please try again later.',
        });
    }
    return next();
});

// Keep the exact bytes of webhook bodies: Paystack signs the raw payload, and re-serialising parsed JSON can differ.
app.use(
    express.json({
        limit: '12mb',
        verify: (req: any, _res, buf) => {
            if (String(req.originalUrl || req.url || '').includes('/webhook/')) req.rawBody = buf;
        },
    }),
);
app.use(express.urlencoded({ extended: true, limit: '12mb' }));

// Public keep-alive / probe — no auth, no DB (used by GitHub Actions cron).
// Server clock in Sendo's operating timezone (Lagos, UTC+1, no DST). Apps use this to show open/closed correctly.
app.get(['/health/time', '/api/health/time'], (_req, res) => {
    const now = new Date();
    return res.json({
        success: true,
        data: {
            utc: now.toISOString(),
            timezone: 'Africa/Lagos',
            local: now.toLocaleString('en-GB', { timeZone: 'Africa/Lagos' }),
        },
    });
});

app.get('/health', (_req, res) => {
    res.status(200).json({ ok: true });
});

// Top-level Webhook endpoints (supports URLs with and without /api prefix)
app.post('/payments/webhook/paystack', (req, res) => paymentsController.handlePaystackWebhook(req, res));
app.post('/webhook/paystack', (req, res) => paymentsController.handlePaystackWebhook(req, res));
app.get('/payments/webhook/paystack', (_req, res) => res.status(200).send('Paystack webhook endpoint is active'));
app.get('/webhook/paystack', (_req, res) => res.status(200).send('Paystack webhook endpoint is active'));
app.post('/payments/webhook/seerbit', (req, res) => paymentsController.handleSeerBitWebhook(req, res));

app.use('/api', routes);

app.get('/', (_req, res) => res.send('Server is running'));

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
