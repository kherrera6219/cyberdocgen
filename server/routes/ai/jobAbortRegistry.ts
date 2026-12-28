/**
 * Shared Generation Job AbortController Registry (FE-C06, BE-H11)
 *
 * Bridges cancellation between `server/routes/generationJobs.ts` (`POST /api/generation-jobs/:id/cancel`)
 * and `server/routes/ai/generation.ts` (`POST /api/ai/generate-compliance-docs`) so cancelling a job
 * from either router halts in-flight generation and prevents overwriting `'cancelled'` with `'completed'`.
 */

const activeJobControllers = new Map<string, AbortController>();

export function registerJobController(jobId: string): AbortController {
  const existing = activeJobControllers.get(jobId);
  if (existing && !existing.signal.aborted) {
    return existing;
  }
  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  return controller;
}

export function getJobController(jobId: string): AbortController | undefined {
  return activeJobControllers.get(jobId);
}

export function abortJobController(jobId: string, reason = 'Cancelled by user'): boolean {
  const controller = activeJobControllers.get(jobId);
  if (!controller) {
    return false;
  }
  if (!controller.signal.aborted) {
    controller.abort(new Error(reason));
  }
  return true;
}

export function clearJobController(jobId: string): void {
  activeJobControllers.delete(jobId);
}
