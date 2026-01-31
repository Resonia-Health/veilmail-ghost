import { Router } from "express";
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { VeilMailClient } from "../services/veil.js";
import { GhostClient } from "../services/ghost.js";
import {
  createAuthMiddleware,
  generateApiKey,
  type AuthenticatedRequest,
} from "../middleware/auth.js";
import { generateWebhookSecret } from "../middleware/webhook.js";

export function apiRoutes(prisma: PrismaClient) {
  const router = Router();
  const authMiddleware = createAuthMiddleware(prisma);

  // Apply auth middleware to all routes except site creation
  router.use((req, res, next) => {
    // Allow unauthenticated site creation (first connection)
    if (req.method === "POST" && req.path === "/sites") {
      return next();
    }
    return authMiddleware(req, res, next);
  });

  /**
   * Helper to check site access
   */
  function canAccessSite(req: AuthenticatedRequest, siteId: string): boolean {
    if (req.auth?.type === "internal") return true;
    return req.auth?.siteId === siteId;
  }

  /**
   * List configured sites
   */
  router.get("/sites", async (req: AuthenticatedRequest, res) => {
    const whereClause =
      req.auth?.type === "internal"
        ? { isActive: true }
        : { isActive: true, id: req.auth?.siteId };

    const sites = await prisma.site.findMany({
      where: whereClause,
      select: {
        id: true,
        ghostUrl: true,
        veilAudienceId: true,
        isActive: true,
        syncMembers: true,
        syncPaidOnly: true,
        sendNewPostEmails: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: {
            memberSyncs: true,
            postNotifications: true,
          },
        },
      },
    });

    res.json({ sites });
  });

  /**
   * Get site details
   */
  router.get("/sites/:siteId", async (req: AuthenticatedRequest, res) => {
    const { siteId } = req.params;

    if (!canAccessSite(req, siteId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    const site = await prisma.site.findUnique({
      where: { id: siteId },
      include: {
        memberSyncs: {
          take: 50,
          orderBy: { syncedAt: "desc" },
        },
        postNotifications: {
          take: 20,
          orderBy: { createdAt: "desc" },
        },
        syncLogs: {
          take: 10,
          orderBy: { startedAt: "desc" },
        },
      },
    });

    if (!site) {
      return res.status(404).json({ error: "Site not found" });
    }

    // Mask sensitive keys
    res.json({
      ...site,
      ghostAdminApiKey: site.ghostAdminApiKey
        ? `${site.ghostAdminApiKey.substring(0, 12)}...`
        : null,
      veilApiKey: site.veilApiKey
        ? `${site.veilApiKey.substring(0, 8)}...`
        : null,
      apiKey: site.apiKey ? `${site.apiKey.substring(0, 12)}...` : null,
      webhookSecret: site.webhookSecret ? "***configured***" : null,
    });
  });

  /**
   * Create site configuration
   */
  router.post("/sites", async (req, res) => {
    const schema = z.object({
      ghostUrl: z.string().url(),
      ghostAdminApiKey: z.string().min(20),
      ghostContentApiKey: z.string().optional(),
      veilApiKey: z.string().min(10),
      veilAudienceId: z.string().optional(),
      syncMembers: z.boolean().default(true),
      syncPaidOnly: z.boolean().default(false),
      sendNewPostEmails: z.boolean().default(false),
      postEmailTemplateId: z.string().optional(),
      welcomeEmailTemplateId: z.string().optional(),
    });

    const result = schema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: result.error.issues });
    }

    // Validate Ghost connection
    try {
      const ghost = new GhostClient(
        result.data.ghostUrl,
        result.data.ghostAdminApiKey
      );
      await ghost.getSite();
    } catch (error) {
      return res.status(400).json({ error: "Invalid Ghost credentials" });
    }

    // Validate Veil Mail connection
    try {
      const veil = new VeilMailClient(result.data.veilApiKey);
      const isValid = await veil.validateApiKey();
      if (!isValid) {
        return res.status(400).json({ error: "Invalid Veil Mail API key" });
      }
    } catch (error) {
      return res
        .status(400)
        .json({ error: "Failed to validate Veil Mail API key" });
    }

    // Check if site already exists
    const existingSite = await prisma.site.findUnique({
      where: { ghostUrl: result.data.ghostUrl },
    });

    if (existingSite) {
      return res.status(409).json({
        error: "Site already connected",
        siteId: existingSite.id,
      });
    }

    // Create site
    const site = await prisma.site.create({
      data: {
        ghostUrl: result.data.ghostUrl,
        ghostAdminApiKey: result.data.ghostAdminApiKey,
        ghostContentApiKey: result.data.ghostContentApiKey,
        veilApiKey: result.data.veilApiKey,
        veilAudienceId: result.data.veilAudienceId,
        syncMembers: result.data.syncMembers,
        syncPaidOnly: result.data.syncPaidOnly,
        sendNewPostEmails: result.data.sendNewPostEmails,
        postEmailTemplateId: result.data.postEmailTemplateId,
        welcomeEmailTemplateId: result.data.welcomeEmailTemplateId,
        apiKey: generateApiKey(result.data.ghostUrl),
        webhookSecret: generateWebhookSecret(),
      },
    });

    // Return webhook URLs for user to configure in Ghost
    const baseUrl =
      process.env.APP_URL || `http://localhost:${process.env.PORT || 3002}`;

    res.json({
      success: true,
      site: {
        id: site.id,
        ghostUrl: site.ghostUrl,
        apiKey: site.apiKey, // Show full API key on creation
        webhookSecret: site.webhookSecret, // Show full secret on creation
      },
      webhooks: {
        memberAdded: `${baseUrl}/webhooks/member.added?siteId=${site.id}`,
        memberUpdated: `${baseUrl}/webhooks/member.updated?siteId=${site.id}`,
        memberDeleted: `${baseUrl}/webhooks/member.deleted?siteId=${site.id}`,
        postPublished: `${baseUrl}/webhooks/post.published?siteId=${site.id}`,
      },
      message:
        "Store the API key and webhook secret securely. They won't be shown again.",
    });
  });

  /**
   * Update site configuration
   */
  router.patch("/sites/:siteId", async (req: AuthenticatedRequest, res) => {
    const { siteId } = req.params;

    if (!canAccessSite(req, siteId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    const existingSite = await prisma.site.findUnique({
      where: { id: siteId },
    });

    if (!existingSite) {
      return res.status(404).json({ error: "Site not found" });
    }

    const schema = z.object({
      ghostAdminApiKey: z.string().min(20).optional(),
      ghostContentApiKey: z.string().optional(),
      veilApiKey: z.string().min(10).optional(),
      veilAudienceId: z.string().optional(),
      syncMembers: z.boolean().optional(),
      syncPaidOnly: z.boolean().optional(),
      sendNewPostEmails: z.boolean().optional(),
      postEmailTemplateId: z.string().optional(),
      welcomeEmailTemplateId: z.string().optional(),
    });

    const result = schema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: result.error.issues });
    }

    const site = await prisma.site.update({
      where: { id: siteId },
      data: result.data,
    });

    res.json({
      success: true,
      site: {
        ...site,
        ghostAdminApiKey: `${site.ghostAdminApiKey.substring(0, 12)}...`,
        veilApiKey: site.veilApiKey
          ? `${site.veilApiKey.substring(0, 8)}...`
          : null,
        apiKey: site.apiKey ? `${site.apiKey.substring(0, 12)}...` : null,
        webhookSecret: site.webhookSecret ? "***configured***" : null,
      },
    });
  });

  /**
   * Delete site configuration
   */
  router.delete("/sites/:siteId", async (req: AuthenticatedRequest, res) => {
    const { siteId } = req.params;

    if (!canAccessSite(req, siteId)) {
      return res.status(403).json({ error: "Access denied" });
    }

    await prisma.site.delete({
      where: { id: siteId },
    });

    res.json({ success: true });
  });

  /**
   * Regenerate API key
   */
  router.post(
    "/sites/:siteId/api-key",
    async (req: AuthenticatedRequest, res) => {
      const { siteId } = req.params;

      if (!canAccessSite(req, siteId)) {
        return res.status(403).json({ error: "Access denied" });
      }

      const site = await prisma.site.findUnique({
        where: { id: siteId },
      });

      if (!site) {
        return res.status(404).json({ error: "Site not found" });
      }

      const newApiKey = generateApiKey(siteId);

      await prisma.site.update({
        where: { id: siteId },
        data: { apiKey: newApiKey },
      });

      res.json({
        success: true,
        apiKey: newApiKey,
        message: "Store this API key securely. It won't be shown again.",
      });
    }
  );

  /**
   * Regenerate webhook secret
   */
  router.post(
    "/sites/:siteId/webhook-secret",
    async (req: AuthenticatedRequest, res) => {
      const { siteId } = req.params;

      if (!canAccessSite(req, siteId)) {
        return res.status(403).json({ error: "Access denied" });
      }

      const site = await prisma.site.findUnique({
        where: { id: siteId },
      });

      if (!site) {
        return res.status(404).json({ error: "Site not found" });
      }

      const newSecret = generateWebhookSecret();

      await prisma.site.update({
        where: { id: siteId },
        data: { webhookSecret: newSecret },
      });

      res.json({
        success: true,
        webhookSecret: newSecret,
        message:
          "Update this secret in your Ghost webhook configuration. It won't be shown again.",
      });
    }
  );

  /**
   * Trigger full member sync
   */
  router.post(
    "/sites/:siteId/sync-members",
    async (req: AuthenticatedRequest, res) => {
      const { siteId } = req.params;

      if (!canAccessSite(req, siteId)) {
        return res.status(403).json({ error: "Access denied" });
      }

      const site = await prisma.site.findUnique({
        where: { id: siteId },
      });

      if (!site) {
        return res.status(404).json({ error: "Site not found" });
      }

      if (!site.veilApiKey || !site.veilAudienceId) {
        return res
          .status(400)
          .json({ error: "Veil Mail not fully configured" });
      }

      // Create sync log
      const syncLog = await prisma.syncLog.create({
        data: {
          siteId: site.id,
          type: "MEMBER_FULL_SYNC",
          status: "IN_PROGRESS",
        },
      });

      try {
        const ghost = new GhostClient(site.ghostUrl, site.ghostAdminApiKey);
        const veil = new VeilMailClient(site.veilApiKey);

        const filter = site.syncPaidOnly ? "status:paid" : undefined;
        const members = await ghost.getMembers({ filter, limit: "all" });

        let synced = 0;
        let errors = 0;

        for (const member of members) {
          try {
            await veil.addToAudience(site.veilAudienceId!, {
              email: member.email,
              firstName: member.name?.split(" ")[0],
              lastName: member.name?.split(" ").slice(1).join(" "),
              source: "ghost_member_sync",
              sourceId: member.id,
              metadata: {
                ghost_member_id: member.id,
                ghost_site: site.ghostUrl,
                status: member.status,
                paid: member.paid,
                synced_at: new Date().toISOString(),
              },
            });
            synced++;
          } catch (error) {
            console.error(`Failed to sync member ${member.email}:`, error);
            errors++;
          }
        }

        // Update sync log
        await prisma.syncLog.update({
          where: { id: syncLog.id },
          data: {
            status: errors > 0 ? "FAILED" : "SYNCED",
            totalRecords: members.length,
            successCount: synced,
            errorCount: errors,
            completedAt: new Date(),
          },
        });

        res.json({
          success: true,
          total: members.length,
          synced,
          errors,
        });
      } catch (error) {
        console.error("Failed to sync members:", error);

        await prisma.syncLog.update({
          where: { id: syncLog.id },
          data: {
            status: "FAILED",
            errorMessage:
              error instanceof Error ? error.message : "Unknown error",
            completedAt: new Date(),
          },
        });

        res.status(500).json({ error: "Sync failed" });
      }
    }
  );

  /**
   * Get member sync stats
   */
  router.get(
    "/sites/:siteId/stats",
    async (req: AuthenticatedRequest, res) => {
      const { siteId } = req.params;

      if (!canAccessSite(req, siteId)) {
        return res.status(403).json({ error: "Access denied" });
      }

      const memberStats = await prisma.memberSync.groupBy({
        by: ["syncStatus"],
        where: { siteId },
        _count: true,
      });

      const postStats = await prisma.postNotification.groupBy({
        by: ["sendStatus"],
        where: { siteId },
        _count: true,
      });

      const recentSyncs = await prisma.syncLog.findMany({
        where: { siteId },
        orderBy: { startedAt: "desc" },
        take: 5,
      });

      res.json({
        members: {
          byStatus: memberStats.reduce(
            (acc, s) => ({ ...acc, [s.syncStatus]: s._count }),
            {}
          ),
        },
        posts: {
          byStatus: postStats.reduce(
            (acc, s) => ({ ...acc, [s.sendStatus]: s._count }),
            {}
          ),
        },
        recentSyncs,
      });
    }
  );

  /**
   * Test webhook connection
   */
  router.post(
    "/sites/:siteId/test-webhook",
    async (req: AuthenticatedRequest, res) => {
      const { siteId } = req.params;

      if (!canAccessSite(req, siteId)) {
        return res.status(403).json({ error: "Access denied" });
      }

      const site = await prisma.site.findUnique({
        where: { id: siteId },
      });

      if (!site) {
        return res.status(404).json({ error: "Site not found" });
      }

      // Verify connections
      try {
        const veil = new VeilMailClient(site.veilApiKey!);
        const isValid = await veil.validateApiKey();

        if (!isValid) {
          return res.status(400).json({ error: "Invalid Veil Mail API key" });
        }

        res.json({
          success: true,
          message: "Webhook endpoints ready",
          webhookSecretConfigured: !!site.webhookSecret,
        });
      } catch (error) {
        res.status(500).json({ error: "Test failed" });
      }
    }
  );

  return router;
}
