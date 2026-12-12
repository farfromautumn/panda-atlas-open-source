import { createHttpWorkbenchRepository } from './httpWorkbenchRepository';
import { WorkbenchRepository } from './workbenchRepository';

export type { WorkbenchRepository } from './workbenchRepository';
export { ApiClientError } from './httpWorkbenchRepository';

const httpRepository = createHttpWorkbenchRepository();

/**
 * Single formal backend repository client (`api` mode only).
 */
export const workbenchRepository: WorkbenchRepository = httpRepository;
