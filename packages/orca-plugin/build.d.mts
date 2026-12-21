export const RELEASE_WORKER: string
export function buildWorker(): Promise<string>
export function buildPluginFiles(): Promise<{ 'orca-plugin.json': string; 'worker.mjs': string }>
