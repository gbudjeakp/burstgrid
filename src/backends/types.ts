import type { ExecutionTier, WorkerRegistration } from '../types/index.js';

/** A worker as shared between scheduler replicas: its registration plus the latest heartbeat. */
export interface WorkerSnapshot extends WorkerRegistration {
  freeSlots: number;
  freeVcpus: number;
  freeMemoryMiB: number;
  registeredAt: number; // unix ms
  lastSeen: number; // unix ms
  cordoned: boolean;
}

export interface JobEvent {
  jobId: string;
  status: 'queued' | 'dispatched' | 'running' | 'completed' | 'failed';
  workerId?: string;
  owner: string;
  repo: string;
  runId: number;
  tier: ExecutionTier;
  labels: string[];
  timestamp: Date;
  dispatchLatencyMs?: number;
}

export interface IJobHistoryBackend {
  record(event: JobEvent): Promise<void>;
  close(): Promise<void>;
}
