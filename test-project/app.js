import express from 'express';

const app = express();

// Secret leak
const apiKey = "AIzaSyBwK2F8_abcdefghijklmnopqrstuvwxyz";

// Missing Auth on protected route
app.get('/api/protected/data', (req, res) => {
  res.json({ secret: 'data' });
});

app.get('/admin/users', (req, res) => {
  res.json({ users: [] });
});

// Dead code
export function calculateUnusedMetric(a, b) {
  console.log('Calculating...');
  return a * b;
}

export function unusedHelper() {
  return "I am never used";
}

// Dead code (arrow function)
const deadArrow = () => {
    console.log("Dead");
}

// AI Token Cost Advisories (no score deduction)
export async function summarizeUserRecords(openai, records) {
  const summaries = [];
  for (const record of records) {
    const response = await openai.chat.completions.create({
      model: 'gpt-4o',
      messages: [
        { role: 'user', content: `Summarize this record: ${JSON.stringify(record)}` }
      ]
    });
    summaries.push(response.choices[0].message.content);
  }
  return summaries;
}

// Already cost-optimized AI call (should not trigger token advisories)
export async function classifyTitle(openai, title) {
  return openai.chat.completions.create({
    model: 'gpt-4o-mini',
    max_tokens: 60,
    messages: [{ role: 'user', content: title.slice(0, 200) }]
  });
}

app.listen(3000, () => {
  console.log("Server running");
});
