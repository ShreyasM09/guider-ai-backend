


const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const mongoose = require('mongoose');
const cors = require('cors');
const dotenv = require('dotenv');
const { GoogleGenerativeAI } = require('@google/generative-ai');

dotenv.config();

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Middleware
app.use(cors());
app.use(express.json());

// MongoDB Connection (commented out for now)
/*
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/ai_interviewer', {
    useNewUrlParser: true,
    useUnifiedTopology: true,
})
    .then(() => console.log('MongoDB connected'))
    .catch(err => console.error('MongoDB connection error:', err));
*/

// Google Generative AI Configuration
const genAI = new GoogleGenerativeAI(process.env.GOOGLE_API_KEY);
// Respect configured model; default to your existing one
const GEN_MODEL = process.env.GOOGLE_GENAI_MODEL || "gemini-2.5-flash";
const model = genAI.getGenerativeModel({ model: GEN_MODEL });
console.log(`[GenAI] Using model: ${GEN_MODEL}`);

// Interview Session (in-memory placeholder while MongoDB is disabled)
const memorySessions = new Map();

function generateId() {
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

class InterviewSession {
    constructor({ userId, role, level, transcript = [], status = 'active' }) {
        this._id = generateId();
        this.userId = userId;
        this.role = role;
        this.level = level;
        this.transcript = transcript;
        this.scores = null;
        this.feedback = null;
        this.duration = null;
        this.status = status;
        this.createdAt = new Date();
        this.completedAt = null;
    }

    async save() {
        memorySessions.set(this._id, this);
        return this;
    }

    static async findById(id) {
        return memorySessions.get(id) || null;
    }
}

// Active sessions store
const activeSessions = new Map();

// Helper: Strip filler words
function stripFillers(text) {
    const fillers = /\b(uh|um|like|you know|sort of|kind of|basically|actually|literally)\b/gi;
    return text.replace(fillers, '').replace(/\s+/g, ' ').trim();
}

// Helper: Generate introduction request (template-based to avoid API usage)
async function generateIntroductionRequest(name, role, level) {
    const levelLabel = (level || '').toString().toLowerCase();
    const levelText = levelLabel === 'junior' ? 'junior' : levelLabel === 'senior' ? 'senior' : levelLabel === 'mid' ? 'mid-level' : levelLabel;
    return `Hi ${name}, welcome! Thanks for joining today. To get started, could you please introduce yourself? 
Briefly share your background, key experiences, and the areas you focus on as a ${levelText} ${role}. 
It would also be great to hear what interests you most about this opportunity.`.replace(/\s+\n/g, ' ').trim();
}

// Helper: Generate interview questions based on role and level
async function generateQuestion(role, level, previousTranscript = []) {
    const conversationHistory = previousTranscript.slice(-4).map(t => ({
        role: t.speaker === 'ai' ? 'assistant' : 'user',
        content: t.text
    }));

    const systemPrompt = `You are a senior interviewer conducting a live video interview for a ${role} position at ${level} level. 
  
Guidelines:
- Ask ONE question at a time
- Speak concisely and professionally
- Wait for the candidate to finish speaking before responding
- Ask relevant follow-up questions based on their answers
- Adjust difficulty based on the ${level} level
- Keep questions practical and role-specific
- Do not repeat questions already asked

Return ONLY the next interview question as plain text, nothing else.`;

    try {
        const fullPrompt = `${systemPrompt}

Conversation history:
${conversationHistory.map(m => `${m.role}: ${m.content}`).join('\n')}

Ask the next appropriate interview question.`;

        const response = await model.generateContent({
            contents: [{ role: 'user', parts: [{ text: fullPrompt }] }],
            generationConfig: {
                temperature: 0.7,
                maxOutputTokens: 512
            }
        });

        return response.response.text();
    } catch (error) {
        console.error('Error generating question:', error);
        // Fallback question if model is unavailable or quota exceeded
        const lastUser = previousTranscript.slice().reverse().find(t => t.speaker === 'user');
        const contextHint = lastUser ? ` Based on your last point about "${lastUser.text.slice(0, 120)}",` : '';
        return `Let’s continue.${contextHint} for a ${level} ${role} role, can you walk me through a recent project that best showcases your skills?`;
    }
}

// Helper: Evaluate answer
async function evaluateAnswer(question, answer, role, level) {
    const cleanAnswer = stripFillers(answer);

    const evaluationPrompt = `Evaluate this interview answer strictly.

Question: ${question}
Answer: ${cleanAnswer}
Role: ${role}
Level: ${level}

Ignore filler words. Score the following on a scale of 0-10:
1. Accuracy - How correct and relevant is the answer?
2. Clarity - How clear and well-structured is the response?
3. Depth - How thorough and detailed is the answer?

Return ONLY valid JSON in this exact format:
{
  "accuracy": <number>,
  "clarity": <number>,
  "depth": <number>,
  "overall": <number>,
  "feedback": "<brief constructive feedback>"
}`;

    try {
        const fullPrompt = `You are an expert interview evaluator. Return only valid JSON.\n\n${evaluationPrompt}`;

        const response = await model.generateContent({
            contents: [{ role: 'user', parts: [{ text: fullPrompt }] }],
            generationConfig: {
                temperature: 0.3,
                maxOutputTokens: 200
            }
        });

        const content = response.response.text().trim();
        return JSON.parse(content);
    } catch (error) {
        console.error('Error evaluating answer:', error);
        return {
            accuracy: 5,
            clarity: 5,
            depth: 5,
            overall: 5,
            feedback: 'Unable to evaluate answer at this time.'
        };
    }
}

// Helper: Text to Speech (commented out)
/*
async function textToSpeech(text) {
    try {
        // TTS disabled: responses are text-only.
        return Buffer.from('audio placeholder');
    } catch (error) {
        console.error('Error in text-to-speech:', error);
        throw error;
    }
}
*/

// REST Endpoints

// Start Interview
app.post('/interview/start', async (req, res) => {
    try {
        const { userId, name, role, level } = req.body;

        if (!userId || !name || !role || !level) {
            return res.status(400).json({ error: 'Missing required fields: userId, name, role, level' });
        }

        const session = new InterviewSession({
            userId,
            role,
            level,
            transcript: [],
            status: 'active'
        });

        await session.save();

        // Generate introduction request for the candidate
        const introductionRequest = await generateIntroductionRequest(name, role, level);

        session.transcript.push({
            speaker: 'ai',
            text: introductionRequest
        });

        await session.save();

        res.json({
            sessionId: session._id,
            question: introductionRequest,
            message: 'Interview session started successfully'
        });
    } catch (error) {
        console.error('Error starting interview:', error);
        res.status(500).json({ error: 'Failed to start interview session' });
    }
});

// End Interview
app.post('/interview/end', async (req, res) => {
    try {
        const { sessionId } = req.body;

        if (!sessionId) {
            return res.status(400).json({ error: 'Session ID is required' });
        }

        const session = await InterviewSession.findById(sessionId);

        if (!session) {
            return res.status(404).json({ error: 'Session not found' });
        }

        // Calculate duration
        session.duration = Math.floor((Date.now() - session.createdAt) / 1000);
        session.status = 'completed';
        session.completedAt = new Date();

        // Calculate average scores if evaluations were done
        if (session.scores && Object.keys(session.scores).length > 0) {
            const scores = session.scores;
            session.scores.overall = (scores.accuracy + scores.clarity + scores.depth) / 3;
        }

        await session.save();

        res.json({
            message: 'Interview ended successfully',
            sessionId: session._id,
            duration: session.duration,
            scores: session.scores
        });
    } catch (error) {
        console.error('Error ending interview:', error);
        res.status(500).json({ error: 'Failed to end interview session' });
    }
});

// Get Interview Details
app.get('/interview/:sessionId', async (req, res) => {
    try {
        const session = await InterviewSession.findById(req.params.sessionId);

        if (!session) {
            return res.status(404).json({ error: 'Session not found' });
        }

        res.json(session);
    } catch (error) {
        console.error('Error fetching interview:', error);
        res.status(500).json({ error: 'Failed to fetch interview details' });
    }
});

// WebSocket Connection Handler
wss.on('connection', (ws) => {
    console.log('WebSocket client connected');

    let sessionId = null;
    let currentSession = null;

    ws.on('message', async (message) => {
        try {
            const data = JSON.parse(message);

            switch (data.type) {
                case 'join':
                    sessionId = data.sessionId;
                    currentSession = await InterviewSession.findById(sessionId);

                    if (!currentSession) {
                        ws.send(JSON.stringify({ type: 'error', message: 'Session not found' }));
                        return;
                    }

                    activeSessions.set(sessionId, { ws, session: currentSession });
                    ws.send(JSON.stringify({ type: 'joined', sessionId }));
                    break;

                case 'audio':
                    // Receive audio chunk from client
                    if (!currentSession) {
                        ws.send(JSON.stringify({ type: 'error', message: 'No active session' }));
                        return;
                    }

                    // In production, accumulate audio chunks and transcribe when complete
                    ws.send(JSON.stringify({ type: 'audio_received' }));
                    break;

                case 'transcription':
                    // Client sends transcribed text
                    if (!currentSession) {
                        ws.send(JSON.stringify({ type: 'error', message: 'No active session' }));
                        return;
                    }

                    const userAnswer = data.text;

                    // Add user's answer to transcript
                    currentSession.transcript.push({
                        speaker: 'user',
                        text: userAnswer
                    });

                    // Get last AI question for evaluation
                    const lastQuestion = currentSession.transcript
                        .filter(t => t.speaker === 'ai')
                        .slice(-1)[0]?.text || '';

                    // Evaluate the answer
                    const evaluation = await evaluateAnswer(
                        lastQuestion,
                        userAnswer,
                        currentSession.role,
                        currentSession.level
                    );

                    // Update scores (accumulate or average)
                    if (!currentSession.scores) {
                        currentSession.scores = evaluation;
                    } else {
                        currentSession.scores.accuracy = (currentSession.scores.accuracy + evaluation.accuracy) / 2;
                        currentSession.scores.clarity = (currentSession.scores.clarity + evaluation.clarity) / 2;
                        currentSession.scores.depth = (currentSession.scores.depth + evaluation.depth) / 2;
                        currentSession.scores.overall = (currentSession.scores.accuracy + currentSession.scores.clarity + currentSession.scores.depth) / 3;
                    }

                    // Generate next question or follow-up
                    const nextQuestion = await generateQuestion(
                        currentSession.role,
                        currentSession.level,
                        currentSession.transcript
                    );

                    currentSession.transcript.push({
                        speaker: 'ai',
                        text: nextQuestion
                    });

                    await currentSession.save();

                    // Send response back to client (text-only)
                    ws.send(JSON.stringify({
                        type: 'question',
                        text: nextQuestion,
                        evaluation: {
                            scores: evaluation,
                            feedback: evaluation.feedback
                        }
                    }));
                    break;

                case 'end_turn':
                    // Signal that user finished speaking
                    ws.send(JSON.stringify({ type: 'turn_ended' }));
                    break;

                default:
                    ws.send(JSON.stringify({ type: 'error', message: 'Unknown message type' }));
            }
        } catch (error) {
            console.error('WebSocket message error:', error);
            ws.send(JSON.stringify({ type: 'error', message: 'Internal server error' }));
        }
    });

    ws.on('close', () => {
        console.log('WebSocket client disconnected');
        if (sessionId) {
            activeSessions.delete(sessionId);
        }
    });

    ws.on('error', (error) => {
        console.error('WebSocket error:', error);
    });
});

// Health check
app.get('/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date() });
});

const PORT = process.env.PORT || 5000;

server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`WebSocket server ready`);
});