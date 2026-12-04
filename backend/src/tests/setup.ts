import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const here = path.dirname(fileURLToPath(import.meta.url));
// setup.ts is in backend/src/tests -> project root is 3 levels up
const envPath = path.resolve(here, "../../../.env.test");

const result = dotenv.config({ path: envPath, override: true });
if (result.error) {
  throw new Error(`Could not load ${envPath}: ${result.error.message}`);
}
