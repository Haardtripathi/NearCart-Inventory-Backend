-- "Only in my shop": the product stays in stock and at the counter, but customers don't see it on NearCart.
ALTER TABLE "Product" ADD COLUMN "shopOnly" BOOLEAN NOT NULL DEFAULT false;
