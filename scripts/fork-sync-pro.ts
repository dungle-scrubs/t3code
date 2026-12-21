import { runForkSync } from "./fork-sync.ts";

if (import.meta.main) await runForkSync("pro");
