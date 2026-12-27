import path from "node:path";

import express, { Router } from "express";
import helmet from "helmet";

/** The Admin website: built files, and index.html for every other address so a reload stays on its page. */
export function adminWeb(folder: string): Router {
  const router = Router();
  router.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          // A photo chosen on the computer is read back from the page before it is sent.
          connectSrc: ["'self'", "blob:"],
          // React Native's web build writes its styles into the page.
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "data:", "blob:", "https:"],
          fontSrc: ["'self'", "data:"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
    }),
  );
  // File names carry a hash of their content, except index.html.
  router.use(express.static(folder, { index: false, setHeaders: (res, file) => res.setHeader("Cache-Control", file.endsWith(".html") ? "no-cache" : "public, max-age=31536000, immutable") }));
  router.get(/^(?!.*\.\w+$).*/, (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.resolve(folder, "index.html"));
  });
  return router;
}
