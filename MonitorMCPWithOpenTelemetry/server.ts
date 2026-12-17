// Loads telemetry.ts first so OpenTelemetry instrumentation is initialized before any other imports.
import './telemetry.ts'

// Imports Node built-ins, MCP SDK classes, OpenTelemetry APIs, Zod for schema validation, and local tracing helpers.
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { SpanKind, SpanStatusCode } from '@opentelemetry/api'
import { z } from 'zod'
import {
  normalizeClientName,
  registerTracedTool,
  ToolFailure,
  tracer,
} from './mcp-otel.ts'

// Related server configuration constants: posts directory path, HTTP port, and an allowlist Set of registered tool names.
const POSTS_DIR = process.env.POSTS_DIR || '/Users/flaviocopes/www/flaviocopes.com/src/posts'
const PORT = Number(process.env.PORT || 3333)
const REGISTERED_TOOLS = new Set(['get_post_meta', 'search_posts', 'count_posts_by_tag'])

// Function that extracts simple key/value frontmatter fields from between --- delimiters in a Markdown file.
function parseFrontmatter(raw: string): Record<string, string> {
  const match = raw.match(/^---\n([\s\S]*?)\n---/)
  // Conditional guard: return an empty object if the file has no frontmatter block.
  if (!match) return {}
  const data: Record<string, string> = {}
  // Loop: splits each frontmatter line on the first colon, skips invalid lines, and strips surrounding quotes.
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':')
    if (idx === -1) continue
    data[line.slice(0, idx).trim()] = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '')
  }
  return data
}

// Async helper function that buffers and parses the incoming HTTP request body as JSON.
async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  // Loop: collects raw stream chunks as they arrive from the HTTP request.
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : undefined
}

// Helper function that taps res.write and res.end so we can inspect the JSON-RPC response body
// written by the MCP SDK without altering what gets sent back to the client.
function captureResponseJson(res: http.ServerResponse) {
  const chunks: Buffer[] = []
  const origWrite = res.write.bind(res)
  const origEnd = res.end.bind(res)

  res.write = ((chunk: any, ...args: any[]) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    return origWrite(chunk, ...args)
  }) as typeof res.write

  res.end = ((chunk: any, ...args: any[]) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    return origEnd(chunk, ...args)
  }) as typeof res.end

  // Returns a function that safely parses the captured response buffer as JSON (or null on failure).
  return () => {
    try {
      const raw = Buffer.concat(chunks).toString('utf8')
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  }
}

// Factory function that creates a new McpServer instance and registers the traced blog tools.
// Accepts an optional onToolStart callback so the HTTP handler can detect whether a tool handler actually ran.
function createBlogMcpServer(onToolStart?: () => void) {
  const server = new McpServer({ name: 'blog-mcp-server', version: '1.0.0' })

  // Registers the get_post_meta tool with OpenTelemetry tracing and Zod input validation for the post slug.
  registerTracedTool(
    server,
    'get_post_meta',
    { description: 'Read frontmatter metadata for a post by slug', inputSchema: { slug: z.string().min(1) } },
    async ({ slug }: { slug: string }) => {
      // Conditional guard: rejects invalid slug characters early with a typed ToolFailure error.
      if (!/^[a-z0-9-]+$/.test(slug)) {
        throw new ToolFailure('invalid_slug', `Invalid slug format: ${slug}`)
      }
      try {
        // Awaits reading the Markdown file from disk and returns its parsed frontmatter as JSON text.
        const raw = await fs.readFile(path.join(POSTS_DIR, `${slug}.md`), 'utf8')
        return { content: [{ type: 'text', text: JSON.stringify({ slug, ...parseFrontmatter(raw) }) }] }
      } catch (err: any) {
        // Conditional catch block: converts missing-file errors (ENOENT) into an MCP isError payload with _errorType.
        if (err?.code === 'ENOENT') {
          return {
            isError: true,
            _errorType: 'not_found',
            content: [{ type: 'text', text: `No post found with slug "${slug}"` }],
          }
        }
        throw err
      }
    },
    onToolStart,
  )

  // Registers the count_posts_by_tag tool with OpenTelemetry tracing and Zod validation for the tag name.
  registerTracedTool(
    server,
    'count_posts_by_tag',
    { description: 'Count posts matching a tag', inputSchema: { tag: z.string().min(1) } },
    async ({ tag }: { tag: string }) => {
      const needle = tag.toLowerCase()
      // Awaits a child span (fs.count_by_tag) wrapping the directory scan so disk I/O latency is measured separately.
      const count = await tracer.startActiveSpan('fs.count_by_tag', async (span) => {
        try {
          // Awaits listing all Markdown files in POSTS_DIR and records the total scanned count on the span.
          const files = (await fs.readdir(POSTS_DIR)).filter((f) => f.endsWith('.md'))
          span.setAttribute('posts.scanned', files.length)
          let total = 0
          // Loop: reads each Markdown file's frontmatter and increments the counter whenever the tag matches.
          for (const file of files) {
            const meta = parseFrontmatter(await fs.readFile(path.join(POSTS_DIR, file), 'utf8'))
            if ((meta.tag || '').toLowerCase().includes(needle)) total++
          }
          // Records the number of matching posts on the span before returning the total.
          span.setAttribute('posts.matched', total)
          return total
        } finally {
          // Always ends the child span regardless of whether the filesystem scan succeeded or threw.
          span.end()
        }
      })
      // Returns the tag and match count serialized as a JSON text payload for the MCP client.
      return { content: [{ type: 'text', text: JSON.stringify({ tag, count }) }] }
    },
    onToolStart,
  )

  // Returns the configured MCP server instance ready to be connected to a transport.
  return server
}

