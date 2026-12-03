import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const fixturesDir = dirname(fileURLToPath(import.meta.url));
export const audioDir = join(fixturesDir, "audio");
