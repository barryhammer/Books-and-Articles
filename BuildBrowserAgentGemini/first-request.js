// Imports the Google GenAI SDK to communicate with the Gemini API.
import { GoogleGenAI } from '@google/genai'

// Initializes the Gemini client (reads GEMINI_API_KEY from environment variables).
const ai = new GoogleGenAI()

// Awaits a single test interaction with the computer_use tool enabled in browser mode
// (no screenshot attached yet, just verifying the API call and action format).
const interaction = await ai.interactions.create({
  model: 'gemini-3.8-flash',
  input: "Search for 'Gemini API' on Google.",
  tools: [{ type: 'computer_use', environment: 'browser' }],
})

// Prints the returned action steps as formatted JSON to inspect the coordinate/intent structure.
console.log(JSON.stringify(interaction.steps, null, 2))