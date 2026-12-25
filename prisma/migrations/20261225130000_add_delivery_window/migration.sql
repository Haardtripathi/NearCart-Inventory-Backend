-- "Order for later": the hour the customer chose, and when the shop is next reminded of the order.
ALTER TABLE "SalesOrder" ADD COLUMN "deliverFrom" DATETIME;
ALTER TABLE "SalesOrder" ADD COLUMN "deliverUntil" DATETIME;
ALTER TABLE "SalesOrder" ADD COLUMN "shopCallAt" DATETIME;
CREATE INDEX "SalesOrder_shopCallAt_idx" ON "SalesOrder"("shopCallAt");
