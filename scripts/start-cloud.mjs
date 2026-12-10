import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function fail(message) {
  console.error(`[Cloud startup] ${message}`);
  process.exit(1);
}

if (process.env.OPENCREWBOT_CLOUD_MODE !== "1") {
  fail("Cloud mode must be enabled.");
}

const required = [
  "OPENCREWBOT_AUTH_USERNAME",
  "OPENCREWBOT_AUTH_PASSWORD",
  "OPENCREWBOT_ALLOWED_HOSTS",
  "OPENCREWBOT_DEFAULT_MODEL",
  "OPENCREWBOT_DATA_DIR",
  "OPENAI_COMPATIBLE_BASE_URL",
  "OPENAI_COMPATIBLE_API_KEY",
];

for (const name of required) {
  if (!process.env[name]?.trim()) {
    fail(`Missing required variable: ${name}`);
  }
}

if (process.env.OPENCREWBOT_AUTH_PASSWORD.length < 16) {
  fail("Authentication password must contain at least 16 characters.");
}

if (process.env.OPENCREWBOT_AUTH_USERNAME.includes(":")) {
  fail("Authentication username cannot contain a colon.");
}

if (
  process.env.OPENAI_COMPATIBLE_BASE_URL.replace(/\/$/, "") !==
  "https://api.groq.com/openai/v1"
) {
  fail("Only the configured Groq endpoint is permitted.");
}

if (process.env.OPENCREWBOT_MOCK === "1") {
  fail("Mock mode must be disabled.");
}

const port = Number(process.env.PORT || 3000);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  fail("Invalid port.");
}

console.log("[Cloud startup] Configuration validated.");
console.log(`[Cloud startup] Starting on port ${port}`);

const child = spawn(
  process.execPath,
  [
    require.resolve("next/dist/bin/next"),
    "start",
    "-H",
    "0.0.0.0",
    "-p",
    String(port),
  ],
  {
    stdio: "inherit",
    env: process.env,
  }
);

child.on("error", () => {
  fail("Unable to start Next.js.");
});

child.on("exit", (code) => {
  process.exit(code ?? 1);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}