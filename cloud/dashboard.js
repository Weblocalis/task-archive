import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
export const DASHBOARD = fs.readFileSync(path.join(dir, "dashboard.html"), "utf8");
