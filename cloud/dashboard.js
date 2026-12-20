import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DASHBOARD = fs.readFileSync(path.join(__dirname, "dashboard.html"), "utf8");
export default DASHBOARD;
