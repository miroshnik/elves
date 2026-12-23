// Preload прогона (bunfig.toml): уборка общего для файлов в конце прогона — after-run.ts.
import { afterAll } from "bun:test";

import { cleanUp } from "./after-run.ts";

afterAll(cleanUp);
