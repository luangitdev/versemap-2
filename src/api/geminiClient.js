// Server-side LLM proxy client.
// IMPORTANT: no API key lives in the browser bundle. All LLM calls go through /api/llm/invoke.
export async function invokeGemini({ prompt, model, temperature = 0.2, maxOutputTokens = 16000 }) {
  const res = await fetch('/api/llm/invoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt,
      model: model || undefined,
      temperature,
      maxOutputTokens,
    }),
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) throw new Error(data?.error?.message || JSON.stringify(data));

  // The server proxy returns the raw provider response. Normalize both Gemini and OpenAI shapes.
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text
    || data?.choices?.[0]?.message?.content
    || '';
  if (!text) throw new Error('Resposta vazia do modelo');

  try { return JSON.parse(text); } catch (e) { return text; }
}

export default { invokeGemini };
