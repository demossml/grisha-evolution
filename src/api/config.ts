export interface EvolutionHttpConfig {
  host: string;
  port: number;
  agentToken: string;
  ingestToken: string;
  maxBodyBytes: number;
}

export function getHttpConfig(env: NodeJS.ProcessEnv = process.env): EvolutionHttpConfig {
  const port = Number(env.EVOLUTION_PORT ?? 4100);
  const maxBodyBytes = Number(env.EVOLUTION_MAX_BODY_BYTES ?? 5 * 1024 * 1024);
  return {
    host: env.EVOLUTION_HOST ?? "127.0.0.1",
    port: Number.isFinite(port) && port > 0 ? port : 4100,
    agentToken: env.EVOLUTION_AGENT_TOKEN ?? "",
    ingestToken: env.EVOLUTION_INGEST_TOKEN ?? "",
    maxBodyBytes: Number.isFinite(maxBodyBytes) && maxBodyBytes > 0 ? maxBodyBytes : 5 * 1024 * 1024,
  };
}

export function assertHttpConfig(config: EvolutionHttpConfig): void {
  if (!config.agentToken) throw new Error("EVOLUTION_AGENT_TOKEN is required");
  if (!config.ingestToken) throw new Error("EVOLUTION_INGEST_TOKEN is required");
}
