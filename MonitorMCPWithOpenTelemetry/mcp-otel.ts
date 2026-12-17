// Imports OpenTelemetry context, propagation, span kinds, status codes, and tracing APIs.
import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'

// Creates a named tracer instance for this MCP server and defines an allowlist of known MCP client names.
export const tracer = trace.getTracer('blog-mcp-server', '1.0.0')
const KNOWN_CLIENTS = ['claude', 'cursor', 'codex', 'inspector', 'curl']

// Function that maps a raw User-Agent header into a low-cardinality allowlisted client name.
export function normalizeClientName(raw: string | undefined): string {
  // Conditional guard: return 'unknown' if no client header was provided.
  if (!raw) return 'unknown'
  const lower = raw.toLowerCase()
  // Loop: returns the first matching known client substring found in the lowercased header.
  for (const name of KNOWN_CLIENTS) {
    if (lower.includes(name)) return name
  }
  return 'other'
}

// Custom Error subclass that carries a short, fixed errorType code for OpenTelemetry attributes.
export class ToolFailure extends Error {
  errorType: string
  constructor(errorType: string, message: string) {
    super(message)
    this.errorType = errorType
  }
}

// Function that extracts a W3C traceparent context from JSON-RPC params._meta if present,
// enabling distributed tracing across the MCP client and server boundary.
export function extractParentContext(meta: Record<string, unknown> | undefined) {
  // Conditional guard: fall back to the active context if no valid traceparent string exists.
  if (!meta || typeof meta.traceparent !== 'string') {
    return context.active()
  }
  return propagation.extract(context.active(), meta)
}

// Wrapper function around server.registerTool that creates an OpenTelemetry SERVER span per tool call
// and records both isError return values and thrown exceptions as real span errors.
export function registerTracedTool(
  server: any,
  name: string,
  config: any,
  handler: (args: any, extra: any) => Promise<any>,
  onToolStart?: () => void,
) {
  // Registers the tool on the MCP server with an async handler that wraps execution in a span.
  server.registerTool(name, config, async (args: any, extra: any) => {
    // Optionally invokes a startup callback and extracts any parent trace context from _meta.
    onToolStart?.()
    const parentCtx = extractParentContext(extra?._meta)

    // Starts an active SERVER span named "tools/call <tool_name>" with MCP semantic attributes.
    return tracer.startActiveSpan(
      `tools/call ${name}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          'mcp.method.name': 'tools/call',
          'gen_ai.tool.name': name,
          ...(extra?.sessionId ? { 'mcp.session.id': extra.sessionId } : {}),
        },
      },
      parentCtx,
      async (span) => {
        try {
          // Awaits the actual tool handler execution.
          const result = await handler(args, extra)

          // Conditional block: if the tool returned isError: true, mark the span as ERROR,
          // attach the short error.type attribute, and delete the internal _errorType field before returning.
          if (result?.isError) {
            const errorType = typeof result._errorType === 'string' ? result._errorType : 'tool_error'
            span.setAttribute('error.type', errorType)
            span.setStatus({ code: SpanStatusCode.ERROR, message: errorType })
            delete result._errorType
          } else {
            span.setStatus({ code: SpanStatusCode.OK })
          }
          return result
        } catch (err: any) {
          // Catch block: records the exception on the span, assigns a clean error.type,
          // and converts expected ToolFailure errors into MCP isError responses.
          const errorType = err instanceof ToolFailure ? err.errorType : 'internal_error'
          span.recordException(err)
          span.setAttribute('error.type', errorType)
          span.setStatus({ code: SpanStatusCode.ERROR, message: err?.message || errorType })

          if (err instanceof ToolFailure) {
            return {
              isError: true,
              content: [{ type: 'text', text: err.message }],
            }
          }
          throw err
        } finally {
          // Always ends the span regardless of whether the tool succeeded or threw.
          span.end()
        }
      },
    )
  })
}