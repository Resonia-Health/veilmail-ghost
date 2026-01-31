import type { Request, Response, NextFunction } from "express";
import type { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import crypto from "crypto";

const JWT_SECRET = process.env.JWT_SECRET || "dev-secret";
const API_KEY_PREFIX = "ghost_";

/**
 * Extended request with auth context
 */
export interface AuthenticatedRequest extends Request {
  auth?: {
    type: "api_key" | "session" | "internal";
    siteId?: string;
  };
  site?: {
    id: string;
    ghostUrl: string;
  };
}

/**
 * Generate API key for a site
 */
export function generateApiKey(siteId: string): string {
  const random = crypto.randomBytes(24).toString("base64url");
  return `${API_KEY_PREFIX}${siteId.slice(0, 8)}_${random}`;
}

/**
 * Extract site ID from API key
 */
function extractSiteIdFromKey(apiKey: string): string | null {
  if (!apiKey.startsWith(API_KEY_PREFIX)) return null;
  const parts = apiKey.slice(API_KEY_PREFIX.length).split("_");
  return parts[0] || null;
}

/**
 * Create authentication middleware
 */
export function createAuthMiddleware(prisma: PrismaClient) {
  return async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ) => {
    const authHeader = req.headers.authorization;
    const apiKeyHeader = req.headers["x-api-key"] as string | undefined;

    // 1. Check for Bearer token (JWT session)
    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.slice(7);

      // Check if it's a JWT
      if (token.includes(".")) {
        try {
          const decoded = jwt.verify(token, JWT_SECRET) as { siteId: string };
          req.auth = {
            type: "session",
            siteId: decoded.siteId,
          };
          return next();
        } catch {
          return res.status(401).json({
            error: "invalid_token",
            message: "Invalid or expired session token",
          });
        }
      }

      // Check if it's an API key
      if (token.startsWith(API_KEY_PREFIX)) {
        const siteIdPrefix = extractSiteIdFromKey(token);
        if (!siteIdPrefix) {
          return res.status(401).json({
            error: "invalid_api_key",
            message: "Invalid API key format",
          });
        }

        const site = await prisma.site.findFirst({
          where: {
            id: { startsWith: siteIdPrefix },
            apiKey: token,
            isActive: true,
          },
          select: { id: true, ghostUrl: true },
        });

        if (!site) {
          return res.status(401).json({
            error: "invalid_api_key",
            message: "API key not found or inactive",
          });
        }

        req.auth = { type: "api_key", siteId: site.id };
        req.site = site;
        return next();
      }
    }

    // 2. Check for X-API-Key header
    if (apiKeyHeader?.startsWith(API_KEY_PREFIX)) {
      const siteIdPrefix = extractSiteIdFromKey(apiKeyHeader);
      if (!siteIdPrefix) {
        return res.status(401).json({
          error: "invalid_api_key",
          message: "Invalid API key format",
        });
      }

      const site = await prisma.site.findFirst({
        where: {
          id: { startsWith: siteIdPrefix },
          apiKey: apiKeyHeader,
          isActive: true,
        },
        select: { id: true, ghostUrl: true },
      });

      if (!site) {
        return res.status(401).json({
          error: "invalid_api_key",
          message: "API key not found or inactive",
        });
      }

      req.auth = { type: "api_key", siteId: site.id };
      req.site = site;
      return next();
    }

    // 3. Check for internal service key
    const internalKey = process.env.INTERNAL_SERVICE_KEY;
    if (internalKey && authHeader === `Internal ${internalKey}`) {
      req.auth = { type: "internal" };
      return next();
    }

    // No valid authentication
    return res.status(401).json({
      error: "unauthorized",
      message: "Missing or invalid authentication",
    });
  };
}

/**
 * Generate a session token for dashboard access
 */
export function generateSessionToken(siteId: string): string {
  return jwt.sign({ siteId }, JWT_SECRET, { expiresIn: "24h" });
}
