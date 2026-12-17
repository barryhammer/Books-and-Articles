// Viewport dimension constants defining the real browser window size (1440x900).
const WIDTH = 1440
const HEIGHT = 900
export const viewport = { width: WIDTH, height: HEIGHT }

// Function that validates a normalized 0–999 coordinate integer and scales it to real viewport pixels.
function coordinate(value, size) {
  if (!Number.isInteger(value) || value < 0 || value > 999) throw new Error('Invalid coordinate')
  return Math.floor((value / 1000) * size)
}

// Function that ensures a URL uses http/https, has no embedded credentials,
// and belongs to the allowed origins Set.
export function allowedURL(value, origins) {
  const url = new URL(value)
  // Conditional guard: throws if protocol, credentials, or origin violate the browsing boundary.
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    !origins.has(url.origin)
  ) {
    throw new Error(`URL outside the allowed origins: ${url.origin}`)
  }
  return url.href
}

// Async function that intercepts all navigation requests in the browser context,
// allowing only GET requests to allowed origins and checking every redirect hop manually.
export async function restrictContext(context, origins) {
  const blocked = []

  // Registers a Playwright route interceptor matching all URLs.
  await context.route('**/*', async (route) => {
    const request = route.request()
    // Conditional guard: let non-navigation subresources (images, scripts, CSS) continue normally.
    if (!request.isNavigationRequest()) return route.continue()

    try {
      // Conditional guard: restricts document navigation strictly to GET requests.
      if (request.method() !== 'GET') throw new Error('This browsing demo allows only GET navigation')
      let url = allowedURL(request.url(), origins)

      // Loop: manually follows up to 5 HTTP redirects, verifying each destination origin before fetching.
      for (let redirects = 0; redirects <= 5; redirects++) {
        const response = await route.fetch({ url, maxRedirects: 0, timeout: 10_000 })
        const location = response.headers().location

        // Conditional block: if the response is a redirect with a Location header, validate and follow it.
        if ([301, 302, 303, 307, 308].includes(response.status()) && location) {
          url = allowedURL(new URL(location, url).href, origins)
          await response.dispose()
          continue
        }

        // Fulfills the browser request with the final allowed response and frees response resources.
        await route.fulfill({ response })
        await response.dispose()
        return
      }
      throw new Error('Too many redirects')
    } catch (error) {
      // Catch block: records the block reason and aborts the navigation request.
      blocked.push(error.message)
      await route.abort('blockedbyclient')
    }
  })

  return blocked
}

