import app from './app';
import dotenv from 'dotenv';
import { createServer } from 'http';
import { SocketService } from './modules/notifications/socket.service';
import { OrdersService } from './modules/orders/orders.service';
import { ErrandService } from './modules/errands/errand.service';

dotenv.config();

const PORT = process.env.PORT || 3000;
const httpServer = createServer(app);
const socketService = SocketService.getInstance();
socketService.initialize(httpServer);

const ordersService = new OrdersService();
const errandService = new ErrandService();
const AUTO_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
setInterval(() => {
  ordersService.autoSettleStaleDeliveries(90).catch(() => {});
}, AUTO_SWEEP_INTERVAL_MS).unref();

// Errand 5-min reminder & 10-min unpaid-bill auto-cancel (runs every 60s)
setInterval(() => {
  errandService.processUnpaidBillTimers().catch(() => {});
}, 60 * 1000).unref();

// Errand 24h courier payout settlement (runs every 1h)
setInterval(() => {
  errandService.settleMatureDeliveries().catch(() => {});
}, 60 * 60 * 1000).unref();

httpServer.listen(PORT, () => {
  console.log(`Server is now running on port ${PORT}`);
});
