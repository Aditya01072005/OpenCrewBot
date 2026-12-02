# OpenCrewBot 2.0

OpenCrewBot 2.0 is a local-first AI workforce workspace for configuring agents, collaborating in rooms, and managing work from request through execution. Its goals are to make useful workflows runnable on a CPU-only machine, keep consequential actions under human control, and retain enough history to understand and recover interrupted work.

The dark workforce dashboard shows actual agent, task, approval, schedule, and integration data alongside recent activity and execution statistics. Dedicated views cover Agents, Conversations, Chief of Staff, Tasks, Schedules, Memory & Skills, Integrations, and Settings. Chats retain streamed replies, tool cards, approval controls, and model telemetry where available.

**Demo video** · https://drive.google.com/file/d/18taj7VQGguiK7InJKyn6rHpA1YOKLLii/view?usp=sharing


## Assignment modules A–J

| Module | Implementation |
| --- | --- |
| A · Chief of Staff | Structured planning, capability-based delegation, dependent tasks, and consolidated results. |
| B · Dynamic agent creation | Creates specialized agents from natural-language objectives after human approval. |
| C · Multi-agent collaboration | Room-based collaboration, agent handoffs, shared task context, and delegation loop prevention. |
| D · Durable task execution | SQLite-backed tasks, progress tracking, checkpoints, cancellation, retries, and restart recovery. |
| E · Persistent memory | Agent-private and room-shared memory, Markdown memory, scoped retrieval, and persistent preference recall. |
| F · Skills and tools | Reusable skills, per-agent tool restrictions, MCP support, and connector authorization. |
| G · Human approvals | Read only, Ask first, and Full access permissions with audited approval decisions and server-side enforcement. |
| H · External integrations | Live GitHub MCP, Gmail, and Google Calendar integrations with verified tool execution. |
| I · Scheduled workflows | Persistent one-time, daily, weekly, and interval schedules with recovery, history, and overlap protection. |
| J · Multi-model intelligence | Ollama, Nebius, OpenAI-compatible, and Mock providers with model routing, fallbacks, and inference telemetry. |
| Bonus · Workforce UI | Responsive dark dashboard, agent cards, dedicated management views, and readable chat and approval states. |


## Architecture

```mermaid
flowchart LR
    UI["Next.js workforce UI"] <-->|"HTTP API and SSE"| API["Next.js route handlers"]
    API --> Chief["Chief of Staff"]
    API --> Tasks["Durable task worker"]
    API --> Runtime["Mastra AgentController and sessions"]
    Chief --> Tasks
    Scheduler["Schedule worker"] --> Tasks
    Tasks --> Runtime
    Runtime --> Models["Ollama, Nebius, compatible endpoint, or Mock"]
    Runtime --> Policy["Tool permissions, connector checks, and human approvals"]
    Policy --> Tools["GitHub MCP, Composio, and optional tools"]
    API --> Store[("App SQLite")]
    Chief --> Store
    Scheduler --> Store
    Tasks --> Store
    Policy --> Store
    Runtime --> Memory["Mastra SQLite threads and agent MEMORY.md"]
    Runtime --> Store
```

**Stack.** Next.js 16, React 19, TypeScript, Tailwind CSS, Mastra, SQLite via libSQL, Zod, Server-Sent Events, and the Node.js test runner. Local data lives under `OPENCREWBOT_DATA_DIR` in the app database, Mastra database, and agent workspace files.

**Hardware.** A Windows laptop with a modern multicore CPU, 16 GB RAM, and several GB of free disk space for the model, dependencies, and local data is a practical starting point. A discrete GPU is optional. CPU latency depends on prompt size, model load, and concurrent work.

## Windows setup

1. Install Git, Node.js 24 LTS, pnpm 11 (the repository pins 11.21.0), and Ollama for Windows. Check `git --version`, `node --version`, `pnpm --version`, and `ollama --version` in a new PowerShell terminal.
2. Clone the submission branch and install dependencies.

   ```powershell
   git clone --branch opencrewbot-2.0 https://github.com/Aditya01072005/OpenCrewBot.git
   Set-Location OpenCrewBot
   pnpm install --frozen-lockfile
   Copy-Item .env.example .env
   ```

