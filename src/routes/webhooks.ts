import { Router } from "express";
import type { PrismaClient } from "@prisma/client";
import { VeilMailClient } from "../services/veil.js";
import { GhostClient } from "../services/ghost.js";
import {
  createWebhookMiddleware,
  type WebhookRequest,
} from "../middleware/webhook.js";

export function webhookRoutes(prisma: PrismaClient) {
  const router = Router();
  const webhookMiddleware = createWebhookMiddleware(prisma);

  // Apply webhook middleware to all routes
  router.use(webhookMiddleware);

  /**
   * Handle member.added webhook
   * Triggered when a new member signs up
   */
  router.post("/member.added", async (req: WebhookRequest, res) => {
    console.log("Webhook received: member.added");

    if (!req.siteId) {
      console.log("No site ID found for this webhook");
      return res.status(200).json({ status: "ignored" });
    }

    const site = await prisma.site.findUnique({
      where: { id: req.siteId },
    });

    if (!site || !site.isActive || !site.syncMembers) {
      return res.status(200).json({ status: "sync_disabled" });
    }

    const { member } = req.body;

    if (!member || !member.current) {
      return res.status(400).json({ error: "Invalid payload" });
    }

    const memberData = member.current;

    // Skip if paid-only sync is enabled and member is free
    if (site.syncPaidOnly && !memberData.paid) {
      return res.status(200).json({ status: "skipped_free_member" });
    }

    try {
      const veil = new VeilMailClient(site.veilApiKey!);

      const subscriberData = {
        email: memberData.email,
        firstName: memberData.name?.split(" ")[0],
        lastName: memberData.name?.split(" ").slice(1).join(" "),
        source: "ghost_member",
        sourceId: memberData.id,
        metadata: {
          ghost_member_id: memberData.id,
          ghost_site: site.ghostUrl,
          status: memberData.status,
          paid: memberData.paid,
          subscriptions: memberData.subscriptions,
          created_at: memberData.created_at,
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

      // Store member sync record
      await prisma.memberSync.upsert({
        where: {
          siteId_ghostMemberId: {
            siteId: site.id,
            ghostMemberId: memberData.id,
          },
        },
        update: {
          email: memberData.email,
          name: memberData.name,
          status: memberData.status,
          paid: memberData.paid,
          subscriberId: result.data?.id,
          syncStatus: "SYNCED",
          syncedAt: new Date(),
          syncError: null,
        },
        create: {
          siteId: site.id,
          ghostMemberId: memberData.id,
          email: memberData.email,
          name: memberData.name,
          status: memberData.status,
          paid: memberData.paid,
          subscriberId: result.data?.id,
          syncStatus: "SYNCED",
          syncedAt: new Date(),
        },
      });

      // Send welcome email if configured
      if (site.welcomeEmailTemplateId) {
        await veil.sendEmail({
          to: [memberData.email],
          from: `noreply@${new URL(site.ghostUrl).hostname}`,
          subject: "Welcome!",
          templateId: site.welcomeEmailTemplateId,
          templateData: {
            name: memberData.name || "there",
            site_name: new URL(site.ghostUrl).hostname,
          },
        });
      }

      // Log the sync
      await prisma.syncLog.create({
        data: {
          siteId: site.id,
          type: "MEMBER_WEBHOOK",
          status: "SYNCED",
          totalRecords: 1,
          successCount: 1,
          completedAt: new Date(),
        },
      });

      console.log(`Member ${memberData.email} synced to Veil Mail`);
      res.json({ status: "synced", subscriberId: result.data?.id });
    } catch (error) {
      console.error("Failed to sync member:", error);

      // Store failed sync
      await prisma.memberSync.upsert({
        where: {
          siteId_ghostMemberId: {
            siteId: site.id,
            ghostMemberId: memberData.id,
          },
        },
        update: {
          email: memberData.email,
          syncStatus: "FAILED",
          syncError: error instanceof Error ? error.message : "Unknown error",
        },
        create: {
          siteId: site.id,
          ghostMemberId: memberData.id,
          email: memberData.email,
          status: memberData.status,
          paid: memberData.paid,
          syncStatus: "FAILED",
          syncError: error instanceof Error ? error.message : "Unknown error",
        },
      });

      res.status(500).json({ error: "Sync failed" });
    }
  });

  /**
   * Handle member.updated webhook
   */
  router.post("/member.updated", async (req: WebhookRequest, res) => {
    console.log("Webhook received: member.updated");

    if (!req.siteId) {
      return res.status(200).json({ status: "ignored" });
    }

    const site = await prisma.site.findUnique({
      where: { id: req.siteId },
    });

    if (!site || !site.isActive || !site.syncMembers) {
      return res.status(200).json({ status: "ignored" });
    }

    const { member } = req.body;
    const memberData = member?.current;

    if (!memberData) {
      return res.status(400).json({ error: "Invalid payload" });
    }

    try {
      const veil = new VeilMailClient(site.veilApiKey!);

      const subscriberData = {
        email: memberData.email,
        firstName: memberData.name?.split(" ")[0],
        lastName: memberData.name?.split(" ").slice(1).join(" "),
        source: "ghost_member",
        sourceId: memberData.id,
        metadata: {
          ghost_member_id: memberData.id,
          ghost_site: site.ghostUrl,
          status: memberData.status,
          paid: memberData.paid,
          subscriptions: memberData.subscriptions,
          updated_at: new Date().toISOString(),
        },
      };

      if (site.veilAudienceId) {
        await veil.addToAudience(site.veilAudienceId, subscriberData);
      } else {
        await veil.createSubscriber(subscriberData);
      }

      // Update member sync record
      await prisma.memberSync.upsert({
        where: {
          siteId_ghostMemberId: {
            siteId: site.id,
            ghostMemberId: memberData.id,
          },
        },
        update: {
          email: memberData.email,
          name: memberData.name,
          status: memberData.status,
          paid: memberData.paid,
          syncStatus: "SYNCED",
          syncedAt: new Date(),
          syncError: null,
        },
        create: {
          siteId: site.id,
          ghostMemberId: memberData.id,
          email: memberData.email,
          name: memberData.name,
          status: memberData.status,
          paid: memberData.paid,
          syncStatus: "SYNCED",
          syncedAt: new Date(),
        },
      });

      console.log(`Member ${memberData.email} updated in Veil Mail`);
      res.json({ status: "updated" });
    } catch (error) {
      console.error("Failed to update member:", error);
      res.status(500).json({ error: "Update failed" });
    }
  });

  /**
   * Handle member.deleted webhook
   * Marks member as unsubscribed in our records
   */
  router.post("/member.deleted", async (req: WebhookRequest, res) => {
    console.log("Webhook received: member.deleted");

    if (!req.siteId) {
      return res.status(200).json({ status: "ignored" });
    }

    const { member } = req.body;
    const memberData = member?.previous;

    if (!memberData?.id) {
      return res.status(200).json({ status: "acknowledged" });
    }

    try {
      // Mark as unsubscribed in our records
      await prisma.memberSync.update({
        where: {
          siteId_ghostMemberId: {
            siteId: req.siteId,
            ghostMemberId: memberData.id,
          },
        },
        data: {
          unsubscribedAt: new Date(),
        },
      });

      // TODO: Optionally unsubscribe from Veil Mail audience

      console.log(`Member ${memberData.email || memberData.id} marked as deleted`);
      res.json({ status: "acknowledged" });
    } catch (error) {
      // Record might not exist, which is fine
      console.log(`Member delete: no record found for ${memberData.id}`);
      res.json({ status: "acknowledged" });
    }
  });

  /**
   * Handle post.published webhook
   * Triggered when a new post is published
   */
  router.post("/post.published", async (req: WebhookRequest, res) => {
    console.log("Webhook received: post.published");

    if (!req.siteId) {
      return res.status(200).json({ status: "ignored" });
    }

    const site = await prisma.site.findUnique({
      where: { id: req.siteId },
    });

    if (!site || !site.isActive || !site.sendNewPostEmails) {
      return res.status(200).json({ status: "ignored" });
    }

    const { post } = req.body;
    const postData = post?.current;

    if (!postData) {
      return res.status(400).json({ error: "Invalid payload" });
    }

    // Skip if it's a page or email-only post
    if (postData.type === "page" || postData.email_only) {
      return res.status(200).json({ status: "skipped" });
    }

    // Check if we already sent notification for this post
    const existingNotification = await prisma.postNotification.findUnique({
      where: {
        siteId_ghostPostId: {
          siteId: site.id,
          ghostPostId: postData.id,
        },
      },
    });

    if (existingNotification?.sendStatus === "SYNCED") {
      return res.status(200).json({ status: "already_sent" });
    }

    try {
      const veil = new VeilMailClient(site.veilApiKey!);
      const ghost = new GhostClient(site.ghostUrl, site.ghostAdminApiKey);

      // Get members to send to
      const members = await ghost.getMembers({ filter: "subscribed:true" });

      if (members.length === 0) {
        return res.json({ status: "no_subscribers" });
      }

      // Build email
      const hostname = new URL(site.ghostUrl).hostname;
      const postUrl = `${site.ghostUrl}/${postData.slug}`;

      const emailData: any = {
        to: members.map((m: any) => m.email),
        from: `newsletter@${hostname}`,
        fromName: hostname,
        subject: postData.title,
      };

      if (site.postEmailTemplateId) {
        emailData.templateId = site.postEmailTemplateId;
        emailData.templateData = {
          title: postData.title,
          excerpt: postData.excerpt || postData.custom_excerpt,
          feature_image: postData.feature_image,
          url: postUrl,
          author_name: postData.primary_author?.name,
          published_at: postData.published_at,
        };
      } else {
        emailData.html = buildPostEmailHtml(postData, postUrl, hostname);
        emailData.text = buildPostEmailText(postData, postUrl);
      }

      const result = await veil.sendEmail(emailData);

      if (result.error) {
        throw new Error(result.error.message);
      }

      // Store post notification record
      await prisma.postNotification.upsert({
        where: {
          siteId_ghostPostId: {
            siteId: site.id,
            ghostPostId: postData.id,
          },
        },
        update: {
          veilEmailId: result.data?.id,
          recipientCount: members.length,
          sendStatus: "SYNCED",
          sentAt: new Date(),
          sendError: null,
        },
        create: {
          siteId: site.id,
          ghostPostId: postData.id,
          postTitle: postData.title,
          postSlug: postData.slug,
          publishedAt: postData.published_at
            ? new Date(postData.published_at)
            : null,
          recipientCount: members.length,
          veilEmailId: result.data?.id,
          sendStatus: "SYNCED",
          sentAt: new Date(),
        },
      });

      console.log(
        `Post notification sent for "${postData.title}" to ${members.length} subscribers`
      );
      res.json({ status: "sent", recipientCount: members.length });
    } catch (error) {
      console.error("Failed to send post notification:", error);

      // Store failed notification
      await prisma.postNotification.upsert({
        where: {
          siteId_ghostPostId: {
            siteId: site.id,
            ghostPostId: postData.id,
          },
        },
        update: {
          sendStatus: "FAILED",
          sendError: error instanceof Error ? error.message : "Unknown error",
        },
        create: {
          siteId: site.id,
          ghostPostId: postData.id,
          postTitle: postData.title,
          postSlug: postData.slug,
          sendStatus: "FAILED",
          sendError: error instanceof Error ? error.message : "Unknown error",
        },
      });

      res.status(500).json({ error: "Send failed" });
    }
  });

  return router;
}

/**
 * Build HTML email for new post
 */
function buildPostEmailHtml(
  post: any,
  postUrl: string,
  siteName: string
): string {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: Georgia, serif; padding: 20px; background: #f5f5f5; margin: 0;">
  <div style="max-width: 600px; margin: 0 auto; background: white; border-radius: 4px; overflow: hidden;">
    ${
      post.feature_image
        ? `<img src="${post.feature_image}" alt="" style="width: 100%; height: auto;">`
        : ""
    }
    <div style="padding: 32px;">
      <h1 style="margin: 0 0 16px; font-size: 28px; color: #1a1a1a; line-height: 1.3;">
        ${post.title}
      </h1>
      ${
        post.excerpt || post.custom_excerpt
          ? `<p style="color: #666; font-size: 18px; line-height: 1.6; margin: 0 0 24px;">${post.excerpt || post.custom_excerpt}</p>`
          : ""
      }
      <a href="${postUrl}" style="display: inline-block; background: #1a1a1a; color: white; padding: 14px 28px; border-radius: 4px; text-decoration: none; font-family: -apple-system, sans-serif; font-weight: 500;">
        Read More →
      </a>
    </div>
    <div style="background: #f9fafb; padding: 24px 32px; border-top: 1px solid #eee;">
      <p style="margin: 0; color: #999; font-size: 14px; font-family: -apple-system, sans-serif;">
        You're receiving this because you subscribed to ${siteName}
      </p>
    </div>
  </div>
</body>
</html>
  `.trim();
}

/**
 * Build text email for new post
 */
function buildPostEmailText(post: any, postUrl: string): string {
  return `
${post.title}

${post.excerpt || post.custom_excerpt || ""}

Read more: ${postUrl}
  `.trim();
}
