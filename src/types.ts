/**
 * Shared Gateway Types & Hono Environment Definition
 */

export interface GatewayEnv {
  Variables: {
    userId: string;
    jobId?: string;
    deviceId?: string;
    authType?: string;
  };
}

