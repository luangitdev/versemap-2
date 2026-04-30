// OpenAI client
export async function invokeGemini({ prompt, model, temperature = 0.2, maxOutputTokens = 16000 }) {
  const apiKey = import.meta.env.VITE_GEMINI_API_KEY;
  if (!apiKey) throw new Error('VITE_GEMINI_API_KEY not set');

  const modelId = model || import.meta.env.VITE_GEMINI_MODEL || 'gpt-4o-mini';

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: 'user', content: prompt }],
      temperature,
      max_tokens: maxOutputTokens,
      response_format: { type: 'json_object' },
    }),
  });

  const data = await res.json();

  if (!res.ok) throw new Error(data?.error?.message || JSON.stringify(data));

  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('Resposta vazia do modelo');

  try { return JSON.parse(content); } catch (e) { return content; }
}

export default { invokeGemini };
