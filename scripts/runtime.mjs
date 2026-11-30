import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyReportMode, createReporter } from './report.mjs';

const skillRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const reporter = createReporter({ skillName: 'video-to-notes-layered', skillRoot });

export const { runStep, writeStepReport } = reporter;
export { applyReportMode };
