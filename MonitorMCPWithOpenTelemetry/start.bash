mkdir mcp-observability-demo
cd mcp-observability-demo
npm init -y
npm pkg set type=module
npm install @modelcontextprotocol/sdk zod \
  @opentelemetry/sdk-node @opentelemetry/api \
  @opentelemetry/exporter-trace-otlp-http \
  @opentelemetry/resources @opentelemetry/semantic-conventions