import * as z from 'zod';

const registryIdPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;

export const RegistryIdSchema = z.string().min(1).max(256).regex(registryIdPattern);
