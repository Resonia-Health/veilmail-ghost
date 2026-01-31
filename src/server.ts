import express from "express";
import cors from "cors";
import { PrismaClient } from "@prisma/client";
import { webhookRoutes } from "./routes/webhooks.js";
import { apiRoutes } from "./routes/api.js";
import { workerRoutes } from "./routes/worker.js";
import { captureRawBody } from "./middleware/webhook.js";

const app = express();
const prisma = new PrismaClient();

// Middleware
app.use(cors());

// Use raw body capture for webhook routes (before JSON parsing)
app.use("/webhooks", captureRawBody);

// JSON parsing for all other routes
app.use(express.json());

// Health check
app.get("/health", (req, res) => {
  res.json({ status: "ok", service: "veil-mail-ghost" });
});

// Routes
app.use("/webhooks", webhookRoutes(prisma));
app.use("/api", apiRoutes(prisma));
app.use("/worker", workerRoutes(prisma));

// Error handler
app.use(
  (
    err: Error,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    console.error("Error:", err);
    res.status(500).json({
      error: "Internal server error",
      message: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
);

const PORT = process.env.PORT || 3002;

app.listen(PORT, () => {
  console.log(`Veil Mail Ghost integration running on port ${PORT}`);
});

export { prisma };
