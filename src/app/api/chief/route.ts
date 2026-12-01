import { body, handle } from "@/lib/server/http";
import { listChiefPlans, submitChiefPlan } from "@/lib/server/chief";

export function GET() {
  return handle(async () => ({ plans: await listChiefPlans() }));
}

export function POST(request: Request) {
  return handle(async () => ({ plan: await submitChiefPlan(await body(request)) }));
}
