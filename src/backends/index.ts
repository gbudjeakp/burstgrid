import crypto from 'node:crypto';
import { createRedisClient, RedisQueueBackend } from './redis.js';
import { SQSJobPoller } from './sqs.js';
import { DynamoDBJobHistory } from './dynamodb.js';
import type { IJobHistoryBackend } from './types.js';
import type { JobQueue } from '../scheduler/queue.js';
import { logEvent } from '../telemetry/index.js';

export type { IJobHistoryBackend, JobEvent, WorkerSnapshot } from './types.js';
export { RedisQueueBackend } from './redis.js';
export { SQSJobPoller } from './sqs.js';
export { DynamoDBJobHistory } from './dynamodb.js';

export interface ActiveBackends {
  sqsPoller?:      SQSJobPoller;
  jobHistory?:     IJobHistoryBackend;
  redis?:          RedisQueueBackend;
  close():         Promise<void>;
}

/**
 * Reads environment variables and wires up optional backends.
 *
 * | Variable                    | Effect                                     |
 * |-----------------------------|---------------------------------------------|
 * | BURSTGRID_REDIS_URL         | Shared queue + state; run many replicas     |
 * | BURSTGRID_SQS_QUEUE_URL     | Poll SQS for incoming jobs                 |
 * | BURSTGRID_SQS_REGION        | SQS region (falls back to AWS_REGION)       |
 * | BURSTGRID_DYNAMODB_TABLE    | Write job lifecycle events to DynamoDB      |
 * | BURSTGRID_DYNAMODB_REGION   | DynamoDB region (falls back to AWS_REGION)  |
 */
export function createBackends(queue: JobQueue): ActiveBackends {
  const {
    BURSTGRID_REDIS_URL,
    BURSTGRID_SQS_QUEUE_URL,
    BURSTGRID_SQS_REGION,
    BURSTGRID_DYNAMODB_TABLE,
    BURSTGRID_DYNAMODB_REGION,
    AWS_REGION = 'us-east-1',
  } = process.env;

  let redis:        RedisQueueBackend | undefined;
  let sqsPoller:    SQSJobPoller | undefined;
  let jobHistory:   IJobHistoryBackend | undefined;

  if (BURSTGRID_REDIS_URL) {
    redis = new RedisQueueBackend(createRedisClient(BURSTGRID_REDIS_URL), crypto.randomUUID());
    logEvent('backends', 'info', `Redis enabled — shared queue, replica ${redis.replicaId}`);
  }

  if (BURSTGRID_SQS_QUEUE_URL) {
    sqsPoller = new SQSJobPoller(
      { queueUrl: BURSTGRID_SQS_QUEUE_URL, region: BURSTGRID_SQS_REGION ?? AWS_REGION },
      queue,
    );
    logEvent('backends', 'info', 'SQS job poller enabled');
  }

  if (BURSTGRID_DYNAMODB_TABLE) {
    jobHistory = new DynamoDBJobHistory(
      BURSTGRID_DYNAMODB_TABLE,
      BURSTGRID_DYNAMODB_REGION ?? AWS_REGION,
    );
    logEvent('backends', 'info', 'DynamoDB job history enabled');
  }

  return {
    redis,
    sqsPoller,
    jobHistory,
    async close() {
      sqsPoller?.stop();
      await Promise.allSettled([
        redis?.close(),
        jobHistory?.close(),
      ]);
    },
  };
}
