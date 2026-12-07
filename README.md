# CodeVitals

CodeVitals is a JavaScript/React security and code-quality analyzer that scans local projects, generates AI-powered remediation patches via Groq, and presents an interactive production-readiness report in a web dashboard.

## Repository Structure

```text
codevitals/
├── cli/            # Node.js CLI scanner, Groq AI patcher, and local report server
├── dashboard/      # React + Vite web dashboard for viewing scores and code diffs
└── test-project/   # Sample Express app with intentional issues for testing
```

## How It Works

1. **Local AST & Regex Scan (`cli/src/analyzer.js`)**: Scans `**/*.{js,jsx}` files in the current working directory (ignoring `node_modules`, `.git`, `dist`, and `build`).
2. **AI Patch Generation (`cli/src/groq.js`)**: Sends detected issues in batches of 10 to Groq (`llama-3.3-70b-versatile`) to generate summaries, explanations, and fixed code snippets.
3. **Local Data Server & Dashboard (`cli/src/cli.js`, `dashboard/`)**: Spins up an ephemeral local HTTP server exposing `GET /data` with CORS enabled and opens the web dashboard at `https://codevitals.vercel.app/report?port=<port>` to render the report without hitting URL length limits.

## Checks & Scoring

Scores start at **100** (clamped to a minimum of **0**) and deduct points for the following detections:

| Check | Type | Deduction | Detection Method |
| :--- | :--- | :--- | :--- |
| Exposed Secrets | `SecretLeak` | `-30` per match | Regex for hardcoded `api_key`, `secret`, `password`, `token`, or `aws_access_key_id` (10+ chars) |
| Missing Authentication | `MissingAuth` | `-25` per file | Files with `/admin` or `/api/protected` routes lacking `verifyJWT`, `requireAuth`, `passport`, `authMiddleware`, or `isAuthenticated` |
| Dead Code | `DeadCode` | `-15` per function | Babel AST analysis for unreferenced, non-exported function declarations and function/arrow expressions |
| Console Logs | `consoleLogs` | `-10` flat (if > 0) | Presence of `console.log(` calls |

### AI Token Cost Optimizations (Advisory Only — No Score Deduction)

CodeVitals also scans your code for AI API patterns that increase token spend and surfaces cost-saving patches as advisories:

| Check | Type | Deduction | Detection Method |
| :--- | :--- | :--- | :--- |
| Expensive Model | `ExpensiveModel` | `0` (Advisory) | Flagship models (e.g. `gpt-4`, `gpt-4o`, `claude-3-opus`, `gemini-1.5-pro`, `llama-3.3-70b-versatile`) where a lighter tier may suffice |
| Unbounded Output | `UnboundedTokens` | `0` (Advisory) | AI SDK / `fetch` calls lacking `max_tokens`, `max_completion_tokens`, `max_output_tokens`, `maxOutputTokens`, or `generationConfig` |
| AI Call in Loop | `AILoopCall` | `0` (Advisory) | AI SDK / `fetch` calls inside `for`, `while`, `do...while`, `.map()`, `.forEach()`, or `.flatMap()` |
| Oversized Prompt | `OversizedPrompt` | `0` (Advisory) | Raw `JSON.stringify(...)` passed into prompt/message fields without `.slice()` or `.substring()` truncation |

## Quick Start (Usage)

Run CodeVitals directly in any JavaScript or React project using `npx`—no installation required:

```bash
cd your-project
npx codevitals-cli
```

1. **API Key**: If `GROQ_API_KEY` is not set in your environment, the CLI will prompt you to enter your [Groq](https://console.groq.com/) API key (`gsk_...`). You can also set it ahead of time:
   ```bash
   # macOS / Linux
   export GROQ_API_KEY="gsk_..."
   ```
   ```powershell
   # Windows PowerShell
   $env:GROQ_API_KEY="gsk_..."
   ```
2. **Scan & Patch**: CodeVitals scans your `.js` and `.jsx` files, computes a health score, and generates AI-powered fixes via Groq.
3. **View Dashboard**: A local HTTP server starts automatically and opens your report in the browser (`https://codevitals.vercel.app/report?port=<port>`). Keep the terminal open while viewing the dashboard, then press `Ctrl+C` to exit.

---

## Local Development

### Prerequisites

- Node.js (with ES module support)
- A [Groq](https://console.groq.com/) API key (`GROQ_API_KEY`)

### 1. Run the CLI from Source

Install dependencies in `cli/`:

```bash
cd cli
npm install
```

Run the analyzer inside any JavaScript/React project (for example, `test-project/`):

```bash
cd ../test-project
node ../cli/src/cli.js
```

You can also link the CLI globally for local development:

```bash
cd cli
npm link
# Then run `codevitals` in any project directory
```

### 2. Run the Dashboard Locally

Install dependencies and start the Vite dev server in `dashboard/`:

```bash
cd dashboard
npm install
npm run dev
```

Available scripts in `dashboard/`:
- `npm run dev` — Start the Vite development server (default `http://localhost:5173`)
- `npm run build` — Build for production
- `npm run lint` — Run `oxlint`
- `npm run preview` — Preview the production build

> **Note:** By default, `cli/src/cli.js` opens `https://codevitals.vercel.app/report?port=<port>`. To test against your local Vite server instead, swap the commented `dashboardUrl` in `cli/src/cli.js` to `http://localhost:5173/report?port=${port}`.

## Tech Stack

- **CLI (`codevitals-cli`)**: Node.js, `@babel/parser`, `@babel/traverse`, `fast-glob`, `groq-sdk`, `@clack/prompts`, `ora`, `picocolors`, `open`
- **Dashboard (`dashboard`)**: React 19, Vite, React Router, Tailwind CSS v4, Framer Motion, Lucide Icons, `react-diff-viewer-continued`, `lz-string`
