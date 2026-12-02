// Redis backends for the self-host gateway's state ports: fleet health
// state and the continuation stores. The composition root opens one client
// and builds the stores over it; nothing here reads the process environment.

export { createRedisClient, describeRedisUrl } from './client.js';
export type { RedisClient, RedisClientOptions } from './client.js';
export { createRedisHealthStateStore } from './health-state.js';
export type { RedisHealthStateOptions } from './health-state.js';
export { createRedisContinuationLeaseStore } from './continuation.js';
export type { RedisContinuationOptions } from './continuation.js';
export { createRedisResponseContinuationStore } from './response-continuation.js';
export type { RedisResponseContinuationOptions } from './response-continuation.js';