// Async function that executes a single UI action requested by Gemini on the Playwright page.
export async function runAction(page, name, args, origins, ask) {
  // Helper lambdas converting normalized x/y arguments into pixel coordinates on demand.
  const x = () => coordinate(args.x, WIDTH)
  const y = () => coordinate(args.y, HEIGHT)

  // Map of standard left-click action names to their Playwright clickCount values.
  const clicks = { click: 1, double_click: 2, triple_click: 3 }
  if (Object.hasOwn(clicks, name)) {
    return page.mouse.click(x(), y(), { clickCount: clicks[name] })
  }

  // Conditional block: handles middle-click and right-click mouse actions.
  if (name === 'middle_click' || name === 'right_click') {
    return page.mouse.click(x(), y(), { button: name === 'middle_click' ? 'middle' : 'right' })
  }

  // Conditional block: moves the mouse and optionally presses or releases the mouse button.
  if (['move', 'mouse_down', 'mouse_up'].includes(name)) {
    await page.mouse.move(x(), y())
    if (name === 'mouse_down') await page.mouse.down()
    if (name === 'mouse_up') await page.mouse.up()
    return
  }

  // Conditional block: inserts text into the currently focused field and optionally presses Enter.
  if (name === 'type') {
    if (typeof args.text !== 'string') throw new Error('Text must be a string')
    await page.keyboard.insertText(args.text)
    if (args.press_enter) await page.keyboard.press('Enter')
    return
  }

  // Conditional block: validates scroll distance/direction and scrolls the mouse wheel at (x, y).
  if (name === 'scroll') {
    const amount = args.magnitude_in_pixels ?? 300
    if (!Number.isInteger(amount) || amount < 0 || amount > 999) {
      throw new Error('Invalid scroll distance')
    }
    const directions = {
      up: [0, -amount],
      down: [0, amount],
      left: [-amount, 0],
      right: [amount, 0],
    }
    if (!Object.hasOwn(directions, args.direction)) throw new Error('Invalid scroll direction')
    await page.mouse.move(x(), y())
    await page.mouse.wheel(...directions[args.direction])
    return
  }

  // Conditional block: handles direct URL navigation (checked against allowedURL) and browser history actions.
  if (name === 'navigate') return page.goto(allowedURL(args.url, origins))
  if (name === 'go_back') return page.goBack()
  if (name === 'go_forward') return page.goForward()

  // Conditional block: pauses execution for 0–10 seconds when the model asks to wait.
  if (name === 'wait') {
    const seconds = args.seconds ?? 1
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 10) {
      throw new Error('Wait must be 0–10 seconds')
    }
    return page.waitForTimeout(seconds * 1000)
  }

  // Conditional block: no-op for explicit screenshot requests (a screenshot is always returned after each action),
  // plus single keyboard press, key down, and key up handlers.
  if (name === 'take_screenshot') return
  if (name === 'press_key') return page.keyboard.press(args.key)
  if (name === 'key_down') return page.keyboard.down(args.key)
  if (name === 'key_up') return page.keyboard.up(args.key)

  // Conditional block: validates a list of key names and presses them together as a keyboard shortcut.
  if (name === 'hotkey') {
    if (!Array.isArray(args.keys) || !args.keys.length || !args.keys.every((key) => typeof key === 'string')) {
      throw new Error('Hotkey requires a list of key names')
    }
    return page.keyboard.press(args.keys.join('+'))
  }

  // Conditional block: moves to the start point, holds the mouse down, drags to the end point, and always releases.
  if (name === 'drag_and_drop') {
    await page.mouse.move(coordinate(args.start_x, WIDTH), coordinate(args.start_y, HEIGHT))
    await page.mouse.down()
    try {
      await page.mouse.move(coordinate(args.end_x, WIDTH), coordinate(args.end_y, HEIGHT), { steps: 10 })
    } finally {
      await page.mouse.up()
    }
    return
  }

  // Conditional block: pauses the agent and asks the human user in the terminal whether to continue.
  if (name === 'yield_to_user') {
    if (!(await ask(`The agent needs help: ${String(args.reason)}. Continue after reviewing the browser?`))) {
      throw new Error('User ended the run')
    }
    return
  }

  // Fallback error if Gemini emits an action name this executor does not support.
  throw new Error(`Unsupported action: ${name}`)
}

// Async wrapper that checks safety decisions, runs the action, waits for navigation,
// verifies allowed origins, and always returns a function_result with the URL and a fresh PNG screenshot.
export async function executeCall(page, call, origins, blocked, ask) {
  const args = call.arguments ?? {}
  const extra = {}
  const previousBlocks = blocked.length

  try {
    // Conditional block: enforces Gemini's safety_decision, prompting the user on require_confirmation.
    const decision = args.safety_decision?.decision
    if (decision === 'require_confirmation') {
      if (!(await ask(args.safety_decision.explanation ?? call.name))) {
        throw new Error('Action denied by user')
      }
      extra.safety_acknowledgement = true
    } else if (decision && !['allowed', 'regular'].includes(decision)) {
      throw new Error(`Safety decision blocks this action: ${decision}`)
    }

    // Awaits running the action and waits briefly for the DOM to load, ignoring timeout errors on static clicks.
    await runAction(page, call.name, args, origins, ask)
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {})

    // Checks if any navigation was blocked during the action and confirms the current page URL is still allowed.
    if (blocked.length > previousBlocks) throw new Error(blocked.at(-1))
    allowedURL(page.url(), origins)
  } catch (error) {
    // Catch block: attaches the error message to the result payload and sets halt=true if the user aborted.
    extra.error = error.message
    if (error.message === 'User ended the run') extra.halt = true
  }

  // Takes a fresh PNG screenshot and returns the structured function_result payload expected by Gemini.
  const screenshot = await page.screenshot({ type: 'png' })
  return {
    type: 'function_result',
    name: call.name,
    call_id: call.id,
    result: [
      { type: 'text', text: JSON.stringify({ url: page.url(), ...extra }) },
      { type: 'image', data: screenshot.toString('base64'), mime_type: 'image/png' },
    ],
  }
}