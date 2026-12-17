docker run -d --name mcp-observability-jaeger \
  -p 16686:16686 -p 4318:4318 \
  jaegertracing/jaeger:2.5.0