import { timingSafeEqual, createHash } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

const LOCAL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "::1",
]);

function allowedHosts(): Set<string> {
  const extra = (process.env.OPENCREWBOT_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

  return new Set([...LOCAL_HOSTS, ...extra]);
}

function hostname(hostHeader: string | null): string {
  if (!hostHeader) return "";

  return hostHeader.startsWith("[")
    ? hostHeader.slice(0, hostHeader.indexOf("]") + 1)
    : hostHeader.split(":")[0];
}

function secureEqual(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();

  return timingSafeEqual(hashA, hashB);
}

function forbidden(why: string) {
  return NextResponse.json(
    { error: `Blocked: ${why}` },
    {
      status: 403,
      headers: { "Cache-Control": "no-store" },
    }
  );
}

function unauthorized() {
  return new NextResponse("Authentication required.", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="OpenCrewBot", charset="UTF-8"',
      "Cache-Control": "no-store",
    },
  });
}

export function proxy(request: NextRequest) {
  const cloudMode =
    process.env.OPENCREWBOT_CLOUD_MODE === "1";

  const host = request.headers.get("host");
  const isApi = request.nextUrl.pathname.startsWith("/api/");

  if (cloudMode || isApi) {
    if (!allowedHosts().has(hostname(host).toLowerCase())) {
      return forbidden("Host is not authorized.");
    }
  }

  if (cloudMode) {
    const username = process.env.OPENCREWBOT_AUTH_USERNAME;
    const password = process.env.OPENCREWBOT_AUTH_PASSWORD;

    if (!username || !password) {
      return new NextResponse(
        "Cloud authentication is not configured.",
        {
          status: 503,
          headers: { "Cache-Control": "no-store" },
        }
      );
    }

    const authorization =
      request.headers.get("authorization") ?? "";

    if (!authorization.startsWith("Basic ")) {
      return unauthorized();
    }

    let credentials: string;

    try {
      credentials = Buffer.from(
        authorization.slice(6),
        "base64"
      ).toString("utf8");
    } catch {
      return unauthorized();
    }

    if (!secureEqual(credentials, `${username}:${password}`)) {
      return unauthorized();
    }
  }

  if (isApi) {
    if (
      cloudMode &&
      /^\/api\/connections(?:\/|$)/.test(request.nextUrl.pathname)
    ) {
      return forbidden("External connections are disabled in cloud mode.");
    }
    const site = request.headers.get("sec-fetch-site");

    if (site && site !== "same-origin" && site !== "none") {
      return forbidden("cross-site request.");
    }

    const origin = request.headers.get("origin");

    if (origin) {
      let originHost = "";

      try {
        originHost = new URL(origin).host;
      } catch {
        return forbidden("bad origin.");
      }

      if (originHost !== host) {
        return forbidden("cross-origin request.");
      }
    }

    if (
      process.env.OPENCREWBOT_MOCK === "1" &&
      /^\/api\/connections\/(?:composio\/|mcp\/[^/]+\/test$)/.test(
        request.nextUrl.pathname
      )
    ) {
      return forbidden(
        "External connections are disabled in mock mode."
      );
    }
  }

  const response = NextResponse.next();

  if (cloudMode) {
    response.headers.set("Cache-Control", "private, no-store");
  }

  return response;
}

export const config = {
  matcher: "/:path*",
};