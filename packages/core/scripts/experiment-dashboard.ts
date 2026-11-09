import { Context } from 'cordis';
import { ExperimentDashboardService } from '../src/plugins/dashboard/experiment-dashboard.js';

const port = Number(process.env.CORDIS_DASHBOARD_PORT ?? 4178);
const reportsDir = process.env.CORDIS_DASHBOARD_REPORTS_DIR ?? '../../benchmark-results/runs';
const ctx = new Context();
ctx.plugin(ExperimentDashboardService, { port, reportsDir });
await ctx.start();
console.log(`实验面板: ${ctx.experimentDashboard.address}`);

let stopping = false;
const stop = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  await ctx.stop();
};
process.once('SIGINT', () => {
  void stop();
});
process.once('SIGTERM', () => {
  void stop();
});
