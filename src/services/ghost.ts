import jwt from "jsonwebtoken";

/**
 * Ghost Admin API Client
 */
export class GhostClient {
  private ghostUrl: string;
  private adminApiKey: string;

  constructor(ghostUrl: string, adminApiKey: string) {
    this.ghostUrl = ghostUrl.replace(/\/$/, "");
    this.adminApiKey = adminApiKey;
  }

  /**
   * Generate JWT token for Ghost Admin API
   */
  private generateToken(): string {
    // Ghost Admin API key format: {id}:{secret}
    const [id, secret] = this.adminApiKey.split(":");

    if (!id || !secret) {
      throw new Error("Invalid Ghost Admin API key format");
    }

    const iat = Math.floor(Date.now() / 1000);

    return jwt.sign(
      {
        iat,
        exp: iat + 5 * 60, // 5 minute expiry
        aud: "/admin/",
      },
      Buffer.from(secret, "hex"),
      {
        algorithm: "HS256",
        keyid: id,
      }
    );
  }

  /**
   * Make request to Ghost Admin API
   */
  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const token = this.generateToken();
    const url = `${this.ghostUrl}/ghost/api/admin${endpoint}`;

    const response = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Ghost ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...options.headers,
      },
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Ghost API error: ${response.status} ${error}`);
    }

    return response.json();
  }

  /**
   * Get site info
   */
  async getSite(): Promise<any> {
    const result = await this.request<{ site: any }>("/site/");
    return result.site;
  }

  /**
   * Get members
   */
  async getMembers(options: {
    filter?: string;
    limit?: string;
    page?: number;
  } = {}): Promise<any[]> {
    const params = new URLSearchParams();

    if (options.filter) {
      params.append("filter", options.filter);
    }
    if (options.limit) {
      params.append("limit", options.limit);
    }
    if (options.page) {
      params.append("page", options.page.toString());
    }

    const query = params.toString();
    const endpoint = `/members/${query ? `?${query}` : ""}`;

    const result = await this.request<{ members: any[] }>(endpoint);
    return result.members;
  }

  /**
   * Get member by ID
   */
  async getMember(memberId: string): Promise<any> {
    const result = await this.request<{ members: any[] }>(`/members/${memberId}/`);
    return result.members[0];
  }

  /**
   * Get posts
   */
  async getPosts(options: {
    filter?: string;
    limit?: string;
    include?: string;
  } = {}): Promise<any[]> {
    const params = new URLSearchParams();

    if (options.filter) {
      params.append("filter", options.filter);
    }
    if (options.limit) {
      params.append("limit", options.limit || "15");
    }
    if (options.include) {
      params.append("include", options.include);
    }

    const query = params.toString();
    const endpoint = `/posts/${query ? `?${query}` : ""}`;

    const result = await this.request<{ posts: any[] }>(endpoint);
    return result.posts;
  }

  /**
   * Get post by ID
   */
  async getPost(postId: string): Promise<any> {
    const result = await this.request<{ posts: any[] }>(`/posts/${postId}/`);
    return result.posts[0];
  }

  /**
   * Create webhook in Ghost
   */
  async createWebhook(
    event: string,
    targetUrl: string,
    name: string
  ): Promise<any> {
    const result = await this.request<{ webhooks: any[] }>("/webhooks/", {
      method: "POST",
      body: JSON.stringify({
        webhooks: [
          {
            event,
            target_url: targetUrl,
            name,
          },
        ],
      }),
    });

    return result.webhooks[0];
  }

  /**
   * List webhooks
   */
  async getWebhooks(): Promise<any[]> {
    const result = await this.request<{ webhooks: any[] }>("/webhooks/");
    return result.webhooks;
  }

  /**
   * Delete webhook
   */
  async deleteWebhook(webhookId: string): Promise<void> {
    await this.request(`/webhooks/${webhookId}/`, {
      method: "DELETE",
    });
  }
}
