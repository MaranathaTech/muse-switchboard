import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The checkout the switchboard runs from (the same from src/ under tests and from dist/). */
export const APP_DIR: string = fileURLToPath(new URL("../..", import.meta.url));

export const VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
