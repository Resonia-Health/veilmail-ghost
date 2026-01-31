/**
 * Veil Mail API Client for Ghost Integration
 */

interface VeilEmailData {
  from: string;
  fromName?: string;
  to: string[];
  subject: string;
  html?: string;
  text?: string;
  templateId?: string;
  templateData?: Record<string, unknown>;
}

interface VeilSubscriberData {
  email: string;
  firstName?: string;
  lastName?: string;
  source?: string;
  sourceId?: string;
  metadata?: Record<string, unknown>;
}

interface VeilApiResponse<T> {
  data?: T;
  error?: {
    code: string;
    message: string;
  };
}

export class VeilMailClient {
  private apiUrl: string;
  private apiKey: string;

  constructor(apiKey: string, apiUrl: string = "https://api.veilmail.xyz") {
    this.apiKey = apiKey;
    this.apiUrl = apiUrl;
  }

  private async request<T>(
    endpoint: string,
    method: string = "GET",
    data?: unknown
  ): Promise<VeilApiResponse<T>> {
    const url = `${this.apiUrl}/${endpoint.replace(/^\//, "")}`;

    try {
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "VeilMail-Ghost/1.0.0",
        },
        body: data ? JSON.stringify(data) : undefined,
      });

      const result = await response.json();

      if (!response.ok) {
        return {
          error: result.error || {
            code: "unknown_error",
            message: "An unknown error occurred",
          },
        };
      }

      return { data: result };
    } catch (error) {
      return {
        error: {
          code: "network_error",
          message: error instanceof Error ? error.message : "Network error",
        },
      };
    }
  }

  /**
   * Send an email
   */
  async sendEmail(emailData: VeilEmailData): Promise<VeilApiResponse<{ id: string }>> {
    return this.request("v1/emails", "POST", emailData);
  }

  /**
   * Create a subscriber
   */
  async createSubscriber(data: VeilSubscriberData): Promise<VeilApiResponse<{ id: string }>> {
    return this.request("v1/subscribers", "POST", data);
  }

  /**
   * Add subscriber to audience
   */
  async addToAudience(
    audienceId: string,
    data: VeilSubscriberData
  ): Promise<VeilApiResponse<{ id: string }>> {
    return this.request(`v1/audiences/${audienceId}/subscribers`, "POST", data);
  }

  /**
   * Get audiences
   */
  async getAudiences(): Promise<VeilApiResponse<{ data: Array<{ id: string; name: string }> }>> {
    return this.request("v1/audiences");
  }

  /**
   * Get templates
   */
  async getTemplates(): Promise<
    VeilApiResponse<{ data: Array<{ id: string; name: string; subject: string }> }>
  > {
    return this.request("v1/templates");
  }

  /**
   * Validate API key
   */
  async validateApiKey(): Promise<boolean> {
    const result = await this.request("v1/me");
    return !result.error;
  }
}
