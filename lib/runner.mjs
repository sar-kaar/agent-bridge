// Runs one delegated task in its own process: node runner.mjs <task id>. Started by startTask in superagent.mjs.
import { runTask } from './superagent.mjs';
await runTask(process.argv[2]);
process.exit(0);
