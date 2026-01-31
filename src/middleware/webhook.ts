import type { Request, Response, NextFunction } from "express";
import type { PrismaClient } from "@prisma/client";
import crypto from "crypto";

/**
 * Extended request with raw body and webhook verification status
 */
export interface WebhookRequest extends Request {
  rawBody?: Buffer;
  webhookVerified?: boolean;
  siteId?: string;
}

/**
 * Middleware to capture raw body for webhook signature verification
 */
export function captureRawBody(
  req: WebhookRequest,
  res: Response,
  next: NextFunction
) {
  const chunks: Buffer[] = [];

  req.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });

  req.on("end", () => {
    req.rawBody = Buffer.concat(chunks);
    if (req.rawBody.length > 0) {
      try {
        req.body = JSON.parse(req.rawBody.toString("utf8"));
      } catch {
        // Body is not JSON
      }
    }
    next();
  });

  req.on("error", next);
}

/**
 * Verify Ghost webhook signature
 * Ghost uses HMAC-SHA256 for webhook signatures
 */
export function verifyGhostSignature(
  payload: Buffer | string,
  signature: string,
  secret: string
): boolean {
  const payloadBuffer =
    typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;

  const hmac = crypto.createHmac("sha256", secret);
  hmac.update(payloadBuffer);
  const expectedSignature = hmac.digest("hex");

  // Handle both with and without prefix
  const cleanSignature = signature.replace(/^sha256=/, "");

  try {
    return crypto.timingSafeEqual(
      Buffer.from(cleanSignature, "hex"),
      Buffer.from(expectedSignature, "hex")
    );
  } catch {
    return false;
  }
}

/**
 * Create webhook verification middleware
 */
export function createWebhookMiddleware(prisma: PrismaClient) {
  return async (req: WebhookRequest, res: Response, next: NextFunction) => {
    // Get site ID from query or header
    const siteId =
      (req.query.siteId as string) ||
      (req.headers["x-ghost-site-id"] as string);

    if (!siteId) {
      // Try to find site by Ghost URL in payload
      const ghostUrl = req.body?.site?.url;
      if (ghostUrl) {
        const site = await prisma.site.findUnique({
          where: { ghostUrl },
          select: { id: true, webhookSecret: true },
        });

        if (site) {
          req.siteId = site.id;

          // Verify signature if secret is configured
          if (site.webhookSecret) {
            const signature = req.headers["x-ghost-signature"] as string;

            if (!signature) {
              if (process.env.NODE_ENV === "production") {
                return res.status(401).json({
                  error: "missing_signature",
                  message: "Webhook signature required",
                });
              }
              console.warn("Ghost webhook missing signature (dev mode)");
              req.webhookVerified = false;
              return next();
            }

            const payload = req.rawBody || JSON.stringify(req.body);
            if (!verifyGhostSignature(payload, signature, site.webhookSecret)) {
              return res.status(401).json({
                error: "invalid_signature",
                message: "Webhook signature verification failed",
              });
            }
            req.webhookVerified = true;
          }
          return next();
        }
      }

      // No site found
      console.warn("Ghost webhook: could not identify site");
      req.webhookVerified = false;
      return next();
    }

    // Site ID provided
    req.siteId = siteId;

    const site = await prisma.site.findUnique({
      where: { id: siteId },
      select: { webhookSecret: true, isActive: true },
    });

    if (!site || !site.isActive) {
      return res.status(404).json({
        error: "site_not_found",
        message: "Site not found or inactive",
      });
    }

    // Verify signature if secret is configured
    if (site.webhookSecret) {
      const signature = req.headers["x-ghost-signature"] as string;

      if (!signature) {
        if (process.env.NODE_ENV === "production") {
          return res.status(401).json({
            error: "missing_signature",
            message: "Webhook signature required",
          });
        }
        console.warn("Ghost webhook missing signature (dev mode)");
        req.webhookVerified = false;
        return next();
      }

      const payload = req.rawBody || JSON.stringify(req.body);
      if (!verifyGhostSignature(payload, signature, site.webhookSecret)) {
        return res.status(401).json({
          error: "invalid_signature",
          message: "Webhook signature verification failed",
        });
      }
      req.webhookVerified = true;
    } else {
      req.webhookVerified = false;
    }

    next();
  };
}

/**
 * Generate a webhook secret for a site
 */
export function generateWebhookSecret(): string {
  return crypto.randomBytes(32).toString("hex");
}
