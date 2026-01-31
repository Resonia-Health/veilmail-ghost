import fs from "fs";
import path from "path";

/**
 * Ghost Site Configuration
 */
export interface GhostSiteConfig {
  id: string;
  ghostUrl: string;
  ghostAdminApiKey: string;
  ghostContentApiKey?: string;
  veilApiKey: string;
  veilAudienceId?: string;
  settings: {
    syncMembers: boolean;
    syncPaidOnly: boolean;
    sendNewPostEmails: boolean;
    postEmailTemplateId?: string;
    welcomeEmailTemplateId?: string;
  };
  createdAt: string;
  updatedAt: string;
}

/**
 * Simple file-based config store
 * In production, this would be a database
 */
class ConfigStore {
  private configs: Map<string, GhostSiteConfig> = new Map();
  private configPath: string;

  constructor() {
    this.configPath =
      process.env.CONFIG_PATH || path.join(process.cwd(), "data", "configs.json");
  }

  load(): void {
    try {
      if (fs.existsSync(this.configPath)) {
        const data = JSON.parse(fs.readFileSync(this.configPath, "utf-8"));
        this.configs = new Map(Object.entries(data));
        console.log(`Loaded ${this.configs.size} site configurations`);
      }
    } catch (error) {
      console.error("Failed to load configurations:", error);
    }
  }

  save(): void {
    try {
      const dir = path.dirname(this.configPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const data = Object.fromEntries(this.configs);
      fs.writeFileSync(this.configPath, JSON.stringify(data, null, 2));
    } catch (error) {
      console.error("Failed to save configurations:", error);
    }
  }

  get(id: string): GhostSiteConfig | undefined {
    return this.configs.get(id);
  }

  getByGhostUrl(ghostUrl: string): GhostSiteConfig | undefined {
    for (const config of this.configs.values()) {
      if (config.ghostUrl === ghostUrl) {
        return config;
      }
    }
    return undefined;
  }

  getAll(): GhostSiteConfig[] {
    return Array.from(this.configs.values());
  }

  set(config: GhostSiteConfig): void {
    config.updatedAt = new Date().toISOString();
    this.configs.set(config.id, config);
    this.save();
  }

  delete(id: string): boolean {
    const deleted = this.configs.delete(id);
    if (deleted) {
      this.save();
    }
    return deleted;
  }

  generateId(): string {
    return `ghost_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  }
}

export const configStore = new ConfigStore();
