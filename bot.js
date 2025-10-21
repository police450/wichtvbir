import { Client, GatewayIntentBits, REST, Routes } from 'discord.js';
import { joinVoiceChannel, createAudioPlayer, createAudioResource, AudioPlayerStatus, VoiceConnectionStatus, EndBehaviorType } from '@discordjs/voice';
import OpenAI from 'openai';
import fetch from 'node-fetch';

const DISCORD_TOKEN = process.env.DISCORD_BOT_TOKEN;
const APPLICATION_ID = process.env.DISCORD_APPLICATION_ID;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const BASE44_API_URL = process.env.BASE44_API_URL; // Your Base44 app URL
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

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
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
        if (audioBuffer.length < 1000) {
            return null;
        }

        const blob = new Blob([audioBuffer], { type: 'audio/ogg' });
        const file = new File([blob], 'audio.ogg', { type: 'audio/ogg' });
        
        const transcription = await openai.audio.transcriptions.create({
            file: file,
            model: 'whisper-1',
            language: 'en'
        });
        
        console.log('Transcription:', transcription.text);
        return transcription.text;
    } catch (error) {
        console.error('Transcription error:', error);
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
    return normalized.includes('hey miniwichtv') || 
           normalized.includes('hey mini witch') ||
           normalized.includes('hi miniwichtv');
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

            console.log(`✅ Heard: "${transcription}"`);

            if (detectWakeWord(transcription)) {
                console.log('🎯 Wake word detected!');
                
                const query = transcription
                    .toLowerCase()
                    .replace(/hey miniwichtv/gi, '')
                    .replace(/hey mini witch/gi, '')
                    .replace(/hi miniwichtv/gi, '')
                    .trim();

                let response;
                if (!query || query.length < 3) {
                    response = "Yes? How can I help you?";
                } else {
                    response = await getChatResponse(query);
                }
                
                console.log('💬 Response:', response);
                await speakResponse(connection, response);

                await logActivity({
                    server_id: guildId,
                    server_name: 'Voice Server',
                    channel_id: channelId,
                    channel_name: 'Voice Channel',
                    user_name: userName,
                    user_id: userId,
                    activity_type: 'voice_input',
                    content: query,
                    response: response
                });
            }
        });
    });
}

async function speakResponse(connection, text) {
    try {
        const audioBuffer = await textToSpeech(text);
        if (!audioBuffer) return;

        const { writeFileSync, unlinkSync } = await import('fs');
        const tempFile = `/tmp/audio-${Date.now()}.mp3`;
        
        writeFileSync(tempFile, audioBuffer);

        const player = createAudioPlayer();
        const resource = createAudioResource(tempFile);
        
        connection.subscribe(player);
        player.play(resource);

        player.on(AudioPlayerStatus.Idle, () => {
            unlinkSync(tempFile);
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

client.once('ready', async () => {
    console.log(`✅ Logged in as ${client.user.tag}`);
    
    const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
    
    try {
        await rest.put(
            Routes.applicationCommands(APPLICATION_ID),
            { body: commands },
        );
        console.log('✅ Commands registered');
    } catch (error) {
        console.error('❌ Command registration error:', error);
    }
});

client.on('messageCreate', async (message) => {
    if (message.author.bot) return;

    if (message.mentions.has(client.user) || message.content.toLowerCase().includes('miniwichtv')) {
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
        if (commandName === 'join') {
            const voiceChannel = member.voice.channel;
            
            if (!voiceChannel) {
                await interaction.reply('You need to be in a voice channel first!');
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
        }

        if (commandName === 'leave') {
            const connection = activeVoiceConnections.get(guild.id);
            
            if (connection) {
                connection.destroy();
                activeVoiceConnections.delete(guild.id);
                await interaction.reply('👋 Left the voice channel!');
            } else {
                await interaction.reply('I\'m not in a voice channel!');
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
        await interaction[reply]('Sorry, something went wrong!');
    }
});

client.login(DISCORD_TOKEN);