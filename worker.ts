// Cloudflare Worker entry for serverless staff review. The reader and staff sites are static
// assets built by review-build.ts; review-handler.ts gates the staff copy and takes marks.
import { handle, type ReviewEnv } from "./review-handler.ts";

export default {
  fetch: (request: Request, env: ReviewEnv) => handle(request, env),
};