// Creates the Node.js HTTP server that handles incoming Streamable HTTP MCP requests on POST /mcp.
const httpServer = http.createServer(async (req, res) => {
  // Conditional guard: respond with 404 for any route/method other than POST /mcp.
  if (req.method !== 'POST' || req.url !== '/mcp') {
    res.writeHead(404).end('Not Found')
    return
  }

  // Reads the JSON-RPC request body, extracts the method name, normalizes the client header,
  // and prepares response capture plus a flag to track whether a tool handler ran.
  const body = await readJsonBody(req)
  const method = body?.method
  const clientName = normalizeClientName(req.headers['user-agent'])
  const getResponseJson = captureResponseJson(res)
  let toolHandlerRan = false

  // Instantiates the MCP server and stateless Streamable HTTP transport for this request.
  const server = createBlogMcpServer(() => {
    toolHandlerRan = true
  })
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })

  // Awaits connecting the server to the transport and handling the incoming JSON-RPC request.
  await server.connect(transport)
  await transport.handleRequest(req, res, body)

  // Inspects the captured JSON-RPC response to detect SDK-level failures (where HTTP status is still 200 OK).
  const rpcResponse = getResponseJson()
  const rpcFailed = Boolean(rpcResponse?.result?.isError || rpcResponse?.error)

  // Conditional block: if a tools/call failed at the SDK layer before any tool handler executed,
  // emits a SERVER error span distinguishing invalid_arguments (registered tool) from unknown_tool.
  if (method === 'tools/call' && !toolHandlerRan && rpcFailed) {
    const requestedTool = body?.params?.name
    const isRegistered =
      typeof requestedTool === 'string' && REGISTERED_TOOLS.has(requestedTool)
    const errorType = isRegistered ? 'invalid_arguments' : 'unknown_tool'
    const spanName = isRegistered ? `tools/call ${requestedTool}` : 'tools/call'

    // Creates and immediately closes the error span with low-cardinality attributes (omitting unknown tool names).
    const errSpan = tracer.startSpan(spanName, {
      kind: SpanKind.SERVER,
      attributes: {
        'mcp.method.name': 'tools/call',
        'mcp.client.name': clientName,
        ...(isRegistered ? { 'gen_ai.tool.name': requestedTool } : {}),
        'error.type': errorType,
      },
    })
    errSpan.setStatus({ code: SpanStatusCode.ERROR, message: errorType })
    errSpan.end()
  }
})

// Starts listening on the configured PORT and logs the MCP endpoint URL.
httpServer.listen(PORT, () => {
  console.log(`blog-mcp-server listening on http://127.0.0.1:${PORT}/mcp`)
})