import { runDiscoveryCycle, seedDefaultSources } from "../engine/discovery";
import { HttpError, json } from "../http";

export async function handleSeedSources(request: Request, db: D1Database): Promise<Response> {
  if (request.method !== "POST") {
    throw new HttpError(405, "Method not allowed");
  }
  const result = await seedDefaultSources(db);
  return json(result);
}

export async function handleRunDiscovery(request: Request, db: D1Database): Promise<Response> {
  if (request.method !== "POST") {
    throw new HttpError(405, "Method not allowed");
  }
  const summary = await runDiscoveryCycle(db);
  return json({ run: summary });
}
