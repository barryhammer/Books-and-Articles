// Imports the OpenTelemetry Node SDK, OTLP HTTP exporter, resource builder,
// and standard semantic attribute name for the service.
import { NodeSDK } from '@opentelemetry/sdk-node'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions'

// Initializes the OpenTelemetry SDK with a service name resource attribute
// and an HTTP trace exporter defaulting to a local Jaeger/OTLP endpoint.
const sdk = new NodeSDK({
  resource: resourceFromAttributes({
    [ATTR_SERVICE_NAME]: 'blog-mcp-server',
  }),
  traceExporter: new OTLPTraceExporter({
    url: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || 'http://localhost:4318/v1/traces',
  }),
})

// Starts the OpenTelemetry SDK so spans begin collecting and exporting immediately.
sdk.start()

// Shutdown handler function that flushes any pending traces before terminating the process cleanly.
const shutdown = () => {
  sdk.shutdown().finally(() => process.exit(0))
}

// Registers the shutdown handler on interrupt (Ctrl+C) and termination signals.
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)