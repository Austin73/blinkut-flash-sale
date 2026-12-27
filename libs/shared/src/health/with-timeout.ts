import { HealthIndicatorService } from "@nestjs/terminus";

const TIMEOUT_MS = 1000;

// Runs one dependency check; a slow dependency must not hang the probe.
export async function runCheck(
  indicator: HealthIndicatorService,
  key: string,
  check: () => Promise<unknown>,
) {
  const session = indicator.check(key);
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS);
    });
    await Promise.race([check(), timeout]);
    return session.up();
  } catch (error) {
    return session.down({ message: (error as Error).message });
  } finally {
    clearTimeout(timer);
  }
}
