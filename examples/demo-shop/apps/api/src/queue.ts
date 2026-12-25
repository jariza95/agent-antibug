export const ORDERS_QUEUE = "demo-shop:orders";

/** Queue of paid orders consumed by the worker. */
export interface OrderQueue {
  push(orderId: number): Promise<void>;
}
