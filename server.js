/**
 * Plain Node entry point (development / browser mode).
 * The Electron desktop app starts the same Express app in-process via src/app.js.
 */
import { PORT } from './src/config.js';
import { startServer } from './src/app.js';
import * as ds from './src/deepseek.js';
import * as project from './src/project.js';

const { server, url } = await startServer({ port: PORT });
console.log(`\n  DeepSeek IDE running at  ${url}\n`);
const root = project.getRoot();
if (root) console.log(`  Project: ${root}\n`);

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await ds.closeBrowser(); } catch { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

export { server };
