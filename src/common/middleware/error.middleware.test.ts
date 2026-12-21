import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { errorHandler, notFoundHandler } from './error.middleware';

let server: http.Server;
let base: string;

beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.get('/boom', () => {
        throw new Error('db connection string leaked here');
    });
    app.get('/teapot', () => {
        throw Object.assign(new Error('Order is not yours.'), { statusCode: 403 });
    });
    app.post('/echo', (req, res) => res.json(req.body));
    app.use(notFoundHandler);
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

const originalEnv = process.env.NODE_ENV;
afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    vi.restoreAllMocks();
});

describe('notFoundHandler', () => {
    it('returns JSON instead of an HTML page for unknown routes', async () => {
        const res = await fetch(`${base}/api/health/time-missing`);
        expect(res.status).toBe(404);
        expect(res.headers.get('content-type')).toMatch(/application\/json/);
        expect(await res.json()).toEqual({
            success: false,
            message: 'Route not found: GET /api/health/time-missing',
        });
    });
});

describe('errorHandler', () => {
    it('hides internal 500 messages in production', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        process.env.NODE_ENV = 'production';
        const res = await fetch(`${base}/boom`);
        expect(res.status).toBe(500);
        const body = await res.json();
        expect(body.success).toBe(false);
        expect(body.message).toBe('Something went wrong on the server. Please try again.');
    });

    it('keeps the status and message of expected 4xx errors', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        process.env.NODE_ENV = 'production';
        const res = await fetch(`${base}/teapot`);
        expect(res.status).toBe(403);
        expect((await res.json()).message).toBe('Order is not yours.');
    });

    it('explains malformed JSON bodies as a 400', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = await fetch(`${base}/echo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{"broken": ',
        });
        expect(res.status).toBe(400);
        expect((await res.json()).message).toBe('The request body is not valid JSON.');
    });
});
