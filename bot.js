import { Client, GatewayIntentBits, REST, Routes } from 'discord.js';
import { joinVoiceChannel, createAudioPlayer, createAudioResource, AudioPlayerStatus, VoiceConnectionStatus, EndBehaviorType } from '@discordjs/voice';
import OpenAI from 'openai';
import fetch from 'node-fetch';
import fs from 'fs';
import path from 'path';
import { tmpdir } from 'os';

const DISCORD_TOKEN = process.env.DISCORD_BOT_TOKEN;
const APPLICATION_ID = process.env.DISCORD_APPLICATION_ID;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const BASE44_API_URL = process.env.BASE44_API_URL;
const BASE44_SERVICE_KEY = process.env.BASE44_SERVICE_ROLE_KEY;

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
const activeVoiceConnections = new Map();

const jokes = [
    "Why don't scientists trust atoms? Because they make up everything!",
    "What do you call a bear with no teeth? A gummy bear!",
    "Why did the scarecrow win an award? He was outstanding in his field!",
    "What do you call a fake noodle? An impasta!",
    "Why don't eggs tell jokes? They'd crack each other up!"
];

async function logActivity(data) {
    try {
        await fetch(`${BASE44_API_URL}/api/entities/BotActivity`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${BASE44_SERVICE_KEY}`
            },
            body: JSON.stringify(data)
        });
    } catch (error) {
        console.error('Failed to log activity:', error);
    }
}

async function checkUserAccess(discordUserId) {
    try {
        const response = await fetch(`${BASE44_API_URL}/api/entities/User?filter=${encodeURIComponent(JSON.stringify({ discord_user_id: discordUserId }))}`, {
            headers: {
                'Authorization': `Bearer ${BASE44_SERVICE_KEY}`
            }
        });
        
        const users = await response.json();
        
        if (users.length > 0) {
            const user = users[0];
            if (user.has_free_access === true) {
                console.log('User has free access:', discordUserId);
                return true;
            }
        }
        
        const subResponse = await fetch(`${BASE44_API_URL}/api/entities/Subscription?filter=${encodeURIComponent(JSON.stringify({ discord_user_id: discordUserId }))}`, {
            headers: {
                'Authorization': `Bearer ${BASE44_SERVICE_KEY}`
            }
        });
        
        const subscriptions = await subResponse.json();
        
        if (subscriptions.length > 0) {
            const sub = subscriptions[0];
            const hasAccess = sub.status === 'active' || sub.status === 'trialing';
            console.log('User subscription status:', sub.status, 'Access:', hasAccess);
            return hasAccess;
        }
        
        console.log('No access found for user:', discordUserId);
        return false;
    } catch (error) {
        console.error('Access check error:', error);
        return false;
    }
}

async function getChatResponse(message) {
    try {
        const response = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [
                {
                    role: 'system',
                    content: 'You are miniwichtv, a friendly Discord bot. Keep responses short (1-2 sentences) since they may be spoken aloud.'
                },
                {
                    role: 'user',
                    content: message
                }
            ],
            max_tokens: 50,
            temperature: 0.7
        });
        
        return response.choices[0].message.content;
    } catch (error) {
        console.error('Chat error:', error);
        return "Sorry, I'm having trouble thinking right now!";
    }
}

async function transcribeAudio(audioBuffer) {
    try {
        console.log('Audio buffer size:', audioBuffer.length);
        
        if (audioBuffer.length < 1000) {
            console.log('Audio too short');
            return null;
        }

        // Convert PCM to WAV format
        const tempPath = path.join(tmpdir(), `audio-${Date.now()}.wav`);
        
        // Write WAV header (16-bit PCM, 48kHz stereo - Discord's format)
        const wavHeader = Buffer.alloc(44);
        wavHeader.write('RIFF', 0);
        wavHeader.writeUInt32LE(36 + audioBuffer.length, 4);
        wavHeader.write('WAVE', 8);
        wavHeader.write('fmt ', 12);
        wavHeader.writeUInt32LE(16, 16); // fmt chunk size
        wavHeader.writeUInt16LE(1, 20); // PCM format
        wavHeader.writeUInt16LE(2, 22); // 2 channels (stereo)
        wavHeader.writeUInt32LE(48000, 24); // 48kHz sample rate
        wavHeader.writeUInt32LE(48000 * 2 * 2, 28); // byte rate
        wavHeader.writeUInt16LE(4, 32); // block align
        wavHeader.writeUInt16LE(16, 34); // bits per sample
        wavHeader.write('data', 36);
        wavHeader.writeUInt32LE(audioBuffer.length, 40);
        
        const wavBuffer = Buffer.concat([wavHeader, audioBuffer]);
        fs.writeFileSync(tempPath, wavBuffer);
        
        console.log('WAV file created:', tempPath);
        
        // Create proper File object for OpenAI
        const fileStream = fs.createReadStream(tempPath);
        
        const transcription = await openai.audio.transcriptions.create({
            file: fileStream,
            model: 'whisper-1',
            language: 'en'
        });
        
        console.log('✅ Transcription:', transcription.text);
        
        // Cleanup
        fs.unlinkSync(tempPath);
        
        return transcription.text;
    } catch (error) {
        console.error('Transcription error:', error.message);
        return null;
    }
}

async function textToSpeech(text) {
    try {
        const response = await openai.audio.speech.create({
            model: 'tts-1',
            voice: 'nova',
            input: text,
            speed: 1.0
        });
        
        return Buffer.from(await response.arrayBuffer());
    } catch (error) {
        console.error('TTS error:', error);
        return null;
    }
}

function detectWakeWord(text) {
    const normalized = text.toLowerCase().trim();
    const detected = normalized.includes('hey miniwichtv') || 
           normalized.includes('hey mini witch') ||
           normalized.includes('hi miniwichtv');
    
    console.log('Wake word check:', normalized, '→', detected);
    return detected;
}

function handleVoiceInput(connection, userId, userName, guildId, channelId) {
    const receiver = connection.receiver;
    
    console.log('🎤 Listening for:', userName);
    
    receiver.speaking.on('start', (speakingUserId) => {
        if (speakingUserId === client.user.id) return;
        
        console.log('👂 User speaking:', speakingUserId);
        
        const audioStream = receiver.subscribe(speakingUserId, {
            end: {
                behavior: EndBehaviorType.AfterSilence,
                duration: 1500,
            },
        });

        const chunks = [];
        
        audioStream.on('data', (chunk) => {
            chunks.push(chunk);
        });

        audioStream.on('end', async () => {
            if (chunks.length === 0) return;

            const audioBuffer = Buffer.concat(chunks);
            console.log('🎵 Transcribing...');
            
            const transcription = await transcribeAudio(audioBuffer);
            
            if (!transcription) return;

            console.log(`User said: "${transcription}"`);

            if (detectWakeWord(transcription)) {
                console.log('🎯 Wake word detected!');
                
                const query = transcription
                    .toLowerCase()
                    .replace(/hey miniwichtv/gi, '')
                    .replace(/hey mini witch/gi, '')
                    .replace(/hi miniwichtv/gi, '')
                    .trim();

                console.log('Query:', query);

                let response;
                if (!query || query.length < 3) {
                    response = "Yes? How can I help you?";
                } else {
                    response = await getChatResponse(query);
                }
                
                console.log('Response:', response);
                await speakResponse(connection, response);

                await logActivity({
                    server_id: guildId,
                    server_name: 'Voice Server',
                    channel_id: channelId,
                    channel_name: 'Voice Channel',
                    user_name: userName,
                    user_id: userId,
                    activity_type: 'voice_join',
                    content: query,
                    response: response
                });
            }
        });
    });
}

async function speakResponse(connection, text) {
    try {
        console.log('🔊 Speaking:', text);
        
        const audioBuffer = await textToSpeech(text);
        if (!audioBuffer) return;

        const tempFile = path.join(tmpdir(), `response-${Date.now()}.mp3`);
        fs.writeFileSync(tempFile, audioBuffer);

        const player = createAudioPlayer();
        const resource = createAudioResource(tempFile);
        
        connection.subscribe(player);
        player.play(resource);

        player.on(AudioPlayerStatus.Idle, () => {
            try {
                fs.unlinkSync(tempFile);
            } catch (error) {
                console.error('Cleanup error:', error);
            }
        });
    } catch (error) {
        console.error('Speak error:', error);
    }
}

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.MessageContent,
    ],
});

const commands = [
    {
        name: 'join',
        description: 'Join your voice channel and listen for "Hey miniwichtv"',
    },
    {
        name: 'leave',
        description: 'Leave the voice channel',
    },
    {
        name: 'joke',
        description: 'Tell a random joke',
    },
    {
        name: 'chat',
        description: 'Chat with miniwichtv',
        options: [{
            name: 'message',
            type: 3,
            description: 'Your message',
            required: true,
        }],
    },
];

const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);

client.once('ready', async () => {
    console.log(`✅ Bot online as ${client.user.tag}`);
    
    try {
        await rest.put(
            Routes.applicationCommands(APPLICATION_ID),
            { body: commands },
        );
        console.log('✅ Commands registered');
    } catch (error) {
        console.error('Command registration error:', error);
    }
});

client.on('messageCreate', async (message) => {
    if (message.author.bot) return;

    const botMentioned = message.mentions.has(client.user);
    
    if (botMentioned) {
        const hasAccess = await checkUserAccess(message.author.id);

        if (!hasAccess) {
            await message.reply(
                "🔒 Hey! Subscribe for £9.99/month to unlock me!\n" +
                "Your Discord ID: `" + message.author.id + "`"
            );
            return;
        }

        const cleanContent = message.content.replace(/<@!?\d+>/g, '').trim();
        const response = await getChatResponse(cleanContent);
        
        await message.reply(response);
        
        await logActivity({
            server_name: message.guild?.name || 'DM',
            server_id: message.guild?.id || 'DM',
            channel_name: message.channel.name || 'DM',
            channel_id: message.channelId,
            user_name: message.author.username,
            user_id: message.author.id,
            activity_type: 'message',
            content: cleanContent,
            response: response
        });
    }
});

client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    const { commandName, member, guild } = interaction;

    try {
        const hasAccess = await checkUserAccess(member.user.id);

        if (!hasAccess) {
            await interaction.reply({
                content: "🔒 Subscribe for £9.99/month to use miniwichtv!\n" +
                    "Your Discord ID: `" + member.user.id + "`",
                ephemeral: true
            });
            return;
        }

        if (commandName === 'join') {
            const voiceChannel = member.voice.channel;
            
            if (!voiceChannel) {
                await interaction.reply('Join a voice channel first!');
                return;
            }

            const connection = joinVoiceChannel({
                channelId: voiceChannel.id,
                guildId: guild.id,
                adapterCreator: guild.voiceAdapterCreator,
                selfDeaf: false,
                selfMute: false,
            });

            activeVoiceConnections.set(guild.id, connection);

            connection.on(VoiceConnectionStatus.Ready, () => {
                console.log('✅ Voice ready');
                handleVoiceInput(
                    connection, 
                    member.user.id, 
                    member.user.username,
                    guild.id,
                    voiceChannel.id
                );
            });

            await interaction.reply(`✨ Joined ${voiceChannel.name}! Say "Hey miniwichtv" to talk!`);
            
            await logActivity({
                server_name: guild.name,
                server_id: guild.id,
                channel_name: voiceChannel.name,
                channel_id: voiceChannel.id,
                user_name: member.user.username,
                user_id: member.user.id,
                activity_type: 'voice_join',
                content: 'Bot joined voice',
                response: 'Listening for wake word'
            });
        }

        if (commandName === 'leave') {
            const connection = activeVoiceConnections.get(guild.id);
            
            if (connection) {
                connection.destroy();
                activeVoiceConnections.delete(guild.id);
                await interaction.reply('👋 Left voice!');
            } else {
                await interaction.reply('Not in voice!');
            }
        }

        if (commandName === 'joke') {
            const joke = jokes[Math.floor(Math.random() * jokes.length)];
            await interaction.reply(`🎭 ${joke}`);
            
            await logActivity({
                server_name: guild.name,
                server_id: guild.id,
                channel_name: interaction.channel?.name || 'Unknown',
                channel_id: interaction.channelId,
                user_name: member.user.username,
                user_id: member.user.id,
                activity_type: 'command',
                content: 'joke',
                response: joke
            });
        }

        if (commandName === 'chat') {
            const message = interaction.options.getString('message', true);
            await interaction.deferReply();
            
            const response = await getChatResponse(message);
            await interaction.editReply(response);
            
            await logActivity({
                server_name: guild.name,
                server_id: guild.id,
                channel_name: interaction.channel?.name || 'Unknown',
                channel_id: interaction.channelId,
                user_name: member.user.username,
                user_id: member.user.id,
                activity_type: 'command',
                content: message,
                response: response
            });
        }
    } catch (error) {
        console.error('Command error:', error);
        const reply = interaction.replied || interaction.deferred ? 'editReply' : 'reply';
        await interaction[reply]('Error: ' + error.message);
    }
});

client.login(DISCORD_TOKEN);

console.log('🚀 Bot starting...');