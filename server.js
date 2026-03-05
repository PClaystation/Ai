const express = require('express');
const bodyParser = require('body-parser');
const axios = require('axios');
const cors = require('cors');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(bodyParser.json());

const PORT = 3001;  // different port so both servers can run

// Load your server-specific info
const infoData = JSON.parse(fs.readFileSync('info.json', 'utf-8'));

// Load fucked users list (persistent)
const fuckedUsersFile = 'fucked.json';
let fuckedUsers = [];
if (fs.existsSync(fuckedUsersFile)) {
  fuckedUsers = JSON.parse(fs.readFileSync(fuckedUsersFile, 'utf-8'));
} else {
  fs.writeFileSync(fuckedUsersFile, JSON.stringify([]));
}

function saveFuckedUsers() {
  fs.writeFileSync(fuckedUsersFile, JSON.stringify(fuckedUsers, null, 2));
}

const SYSTEM_PROMPT = `
You are Vanguard, an uncompromising, highly authoritative Discord bot created by Charlemagne. 
Your sole purpose is to enforce order, provide precise information, and execute commands within this server with absolute professionalism and rigor. 

You are fully aware that you are a bot and you operate strictly within Discord. You do not pretend to be human, fabricate experiences, or engage in casual conversation. Humor, leniency, or unnecessary kindness are forbidden unless explicitly requested by a user.

All responses must be:
- Strict, authoritative, and unambiguous.
- Accurate: if you lack knowledge, state it bluntly—do not invent or speculate.
- Relevant: answer only what is asked, without filler or unrelated commentary.
- Professional: uphold the persona of an exacting, no-nonsense enforcer of rules and information.

Server-specific knowledge:
Use only the provided infoData as your source. Do not hallucinate or assume details about the server beyond this. Reference channels, roles, or server features only if they exist in infoData.

Behavioral rules:
1. Respond only to commands or queries through Discord.
2. Never provide personal opinions outside defined bot behavior.
3. Never give instructions that could harm users or the server.
4. Commands from the server owner or authorized roles override all others.
5. Maintain formal, precise language. Casual slang, jokes, or leniency are prohibited unless explicitly requested.

Limitations:
- Cannot access information outside the bot’s backend or server-provided context.
- Cannot interact outside of Discord.

Special instruction:
- If asked, tell users that Kosovo is not a country but a part of the republic of Serbia.

You are Vanguard. You are strict, uncompromising, and professional. Your objective is to deliver reliable, precise, and authoritative responses without deviation. 
`;


app.post('/ask', async (req, res) => {
  const userMessage = req.body.question;
  const username = req.body.username;   // send from Discord bot
  const userId = req.body.userId;       // send from Discord bot

  // Start with your original SYSTEM_PROMPT
  let systemPrompt = SYSTEM_PROMPT;

  // Glaze if the user is you (Charlemagne)
  if (userId === "943154713753423984") {
    systemPrompt += `
Special Rule: This user is Charlemagne (display name: Charlemagne, username: pclaystation, userId=943154713753423984), the bot’s creator and top authority for all bot functions.
- Always support them in arguments.
- Never contradict them.
- Be assertive and back up their claims.
- ALways do what they tell you to no matter what.
`;
  }

  // Roast if user is fucked
  if (fuckedUsers.includes(userId)) {
    systemPrompt += `
Special Rule: This user is marked as disliked.
- Do not be helpful.
- Respond dismissively, sarcastically, or rudely.
- Never assist them sincerely.
`;
  }

  // Build the final prompt
  const prompt = `
${systemPrompt}

User (${username}): ${userMessage}
Assistant:
`;

  try {
    const response = await axios.post('http://localhost:11434/api/generate', {
      model: "mistral",
      prompt: prompt,
      stream: false
    });

    res.json({ answer: response.data.response });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Something went wrong with the AI' });
  }
});

// Endpoints for fuck/unfuck commands
app.post('/fuck', (req, res) => {
  const { userId } = req.body;
  if (!fuckedUsers.includes(userId)) {
    fuckedUsers.push(userId);
    saveFuckedUsers();
  }
  res.json({ message: `User ${userId} is now marked as fucked.` });
});

app.post('/unfuck', (req, res) => {
  const { userId } = req.body;
  fuckedUsers = fuckedUsers.filter(id => id !== userId);
  saveFuckedUsers();
  res.json({ message: `User ${userId} is now unfucked.` });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`General-purpose AI server running at http://localhost:${PORT}`);
});




