import { Router } from "express";
import type { PrismaClient } from "@prisma/client";
import { VeilMailClient } from "../services/veil.js";
import { GhostClient } from "../services/ghost.js";

const WORKER_SECRET = process.env.WORKER_SECRET;

export function workerRoutes(prisma: PrismaClient) {
  const router = Router();

  /**
   * Verify worker authorization
   */
  function verifyWorkerAuth(secret: string | undefined): boolean {
    if (!WORKER_SECRET) {
      console.warn("WORKER_SECRET not configured, allowing all worker requests");
      return true;
    }
    return secret === WORKER_SECRET;
  }

  /**
   * Full member sync for a site
   * GET /worker/sync-members?secret=xxx&siteId=xxx
   */
  router.get("/sync-members", async (req, res) => {
    const { secret, siteId } = req.query;

    if (!verifyWorkerAuth(secret as string)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    if (!siteId) {
      return res.status(400).json({ error: "siteId required" });
    }

    const site = await prisma.site.findUnique({
      where: { id: siteId as string },
    });

    if (!site || !site.isActive || !site.veilApiKey) {
      return res.status(404).json({ error: "Site not found or not configured" });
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

      // Get all members from Ghost
      const filter = site.syncPaidOnly ? "status:paid" : undefined;
      const members = await ghost.getMembers({ filter, limit: "all" });

      let synced = 0;
      let failed = 0;

      for (const member of members) {
        try {
          const subscriberData = {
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
          };

          let result;
          if (site.veilAudienceId) {
            result = await veil.addToAudience(site.veilAudienceId, subscriberData);
          } else {
            result = await veil.createSubscriber(subscriberData);
          }

          if (result.error) {
            throw new Error(result.error.message);
          }

          // Update member sync record
          await prisma.memberSync.upsert({
            where: {
              siteId_ghostMemberId: {
                siteId: site.id,
                ghostMemberId: member.id,
              },
            },
            update: {
              email: member.email,
              name: member.name,
              status: member.status,
              paid: member.paid,
              subscriberId: result.data?.id,
              syncStatus: "SYNCED",
              syncedAt: new Date(),
              syncError: null,
            },
            create: {
              siteId: site.id,
              ghostMemberId: member.id,
              email: member.email,
              name: member.name,
              status: member.status,
              paid: member.paid,
              subscriberId: result.data?.id,
              syncStatus: "SYNCED",
              syncedAt: new Date(),
            },
          });

          synced++;
        } catch (error) {
          console.error(`Failed to sync member ${member.email}:`, error);

          await prisma.memberSync.upsert({
            where: {
              siteId_ghostMemberId: {
                siteId: site.id,
                ghostMemberId: member.id,
              },
            },
            update: {
              syncStatus: "FAILED",
              syncError: error instanceof Error ? error.message : "Unknown error",
            },
            create: {
              siteId: site.id,
              ghostMemberId: member.id,
              email: member.email,
              status: member.status,
              paid: member.paid,
              syncStatus: "FAILED",
              syncError: error instanceof Error ? error.message : "Unknown error",
            },
          });

          failed++;
        }
      }

      // Update sync log
      await prisma.syncLog.update({
        where: { id: syncLog.id },
        data: {
          status: failed > 0 ? "FAILED" : "SYNCED",
          totalRecords: members.length,
          successCount: synced,
          errorCount: failed,
          completedAt: new Date(),
        },
      });

      console.log(`Full sync complete for site ${site.id}: ${synced} synced, ${failed} failed`);

      res.json({
        success: true,
        total: members.length,
        synced,
        failed,
      });
    } catch (error) {
      console.error("Full sync failed:", error);

      await prisma.syncLog.update({
        where: { id: syncLog.id },
        data: {
          status: "FAILED",
          errorMessage: error instanceof Error ? error.message : "Unknown error",
          completedAt: new Date(),
        },
      });

      res.status(500).json({ error: "Sync failed" });
    }
  });

  /**
   * Retry failed member syncs
   * GET /worker/retry-failed?secret=xxx&siteId=xxx
   */
  router.get("/retry-failed", async (req, res) => {
    const { secret, siteId, limit = "50" } = req.query;

    if (!verifyWorkerAuth(secret as string)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const whereClause = siteId
      ? { siteId: siteId as string, syncStatus: "FAILED" as const }
      : { syncStatus: "FAILED" as const };

    const failedSyncs = await prisma.memberSync.findMany({
      where: whereClause,
      include: { site: true },
      take: parseInt(limit as string),
    });

    let retried = 0;
    let failed = 0;

    for (const memberSync of failedSyncs) {
      if (!memberSync.site.veilApiKey) continue;

      try {
        const veil = new VeilMailClient(memberSync.site.veilApiKey);

        const subscriberData = {
          email: memberSync.email,
          firstName: memberSync.name?.split(" ")[0],
          lastName: memberSync.name?.split(" ").slice(1).join(" "),
          source: "ghost_member_retry",
          sourceId: memberSync.ghostMemberId,
          metadata: {
            ghost_member_id: memberSync.ghostMemberId,
            ghost_site: memberSync.site.ghostUrl,
            status: memberSync.status,
            paid: memberSync.paid,
          },
        };

        let result;
        if (memberSync.site.veilAudienceId) {
          result = await veil.addToAudience(
            memberSync.site.veilAudienceId,
            subscriberData
          );
        } else {
          result = await veil.createSubscriber(subscriberData);
        }

        if (result.error) {
          throw new Error(result.error.message);
        }

        await prisma.memberSync.update({
          where: { id: memberSync.id },
          data: {
            subscriberId: result.data?.id,
            syncStatus: "SYNCED",
            syncedAt: new Date(),
            syncError: null,
          },
        });

        retried++;
      } catch (error) {
        await prisma.memberSync.update({
          where: { id: memberSync.id },
          data: {
            syncError: error instanceof Error ? error.message : "Unknown error",
          },
        });
        failed++;
      }
    }

    console.log(`Retry complete: ${retried} retried, ${failed} still failed`);

    res.json({
      success: true,
      processed: failedSyncs.length,
      retried,
      failed,
    });
  });

  /**
   * Get analytics summary
   * GET /worker/analytics?secret=xxx&siteId=xxx
   */
  router.get("/analytics", async (req, res) => {
    const { secret, siteId } = req.query;

    if (!verifyWorkerAuth(secret as string)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const where = siteId ? { siteId: siteId as string } : {};

    // Get member sync stats
    const memberStats = await prisma.memberSync.groupBy({
      by: ["syncStatus"],
      where,
      _count: true,
    });

    // Get post notification stats
    const postStats = await prisma.postNotification.groupBy({
      by: ["sendStatus"],
      where,
      _count: true,
    });

    // Get recent sync logs
    const recentSyncs = await prisma.syncLog.findMany({
      where,
      orderBy: { startedAt: "desc" },
      take: 10,
    });

    // Get total sites
    const [totalSites, activeSites] = await Promise.all([
      prisma.site.count(),
      prisma.site.count({ where: { isActive: true } }),
    ]);

    res.json({
      success: true,
      stats: {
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
        sites: {
          total: totalSites,
          active: activeSites,
        },
        recentSyncs,
      },
    });
  });

  /**
   * Cleanup old records
   * GET /worker/cleanup?secret=xxx&days=30
   */
  router.get("/cleanup", async (req, res) => {
    const { secret, days = "30" } = req.query;

    if (!verifyWorkerAuth(secret as string)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - parseInt(days as string));

    // Delete old sync logs
    const deletedLogs = await prisma.syncLog.deleteMany({
      where: { startedAt: { lt: cutoffDate } },
    });

    // Delete old post notifications (keep the records but clean up old ones)
    const deletedNotifications = await prisma.postNotification.deleteMany({
      where: { createdAt: { lt: cutoffDate } },
    });

    console.log(
      `Cleanup complete: ${deletedLogs.count} logs, ${deletedNotifications.count} notifications deleted`
    );

    res.json({
      success: true,
      deleted: {
        syncLogs: deletedLogs.count,
        postNotifications: deletedNotifications.count,
      },
    });
  });

  return router;
}
