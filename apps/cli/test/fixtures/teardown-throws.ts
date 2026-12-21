import type { MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import { log } from './teardown-log.ts';

export const plugin: MatbotPluginSpec = { apiVersion: '1.0', teardown() { log.push('throws'); throw new Error('teardown failed'); } };