3. Start the Ollama desktop app or run `ollama serve` in a separate terminal if the server is stopped. Pull and verify the model.

   ```powershell
   ollama pull qwen3:4b
   ollama list
   ```

4. Set the local values below in `.env`, run `pnpm dev`, and open `http://localhost:3000`. In **Agents → Configure**, select **Ollama** and `qwen3:4b`. New agents default to this pairing. Keep concurrency at one on CPU and restart the app after changing environment variables.
5. To serve a production build locally, run `pnpm build` followed by `pnpm start`.

### Environment variables

Start with these values. Leave optional keys blank until you need the corresponding service.

```dotenv
OLLAMA_BASE_URL=http://127.0.0.1:11434
OLLAMA_CONCURRENCY=1
OPENCREWBOT_MOCK=0
OPENCREWBOT_TIMEZONE=Asia/Kolkata
OPENCREWBOT_DATA_DIR=./data
OPENCREWBOT_MODEL_TIMEOUT_MS=600000
OPENCREWBOT_MODEL_RETRIES=1

NEBIUS_API_KEY=
OPENAI_COMPATIBLE_BASE_URL=
OPENAI_COMPATIBLE_API_KEY=
COMPOSIO_API_KEY=
TAVILY_API_KEY=
BROWSERBASE_API_KEY=
TYPESAFE_API_KEY=
```

Use an IANA timezone for schedules and Calendar. Missing or invalid settings fall back to UTC. Set `OPENCREWBOT_MOCK=1` for offline demonstrations with explicitly labeled scripted replies. See [the configuration template](.env.example) for optional pricing, browser session, and room-routing settings. Keep `.env` and the data directory private.

### Integrations

- **GitHub MCP.** Open **Integrations → MCP servers**, select **Use GitHub preset**, and enter a GitHub token restricted to the demo repository and the minimum read permissions needed. The preset uses `https://api.githubcopilot.com/mcp/`. Save and test the server, then enable that connection in the demo agent’s configuration and select **Read only**. Tool discovery confirms availability. A completed tool card and returned result confirm execution.
- **Gmail and Google Calendar.** Set `COMPOSIO_API_KEY` in `.env` and restart. In **Integrations**, search for Gmail and Google Calendar separately, choose **Connect**, and complete each consent flow with a demo account. Enable each connection on a **Read only** agent. Use a quoted Gmail subject or a Calendar date such as `today`, `tomorrow`, or `YYYY-MM-DD`. The direct reads support Gmail subject and sender metadata and Calendar event titles, start/end times, and all-day dates.

## Execution, memory, and security

- **Durable tasks.** The worker records lifecycle transitions and external tool checkpoints. Restart recovery requeues safe attempts. When a checkpoint indicates an external action may have run, manual resume disables tools to avoid repeating it.
- **Memory.** Use **Memory & Skills** to search and edit private agent or shared room records, and agent settings to maintain `MEMORY.md`. Retrieval is scoped and bounded. Treat memory and task results as sensitive because relevant context can be sent to the configured inference provider.
- **Schedules.** Daily and weekly schedules follow the saved timezone and intervals use elapsed time with a 15-minute minimum. The single-process worker checks every 15 seconds. It can enqueue one overdue run per schedule after downtime and skips occurrences that would overlap an active run. Scheduled non-read actions require human approval even for Full access agents.
- **Security.** Approval decisions authorize a specific active tool call and are audited. Read-only integrations restrict changes and verify tool results. Secrets stay server-side, including saved MCP credentials. The app binds to loopback by default, checks host and origin on its API, and assumes one local owner. Configure a dedicated demo account and avoid exposing the server or sharing its data directory.

## Seven end-to-end demonstrations

Use synthetic data and hide configuration, account identifiers, and unrelated records when recording.

