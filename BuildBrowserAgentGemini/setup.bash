mkdir gemini-browser-agent
cd gemini-browser-agent
npm init -y
npm pkg set type=module
npm install @google/genai playwright
npx playwright install chromium