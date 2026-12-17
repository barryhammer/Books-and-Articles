// Imports terminal readline, Playwright Chromium, the Google GenAI SDK, and our local executor helpers.
import readline from 'node:readline/promises'
import { chromium } from 'playwright'
import { GoogleGenAI } from '@google/genai'
import { executeCall, restrictContext, viewport } from './executor.js'

// Related configuration constants: Gemini client with a 60s timeout, model ID, allowed origins Set,
// and tool definitions (browser computer_use with prompt injection detection + custom yield_to_user tool).
const ai = new GoogleGenAI({ httpOptions: { timeout: 60_000 } })
const model = 'gemini-3.8-flash'
const origins = new Set(['https://ai.google.dev', 'https://aistudio.google.com'])
const tools = [
  { type: 'computer_use', environment: 'browser', enable_prompt_injection_detection: true },
  {
    type: 'function',
    name: 'yield_to_user',
    description: 'Ask the user to review the browser when blocked or uncertain.',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string' } },
      required: ['reason'],
    },
  },
]

// Async helper function that prompts the user for a y/n confirmation in the terminal.
async function ask(explanation) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(`${explanation} (y/n) `)).trim().toLowerCase() === 'y'
  } finally {
    rl.close()
  }
}

// Async verification function that independently checks whether the browser reached an allowed pricing page
// with a visible "pricing" heading (rather than blindly trusting the model's final text answer).
async function onPricingPage(page) {
  const url = new URL(page.url())
  return (
    origins.has(url.origin) &&
    /\/pricing\/?$/.test(url.pathname) &&
    (await page.getByRole('heading', { name: /pricing/i }).first().isVisible())
  )
}

// Launches a visible (headed) Chromium instance and wraps the entire run in try/finally to ensure cleanup.
const browser = await chromium.launch({ headless: false })
try {
  // Creates an isolated browser context with service workers and downloads disabled,
  // applies the origin allowlist, closes any popup tabs, and sets action/navigation timeouts.
  const context = await browser.newContext({ viewport, serviceWorkers: 'block', acceptDownloads: false })
  const blocked = await restrictContext(context, origins)
  const page = await context.newPage()
  context.on('page', (popup) => {
    if (popup !== page) void popup.close()
  })
  page.setDefaultTimeout(5000)
  page.setDefaultNavigationTimeout(10_000)

  // Navigates to the starting docs page and sends the initial goal + screenshot to Gemini.
  await page.goto('https://ai.google.dev/gemini-api/docs')
  let interaction = await ai.interactions.create({
    model,
    tools,
    input: [
      {
        type: 'text',
        text: 'Open the Gemini API pricing page in this tab. Stay on ai.google.dev or aistudio.google.com. Ask for help if blocked.',
      },
      { type: 'image', data: (await page.screenshot()).toString('base64'), mime_type: 'image/png' },
    ],
  })

  // Main agent loop allowing up to 10 turns of model responses.
  let completed = false
  for (let turn = 1; turn <= 10; turn++) {
    // Extracts all function_call steps from the model's response.
    const calls = (interaction.steps ?? []).filter((step) => step.type === 'function_call')

    // Conditional guard: if Gemini returned text only (no tool calls), verify the goal and exit the loop.
    if (!calls.length) {
      completed = await onPricingPage(page)
      break
    }

    // Inner loop: executes each requested action in order, logs the intent, and stops immediately if user halts.
    const results = []
    for (const call of calls) {
      console.log(`Turn ${turn}: ${call.name}`, call.arguments?.intent ?? '')
      const result = await executeCall(page, call, origins, blocked, ask)
      results.push(result)
      if (JSON.parse(result.result[0].text).halt) throw new Error('User ended the run')
    }

    // Re-verifies the goal after running the batch; stops early if completed or at the 10-turn limit.
    completed = await onPricingPage(page)
    if (completed || turn === 10) break

    // Sends the batch of function_result payloads (URL + fresh screenshots) back to continue the interaction.
    interaction = await ai.interactions.create({
      model,
      tools,
      previous_interaction_id: interaction.id,
      input: results,
    })
  }

  // Logs the final verification result and sets a non-zero exit code if the goal was not met.
  console.log(completed ? 'Verified: pricing page is open' : 'Stopped without opening the pricing page')
  if (!completed) process.exitCode = 1
} finally {
  // Always closes the browser process when the run finishes or errors out.
  await browser.close()
}