1. **Dashboard and local chat.** Create a Qwen3 agent from Overview, open its chat, send a short prompt, and check the provider/model and timing when reported.
2. **Approval and task control.** Set a GitHub-connected demo agent to **Ask first**. Queue the read-only lookup from scenario 5 in **Tasks**, decline its approval card, and check the task history for the outcome. Cancel a separate waiting task.
3. **Chief of Staff and specialists.** Submit an objective with dependent steps. Review the plan, follow task handoffs and the consolidated result, then request a specialist and review its proposal before approving creation.
4. **Persistent memory and skills.** Save a synthetic preference to a newly created agent, assign a skill, restart, and ask the same agent to recall the preference. Check that another agent cannot recall the private entry.
5. **GitHub MCP.** Ask “Retrieve the latest commit SHA and commit message from Aditya01072005/OpenCrewBot on branch opencrewbot-2.0 using GitHub MCP.” Compare the returned SHA with the repository and check the completed tool card.
6. **Gmail and Calendar.** Search for Gmail emails with subject `"Demo meeting notes"`, then separately ask to list Google Calendar events tomorrow. Check metadata and timezone against the demo account. Use a harmless mixed-change request in Read only mode to demonstrate rejection.
7. **Scheduled recovery.** Create a one-time schedule due during a brief server shutdown. Restart after the due time and check that History shows one run. Create a recurring schedule and demonstrate Pause, Resume, and Run now.

## Verification

| Check | Result |
| --- | --- |
| `pnpm test` | 21 tests · 20 passed · 0 failed · 1 optional live Ollama test skipped |
| `pnpm lint` | Passed |
| `pnpm exec tsc --noEmit` | Passed |
| `pnpm build` | Passed |
| `git diff --check` | Passed |

The standard suite exercises real application logic with temporary SQLite databases and subprocess restarts. Provider and connector tests use mock inference or fixture responses. GitHub’s chat API test verifies dispatch and evidence against a fixture MCP server. Gmail and Calendar tests cover successful reads, failures, and write rejection with mocked Composio. A previous production-server smoke check covered navigation at 1440 px and 390 px and streamed chat with mock inference.

Live Ollama, GitHub, Gmail, and Calendar were outside this submission verification run. Follow the demos above for account-specific validation. To run the optional live Ollama smoke test with a running local model, use `$env:OPENCREWBOT_TEST_OLLAMA = "1"` in PowerShell before `pnpm test`.

### Previous live verification

The following capabilities were successfully demonstrated during development on a Windows laptop with an Intel Core i5-1135G7 processor, 16 GB RAM, and Intel Iris Xe graphics.

| Capability | Verified result |
| --- | --- |
| Local Ollama inference | Successful qwen3:4b responses and inference telemetry. |
| Chief of Staff | Agent delegation and consolidated task results. |
| Dynamic agent creation | Specialist creation and execution. |
| GitHub MCP | Actual repository commit SHA and message retrieval. |
| Gmail | Actual email subject and sender retrieval. |
| Google Calendar | Event retrieval with correct local timezone and start/end times. |
| Durable tasks | Completed task persistence after application restart. |
| Persistent memory | Agent preference recall across application restarts. |
| Scheduled workflows | Successful scheduled task execution and persistent run history. |

These were targeted live demonstrations performed during development, separate from the final automated regression suite. Hosted inference providers and general-purpose external write operations were not comprehensively live-tested.


## Known limitations and next steps

- This is a single-owner local application. Shared deployment needs identity, workspace isolation, and stronger secret management.
- Qwen3 on CPU can be slow on long or tool-heavy work. Improve performance using measured benchmarks on representative hardware and prompts.
- Direct connector paths support targeted read patterns. Provider tools, scopes, and schemas can change. Expand live validation against dedicated test accounts.
- Scheduling requires a running server. Recovery coalesces missed occurrences and the worker is designed for a single process. Distributed scheduling and operational monitoring are future work.

## Attribution and license

OpenCrewBot 2.0 extends the original [OpenCrewBot project](https://github.com/Studio1-OSS/OpenCrewBot) by Studio1HQ, built with Mastra and originally integrated with Nebius Token Factory. Copyright © 2026 Studio1HQ. Distributed under the [MIT License](LICENSE).
