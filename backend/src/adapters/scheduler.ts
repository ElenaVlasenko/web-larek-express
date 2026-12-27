import { schedule } from 'node-cron';

type PeriodicTask = () => Promise<void>;

// A task rejection must never escape the tick: an unhandled rejection stops
// the whole server, so the scheduler is the last line of defense.
const cronScheduler = (expression: string, task: PeriodicTask): { stop: () => void } => {
  const scheduled = schedule(expression, () => {
    task().catch(() => {
      console.error('Периодическая задача завершилась с ошибкой');
    });
  });
  return { stop: () => scheduled.destroy() };
};

export default cronScheduler;
