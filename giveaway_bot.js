// giveaway_bot.js
const {
    Client,
    AttachmentBuilder,
    GatewayIntentBits,
    SlashCommandBuilder,
    EmbedBuilder,
    Partials,
    Events,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags,
    PermissionFlagsBits,
    ChannelType
} = require('discord.js');
const { MongoClient } = require('mongodb');
const path = require('node:path');
const { createCanvas, GlobalFonts } = require('@napi-rs/canvas');

const notoFontDir = path.join(path.dirname(require.resolve('@fontsource/noto-sans-kr/package.json')), 'files');
for (const fontFile of [
    'noto-sans-kr-latin-400-normal.woff2',
    'noto-sans-kr-korean-400-normal.woff2',
    'noto-sans-kr-extra-400-normal.woff2'
]) {
    GlobalFonts.registerFromPath(path.join(notoFontDir, fontFile), 'Noto Sans KR');
}
const http = require('http');
require('dotenv').config(); // 📂 [추가] .env 파일 지원

const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGO_URI = process.env.MONGO_URI;

const TIMEOUT_CHANNEL_ID = process.env.TIMEOUT_CHANNEL_ID;

console.log('🛠️ [DEBUG] 환경변수 로드 상태:');
console.log(`- TIMEOUT_CHANNEL_ID: ${TIMEOUT_CHANNEL_ID ? '✅ 설정됨' : '❌ 미설정'}`);
console.log(`- BOT_TOKEN: ${BOT_TOKEN ? '✅ 설정됨' : '❌ 미설정'}`);
console.log(`- MONGO_URI: ${MONGO_URI ? '✅ 설정됨' : '❌ 미설정'}`);

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Message, Partials.Channel],
});

let dbClient;
let eventCollection;
let participantCollection;
const countRefreshTimers = new Map();
const COUNT_REFRESH_DELAY_MS = 3000;
const scoreCsvQueues = new Map();
let historyCollection;
let guildSettingsCollection; // 📂 [추가] 추첨 기록을 저장할 새 컬렉션 변수

async function connectToDatabase() {
    try {
        if (!MONGO_URI) throw new Error("환경변수 MONGO_URI가 설정되지 않았습니다.");
        dbClient = new MongoClient(MONGO_URI);
        await dbClient.connect();
        const db = dbClient.db('GiveawayBotDB'); 
        eventCollection = db.collection('active_events'); 
        participantCollection = db.collection('event_participants');
        historyCollection = db.collection('draw_history');
        guildSettingsCollection = db.collection('guild_settings'); // 📂 draw_history 테이블 활성화
        await participantCollection.createIndex({ eventId: 1, userId: 1 }, { unique: true });
        await migrateEmbeddedParticipants();
        console.log('🌐 MongoDB Atlas 클라우드 데이터베이스 연동 완료!');
    } catch (err) {
        console.error('❌ DB 연결 중 치명적인 오류 발생:', err);
        process.exit(1); 
    }
}

async function migrateEmbeddedParticipants() {
    const cursor = eventCollection.find({ participants: { $exists: true } });
    for await (const event of cursor) {
        const oldList = Array.isArray(event.participants) ? event.participants : [];
        if (oldList.length) {
            const docs = oldList.map(p => ({ eventId: event._id, userId: String(p.id), nickname: p.nickname || 'Unknown' }));
            try {
                await participantCollection.insertMany(docs, { ordered: false });
            } catch (err) {
                if (err.code !== 11000 && !err.writeErrors?.every(e => e.code === 11000)) throw err;
            }
        }
        const participantCount = await participantCollection.countDocuments({ eventId: event._id });
        await eventCollection.updateOne({ _id: event._id }, { $set: { participantCount }, $unset: { participants: '' } });
    }
}

function scheduleCountRefresh(message, eventId) {
    if (countRefreshTimers.has(eventId)) return;
    const timer = setTimeout(async () => {
        countRefreshTimers.delete(eventId);
        try {
            const exists = await eventCollection.findOne({ _id: eventId }, { projection: { _id: 1 } });
            if (exists) {
                const participantCount = await participantCollection.countDocuments({ eventId });
                await updateEventEmbed(message, { participantCount });
            }
        } catch (err) {
            console.error(`[GIVEAWAY] 참여 인원 표시 갱신 실패 (${eventId}):`, err);
        }
    }, COUNT_REFRESH_DELAY_MS);
    timer.unref?.();
    countRefreshTimers.set(eventId, timer);
}

const EVENT_COMMAND = {
    name: '이벤트',
    description: '새로운 이벤트를 생성합니다.',
    dm_permission: false, 
    default_member_permissions: "8", 
    options: [
        {
            name: '이벤트제목',
            description: '이벤트의 제목을 입력하세요.',
            type: 3, 
            required: true,
        }
    ],
};

const SCORE_CSV_COMMAND = new SlashCommandBuilder()
    .setName('score-csv')
    .setDescription('Configure tournament score CSV uploads')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand(subcommand => subcommand
        .setName('set')
        .setDescription('이 채널에 CSV 파일 업로드 기능을 활성화합니다'))
    .addSubcommand(subcommand => subcommand
        .setName('disable')
        .setDescription('이 채널에 CSV 파일 업로드 기능을 비활성합니다'));


const SCORE_ADJUST_COMMAND = new SlashCommandBuilder()
    .setName('점수조정')
    .setDescription('현재 경기 팀의 누적 TS 점수를 조정합니다.')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption(option => option.setName('팀이름').setDescription('점수를 조정할 팀 이름').setRequired(true))
    .addStringOption(option => option.setName('방향').setDescription('점수를 증가 또는 감소').setRequired(true)
        .addChoices({ name: '증가', value: 'increase' }, { name: '감소', value: 'decrease' }))
    .addNumberOption(option => option.setName('점수').setDescription('조정할 TS 점수').setMinValue(0.01).setRequired(true))
    .addChannelOption(option => option.setName('채널').setDescription('점수를 조정할 결과 채널 (비우면 현재 채널)')
        .addChannelTypes(
            ChannelType.GuildText,
            ChannelType.GuildAnnouncement,
            ChannelType.PublicThread,
            ChannelType.PrivateThread,
            ChannelType.AnnouncementThread
        )
        .setRequired(false));

const MATCH_COMMAND = new SlashCommandBuilder()
    .setName('경기')
    .setDescription('토너먼트 경기를 시작하거나 종료합니다.')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand(subcommand => subcommand
        .setName('시작')
        .setDescription('새 토너먼트 경기를 시작합니다.'))
    .addSubcommand(subcommand => subcommand
        .setName('종료')
        .setDescription('현재 토너먼트 경기를 종료하고 점수를 초기화합니다.'));

client.once(Events.ClientReady, async () => {
    console.log(`✅ 봇 로그인 완료: ${client.user.tag}`);
    await connectToDatabase();
    try {
        const registered = await client.application.commands.set([
            EVENT_COMMAND,
            SCORE_CSV_COMMAND.toJSON(),
            SCORE_ADJUST_COMMAND.toJSON(),
            MATCH_COMMAND.toJSON()
        ]);
        console.log(`✅ 슬래시 명령어 등록 완료: ${registered.map(command => command.name).join(', ')}`);
    } catch (err) {
        console.error('❌ 슬래시 명령어 등록 실패:', err);
    }
});

client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.guild) {
        if (interaction.isRepliable()) {
            return interaction.reply({ content: '❌ 이 명령어는 디스코드 서버 내 채널에서만 사용할 수 있습니다.', flags: [MessageFlags.Ephemeral] });
        }
        return;
    }

    if (interaction.isChatInputCommand() && interaction.commandName === '경기') {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
            return interaction.reply({ content: '경기 시작/종료는 서버 관리자만 사용할 수 있습니다.', flags: [MessageFlags.Ephemeral] });
        }
        const subcommand = interaction.options.getSubcommand();
        const channelId = interaction.channelId;
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        try {
            const result = await enqueueScoreTask(scoreQueueKey(interaction.guildId, channelId), async () => {
                const setting = await guildSettingsCollection.findOne({ guildId: interaction.guildId });
                const entry = getScoreChannelEntry(setting, channelId);
                const currentMatch = entry?.match;
                const hasActiveMatch = Boolean(
                    currentMatch?.active || (Number.isInteger(currentMatch?.round) && currentMatch.round >= 1)
                );
                const legacyCleanup = buildLegacyCleanup(setting, channelId);

                if (subcommand === '시작') {
                    if (!entry?.enabled) {
                        throw new Error(`이 채널(<#${channelId}>)은 결과 채널로 설정되어 있지 않습니다. 먼저 /score-csv set을 실행해주세요.`);
                    }
                    if (hasActiveMatch) {
                        const roundText = Number.isInteger(currentMatch?.round) && currentMatch.round >= 1
                            ? `현재 Round ${currentMatch.round} 진행 중입니다.`
                            : '현재 CSV 업로드 대기 중인 경기가 있습니다.';
                        throw new Error(`이 채널(<#${channelId}>)에 이미 진행 중인 경기가 있습니다. (${roundText}) 먼저 /경기 종료를 실행해주세요.`);
                    }
                    const updateDoc = {
                        $set: {
                            [`scoreCsvChannels.${channelId}.enabled`]: true,
                            [`scoreCsvChannels.${channelId}.match`]: {
                                active: true,
                                round: 0,
                                teams: [],
                                startedAt: new Date(),
                                updatedAt: new Date()
                            }
                        }
                    };
                    if (legacyCleanup) updateDoc.$unset = legacyCleanup;
                    await guildSettingsCollection.updateOne({ guildId: interaction.guildId }, updateDoc, { upsert: true });
                    return {
                        message: `✅ <#${channelId}> 채널에서 새 경기를 시작했습니다. 이제 이 채널에 CSV를 올리면 Round 1부터 누적됩니다.`
                    };
                }

                if (!hasActiveMatch) {
                    throw new Error(`이 채널(<#${channelId}>)에 진행 중인 경기가 없습니다.`);
                }
                const updateDoc = legacyCleanup
                    ? {
                        $set: { [`scoreCsvChannels.${channelId}.enabled`]: true },
                        $unset: legacyCleanup
                    }
                    : { $unset: { [`scoreCsvChannels.${channelId}.match`]: '' } };
                await guildSettingsCollection.updateOne({ guildId: interaction.guildId }, updateDoc);
                const endedRound = Number.isInteger(currentMatch?.round) ? currentMatch.round : 0;
                return {
                    message: endedRound >= 1
                        ? `✅ <#${channelId}> 채널의 경기를 종료했습니다. (총 ${endedRound}라운드 진행) 다음 /경기 시작 또는 CSV 업로드부터 Round 1로 새로 시작됩니다.`
                        : `✅ <#${channelId}> 채널의 경기를 종료했습니다. (업로드된 라운드 없음) 다음 /경기 시작 또는 CSV 업로드부터 Round 1로 새로 시작됩니다.`
                };
            });
            return interaction.editReply(result.message);
        } catch (err) {
            console.error(`[MATCH ${subcommand}] 경기 처리 실패:`, err);
            return interaction.editReply('경기 처리 실패: ' + err.message);
        }
    }

    if (interaction.isChatInputCommand() && interaction.commandName === '점수조정') {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
            return interaction.reply({ content: '점수 조정은 서버 관리자만 사용할 수 있습니다.', flags: [MessageFlags.Ephemeral] });
        }
        const teamName = interaction.options.getString('팀이름', true);
        const direction = interaction.options.getString('방향', true);
        const points = interaction.options.getNumber('점수', true);
        const targetChannel = interaction.options.getChannel('채널');
        const targetChannelId = targetChannel?.id || interaction.channelId;
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        try {
            const result = await enqueueScoreTask(scoreQueueKey(interaction.guildId, targetChannelId), () =>
                adjustTournamentTotalScore(interaction.guildId, targetChannelId, teamName, direction, points)
            );
            return interaction.editReply(
                '✅ ' + result.channelMention + ' 채널의 ' + result.teamName + ' 팀 TS를 ' +
                (direction === 'increase' ? '+' : '-') + formatScore(result.amount) +
                ' 조정했습니다. 현재 Round ' + result.round + ' 점수표도 다시 올렸습니다.'
            );
        } catch (err) {
            console.error('[SCORE ADJUST] 점수 조정 실패:', err);
            return interaction.editReply('점수 조정 실패: ' + err.message);
        }
    }

    if (interaction.isChatInputCommand() && interaction.commandName === 'score-csv') {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
            return interaction.reply({ content: '이 명령어는 서버 관리자만 사용 가능합니다', flags: [MessageFlags.Ephemeral] });
        }
        const channelId = interaction.channelId;
        if (interaction.options.getSubcommand() === 'set') {
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            const setting = await enqueueScoreTask(scoreQueueKey(interaction.guildId, channelId), async () => {
                const currentSetting = await guildSettingsCollection.findOne({ guildId: interaction.guildId });
                const entry = getScoreChannelEntry(currentSetting, channelId);
                const setFields = { [`scoreCsvChannels.${channelId}.enabled`]: true };
                const legacyCleanup = buildLegacyCleanup(currentSetting, channelId);
                if (legacyCleanup && entry?.match) {
                    setFields[`scoreCsvChannels.${channelId}.match`] = entry.match;
                }
                const updateDoc = { $set: setFields };
                if (legacyCleanup) updateDoc.$unset = legacyCleanup;
                await guildSettingsCollection.updateOne({ guildId: interaction.guildId }, updateDoc, { upsert: true });
                return guildSettingsCollection.findOne({ guildId: interaction.guildId });
            });
            const enabledCount = getEnabledScoreChannelIds(setting).length;
            return interaction.editReply(
                'CSV 업로드 기능이 <#' + channelId + '> 채널에서 활성화되었습니다 (현재 활성 결과 채널: ' + enabledCount + '개)'
            );
        }
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        const result = await enqueueScoreTask(scoreQueueKey(interaction.guildId, channelId), async () => {
            const currentSetting = await guildSettingsCollection.findOne({ guildId: interaction.guildId });
            const entry = getScoreChannelEntry(currentSetting, channelId);
            if (!entry?.enabled) {
                return { wasEnabled: false };
            }
            const unsetFields = { [`scoreCsvChannels.${channelId}`]: '' };
            const legacyCleanup = buildLegacyCleanup(currentSetting, channelId);
            if (legacyCleanup) Object.assign(unsetFields, legacyCleanup);
            await guildSettingsCollection.updateOne({ guildId: interaction.guildId }, { $unset: unsetFields });
            const updatedSetting = await guildSettingsCollection.findOne({ guildId: interaction.guildId });
            return { wasEnabled: true, remainingCount: getEnabledScoreChannelIds(updatedSetting).length };
        });
        if (!result.wasEnabled) {
            return interaction.editReply('<#' + channelId + '> 채널에는 CSV 업로드 기능이 활성화되어 있지 않습니다');
        }
        return interaction.editReply(
            'CSV 업로드 기능이 <#' + channelId + '> 채널에서 비활성화되었습니다 (남은 활성 결과 채널: ' + result.remainingCount + '개)'
        );
    }

    if (interaction.isChatInputCommand() && interaction.commandName === '이벤트') {
        if (!interaction.memberPermissions?.has('Administrator')) {
            return interaction.reply({ content: '이 명령어는 서버 관리자만 사용 가능합니다', flags: [MessageFlags.Ephemeral] });
        }
    }

    // [A] /이벤트 명령어 입력 -> 모달창 출력
    if (interaction.isChatInputCommand() && interaction.commandName === '이벤트') {
        const title = interaction.options.getString('이벤트제목');
        const modal = new ModalBuilder()
            .setCustomId(`event_create_modal:${title}`)
            .setTitle('이벤트 상세 내용 입력');

        const contentInput = new TextInputBuilder()
            .setCustomId('event_content')
            .setLabel('이벤트 내용을 적어주세요 (줄바꿈 가능)')
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true);

        modal.addComponents(new ActionRowBuilder().addComponents(contentInput));
        await interaction.showModal(modal);
        return;
    }

    // [B] 모달 제출 -> 클라우드 DB에 이벤트 생성
    if (interaction.isModalSubmit() && interaction.customId.startsWith('event_create_modal:')) {
        const title = interaction.customId.split(':')[1];
        const content = interaction.fields.getTextInputValue('event_content');

        await interaction.deferReply();

        const embed = new EmbedBuilder()
            .setColor('#5865F2')
            .setTitle(`[진행중] ${title}`)
            .setDescription(`━━━━━━━━━━━━━━━━━━━━━━\n\n${content}\n\n━━━━━━━━━━━━━━━━━━━━━━`)
            .addFields({ name: '참여 현황', value: '현재 참여자 수: **0명**' })
            .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('btn_join').setLabel('참여하기').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId('btn_cancel').setLabel('참여취소').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('btn_draw').setLabel('추첨하기').setStyle(ButtonStyle.Primary)
        );

        const msg = await interaction.editReply({ embeds: [embed], components: [row] });

        await eventCollection.insertOne({
            _id: msg.id, 
            creatorId: interaction.user.id,
            title: title,
            content: content,
            participantCount: 0,
            createdAt: new Date()
        });
        return;
    }

    // [C] 버튼 컴포넌트 상호작용
    if (interaction.isButton()) {
        const eventId = interaction.message.id;
        const userId = interaction.user.id;

        if (interaction.customId === 'btn_join') {
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            try {
                const activeEvent = await eventCollection.findOne({ _id: eventId }, { projection: { _id: 1 } });
                if (!activeEvent) return interaction.editReply({ content: '존재하지 않거나 종료된 이벤트입니다.' });
                try {
                    await participantCollection.insertOne({ eventId, userId, nickname: interaction.member?.nickname || interaction.user.globalName || interaction.user.username, joinedAt: new Date() });
                } catch (err) {
                    if (err.code === 11000) return interaction.editReply({ content: '이미 이 이벤트에 참여하셨습니다.' });
                    throw err;
                }
                scheduleCountRefresh(interaction.message, eventId);
                return interaction.editReply({ content: '이벤트 참여가 완료되었습니다.' });
            } catch (err) {
                console.error(`[GIVEAWAY] 참여 처리 실패 (${eventId}/${userId}):`, err);
                return interaction.editReply({ content: '참여 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해주세요.' });
            }
        }

        if (interaction.customId === 'btn_cancel') {
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            try {
                const result = await participantCollection.deleteOne({ eventId, userId });
                if (!result.deletedCount) return interaction.editReply({ content: '참여 중인 상태가 아닙니다.' });
                scheduleCountRefresh(interaction.message, eventId);
                return interaction.editReply({ content: '이벤트 참여를 취소했습니다.' });
            } catch (err) {
                console.error(`[GIVEAWAY] 참여 취소 실패 (${eventId}/${userId}):`, err);
                return interaction.editReply({ content: '취소 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해주세요.' });
            }
        }

        if (interaction.customId !== 'btn_draw' && !interaction.deferred && !interaction.replied) await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        const eventData = await eventCollection.findOne({ _id: eventId });
        if (!eventData) return interaction.deferred ? interaction.editReply({ content: '존재하지 않거나 종료된 이벤트입니다.' }) : interaction.reply({ content: '존재하지 않거나 종료된 이벤트입니다.', flags: [MessageFlags.Ephemeral] });

        if (interaction.customId === 'btn_draw') {
            if (eventData.creatorId !== userId) {
                return interaction.reply({ content: '이 버튼은 이벤트를 주최한 관리자만 누를 수 있습니다.', flags: [MessageFlags.Ephemeral] });
            }
            if ((await participantCollection.countDocuments({ eventId })) === 0) {
                return interaction.reply({ content: '참여자가 없어 추첨을 진행할 수 없습니다.', flags: [MessageFlags.Ephemeral] });
            }

            const drawModal = new ModalBuilder()
                .setCustomId(`draw_modal:${eventId}`)
                .setTitle('이벤트 랜덤 추첨 설정');

            const countInput = new TextInputBuilder()
                .setCustomId('draw_count')
                .setLabel('추첨할 인원수를 적어주세요')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('예: 3')
                .setRequired(true);

            const msgInput = new TextInputBuilder()
                .setCustomId('draw_msg')
                .setLabel('당첨자에게 보낼 DM 안내 메시지')
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('상품목록: 무슨쿠폰\n유효기간: 언제까지')
                .setRequired(true);

            const itemsInput = new TextInputBuilder()
                .setCustomId('draw_items')
                .setLabel('선물 코드 목록 (줄바꿈으로 구분)')
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('abc12312\nsdfsdf122\ndsdfas123')
                .setRequired(true);

            drawModal.addComponents(
                new ActionRowBuilder().addComponents(countInput),
                new ActionRowBuilder().addComponents(msgInput),
                new ActionRowBuilder().addComponents(itemsInput)
            );

            await interaction.showModal(drawModal);
            return;
        }
    }

    // [D] 추첨 처리 및 DM 발송 + 💾 영구 히스토리 백업 기능 추가
    if (interaction.isModalSubmit() && interaction.customId.startsWith('draw_modal:')) {
        const eventId = interaction.customId.split(':')[1];
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        const eventData = await eventCollection.findOne({ _id: eventId });

        if (!eventData) {
            return interaction.editReply({ content: '이벤트를 찾을 수 없습니다.' });
        }

        if (eventData.creatorId !== interaction.user.id) {
            return interaction.editReply({ content: '이 추첨은 이벤트 주최자만 진행할 수 있습니다.' });
        }

        const countText = interaction.fields.getTextInputValue('draw_count');
        const drawCount = parseInt(countText.trim(), 10);
        const dmTemplate = interaction.fields.getTextInputValue('draw_msg');
        const itemsText = interaction.fields.getTextInputValue('draw_items');

        const itemCodes = itemsText.split('\n').map(line => line.trim()).filter(line => line.length > 0);

        if (isNaN(drawCount) || drawCount <= 0) {
            return interaction.editReply({ content: '추첨 인원수는 올바른 숫자여야 합니다.' });
        }
        if (itemCodes.length !== drawCount) {
            return interaction.editReply({ content: `수량이 일치하지 않습니다.\n(입력한 추첨 인원: ${drawCount}명 / 입력된 상품 코드 개수: ${itemCodes.length}개)` });
        }
        const participantCount = await participantCollection.countDocuments({ eventId });
        if (participantCount < drawCount) {
            return interaction.editReply({ content: `참여자 수(${participantCount}명)가 뽑을 인원수(${drawCount}명)보다 적습니다.` });
        }

        const winners = await participantCollection.aggregate([
            { $match: { eventId } },
            { $sample: { size: drawCount } },
            { $project: { _id: 0, id: '$userId', nickname: 1 } }
        ]).toArray();
        const successReport = [];
        const failReport = [];
        const dbHistoryRecords = []; // DB 백업용 배열 생성

        for (let i = 0; i < winners.length; i++) {
            const winner = winners[i];
            const assignedCode = itemCodes[i];
            const fullDMMessage = `**${eventData.title}** 당첨을 축하드립니다!\n\n${dmTemplate}\n\n**쿠폰코드:** \`${assignedCode}\``;

            let isSuccess = true;

            try {
                const targetUser = await client.users.fetch(winner.id);
                await targetUser.send(fullDMMessage);
                successReport.push(`✅ **${winner.nickname}** (<@${winner.id}>)`);
                await new Promise(resolve => setTimeout(resolve, 200)); 
            } catch (err) {
                console.error(`DM 발송 실패 (${winner.nickname}):`, err);
                failReport.push(`❌ **${winner.nickname}** (<@${winner.id}>) ➡️ 미발송 코드: \`${assignedCode}\``);
                isSuccess = false;
            }

            // 💾 유저별 매칭 결과 객체 빌드
            dbHistoryRecords.push({
                userId: winner.id,
                nickname: winner.nickname,
                providedCode: assignedCode,
                status: isSuccess ? "SUCCESS" : "FAILED"
            });
        }

        // 💾 [DB 기록] 완전히 파기하기 전, draw_history 컬렉션에 전체 매칭 테이블 아카이브 저장
        await historyCollection.insertOne({
            eventId: eventId,
            eventTitle: eventData.title,
            drawDate: new Date(),
            results: dbHistoryRecords
        });

        const resultEmbed = new EmbedBuilder()
            .setColor('#ED4245')
            .setTitle(`[당첨자 발표] ${eventData.title}`)
            .setDescription(`총 **${drawCount}명**의 당첨자에게 개별 코드가 DM으로 발송되었습니다.\n\n### 당첨자 목록\n${winners.map(w => `• ${w.nickname}`).join('\n')}`)
            .setTimestamp();

        const targetMsg = await interaction.channel.messages.fetch(eventId).catch(() => null);
        if (targetMsg) {
            const closedEmbed = EmbedBuilder.from(targetMsg.embeds[0])
                .setTitle(`[종료됨] ${eventData.title}`)
                .setColor('#747F8D');
            await targetMsg.edit({ embeds: [closedEmbed], components: [] });
        }

        await eventCollection.deleteOne({ _id: eventId });
        await participantCollection.deleteMany({ eventId });
        await interaction.channel.send({ embeds: [resultEmbed] });
        
        let reportContent = `### 봇 DM 전송 최종 결과 리포트\n• 총 추첨 인원: ${drawCount}명\n• 발송 성공: ${successReport.length}명 / 발송 실패: ${failReport.length}명\n\n`;
        if (successReport.length > 0) reportContent += `**[전송 성공 명단]**\n${successReport.join('\n')}\n\n`;
        if (failReport.length > 0) {
            reportContent += `**[전송 실패 명단 및 유실 방지 코드 목록]**\n${failReport.join('\n')}\n*(이 내용은 데이터베이스 기록(draw_history)에도 안전하게 백업되었습니다!)*`;
        } else {
            reportContent += `모두에게 정상적으로 누락 없이 DM 발송이 완료되었습니다!`;
        }

        await interaction.editReply({ content: reportContent });
        return;
    }


});

// [추가] 지정 채널 메시지 감지: 비관리자 대상 1시간 타임아웃 및 메시지 삭제 처리
function parseCsv(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let inQuotes = false;
    const input = text.replace(/^\uFEFF/, '');
    for (let i = 0; i < input.length; i++) {
        const char = input[i];
        if (inQuotes) {
            if (char === '"' && input[i + 1] === '"') { cell += '"'; i++; }
            else if (char === '"') inQuotes = false;
            else cell += char;
        } else if (char === '"' && cell.length === 0) inQuotes = true;
        else if (char === ',') { row.push(cell); cell = ''; }
        else if (char === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
        else cell += char;
    }
    if (inQuotes) throw new Error('CSV contains an unclosed quoted field.');
    if (cell.length || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
    return rows.filter(values => values.some(value => value.trim() !== ''));
}

function parseTournamentTeams(csvText) {
    const rows = parseCsv(csvText);
    if (rows.length < 2) throw new Error('CSV has no team result rows.');
    const headers = rows[0].map(value => value.trim().toLowerCase());
    const required = ['rank', 'teamname', 'tournament kill score', 'tournament total score'];
    const indexes = Object.fromEntries(required.map(header => [header, headers.indexOf(header)]));
    const missing = required.filter(header => indexes[header] < 0);
    if (missing.length) throw new Error('Missing CSV columns: ' + missing.join(', '));
    const teams = new Map();
    for (const values of rows.slice(1)) {
        const teamName = (values[indexes.teamname] || '').trim();
        const rank = Number((values[indexes.rank] || '').trim());
        const killScore = Number((values[indexes['tournament kill score']] || '').trim());
        const totalScore = Number((values[indexes['tournament total score']] || '').trim());
        if (!teamName) continue;
        if (![rank, killScore, totalScore].every(Number.isFinite)) throw new Error('Invalid rank or score for team ' + teamName + '.');
        const existing = teams.get(teamName);
        if (existing && (existing.rank !== rank || existing.killScore !== killScore || existing.totalScore !== totalScore)) {
            throw new Error('Conflicting repeated scores for team ' + teamName + '.');
        }
        teams.set(teamName, { rank, teamName, killScore, totalScore });
    }
    if (!teams.size) throw new Error('CSV contains no valid team results.');
    return [...teams.values()].sort((a, b) => a.rank - b.rank || a.teamName.localeCompare(b.teamName));
}

function wrapCanvasText(context, text, maxWidth) {
    const lines = [];
    for (const paragraph of String(text).split(/\r\n|\r|\n/)) {
        if (paragraph.length === 0) { lines.push(''); continue; }
        let line = '';
        for (const character of Array.from(paragraph)) {
            const candidate = line + character;
            if (line && context.measureText(candidate).width > maxWidth) {
                lines.push(line);
                line = character;
            } else {
                line = candidate;
            }
        }
        lines.push(line);
    }
    return lines.length ? lines : [''];
}

function renderScoreTableImage(teams) {
    const columns = [
        { key: 'rank', label: 'RANK', width: 110 },
        { key: 'teamName', label: 'TEAM', width: 540 },
        { key: 'killScore', label: 'KS', width: 260 },
        { key: 'totalScore', label: 'TS', width: 260 }
    ];
    const horizontalPadding = 36;
    const innerPadding = 18;
    const headerHeight = 88;
    const rowVerticalPadding = 22;
    const lineHeight = 42;
    const font = '28px "Noto Sans KR", Arial, sans-serif';
    const headerFont = 'bold 28px "Noto Sans KR", Arial, sans-serif';
    const canvasWidth = horizontalPadding * 2 + columns.reduce((sum, column) => sum + column.width, 0);
    const measureCanvas = createCanvas(canvasWidth, 1);
    const measureContext = measureCanvas.getContext('2d');
    measureContext.font = font;

    const rows = teams.map(team => {
        const values = {
            rank: String(team.rank),
            teamName: team.teamName,
            killScore: formatScore(team.killScore),
            totalScore: formatScore(team.totalScore)
        };
        const cells = columns.map(column => wrapCanvasText(
            measureContext,
            values[column.key],
            column.width - innerPadding * 2
        ));
        const lineCount = Math.max(...cells.map(lines => lines.length));
        return { cells, height: lineCount * lineHeight + rowVerticalPadding * 2 };
    });

    const canvasHeight = headerHeight + rows.reduce((sum, row) => sum + row.height, 0) + 4;
    const canvas = createCanvas(canvasWidth, canvasHeight);
    const context = canvas.getContext('2d');
    context.fillStyle = '#0b1020';
    context.fillRect(0, 0, canvasWidth, canvasHeight);
    context.textAlign = 'center';
    context.textBaseline = 'middle';

    context.fillStyle = '#25366b';
    context.fillRect(0, 0, canvasWidth, headerHeight);
    context.font = headerFont;
    context.fillStyle = '#ffffff';
    let x = horizontalPadding;
    for (const column of columns) {
        context.fillText(column.label, x + column.width / 2, headerHeight / 2);
        x += column.width;
    }

    let y = headerHeight;
    rows.forEach((row, rowIndex) => {
        context.fillStyle = rowIndex % 2 === 0 ? '#111827' : '#172033';
        context.fillRect(0, y, canvasWidth, row.height);
        context.font = font;
        context.fillStyle = '#f8fafc';
        x = horizontalPadding;
        row.cells.forEach((lines, columnIndex) => {
            const column = columns[columnIndex];
            const firstLineY = y + row.height / 2 - ((lines.length - 1) * lineHeight) / 2;
            lines.forEach((line, lineIndex) => {
                context.fillText(line, x + column.width / 2, firstLineY + lineIndex * lineHeight);
            });
            x += column.width;
        });
        y += row.height;
    });

    context.strokeStyle = '#475569';
    context.lineWidth = 2;
    let xLine = horizontalPadding;
    context.beginPath();
    context.moveTo(xLine, 0);
    context.lineTo(xLine, canvasHeight);
    for (const column of columns) {
        xLine += column.width;
        context.moveTo(xLine, 0);
        context.lineTo(xLine, canvasHeight);
    }
    context.moveTo(0, headerHeight);
    context.lineTo(canvasWidth, headerHeight);
    let yLine = headerHeight;
    for (const row of rows) {
        yLine += row.height;
        context.moveTo(0, yLine);
        context.lineTo(canvasWidth, yLine);
    }
    context.stroke();
    return canvas.toBuffer('image/png');
}

async function sendScoreTableImages(channel, teams, round, description) {
    const teamsPerImage = 20;
    const pageCount = Math.ceil(teams.length / teamsPerImage);
    for (let offset = 0; offset < teams.length; offset += teamsPerImage) {
        const page = Math.floor(offset / teamsPerImage) + 1;
        const pageTeams = teams.slice(offset, offset + teamsPerImage);
        const fileName = 'tournament-scores-round-' + round + '-page-' + page + '.png';
        const image = renderScoreTableImage(pageTeams);
        const embed = new EmbedBuilder()
            .setColor('#5865F2')
            .setTitle('점수표 | Round ' + round)
            .setDescription(description + (pageCount > 1 ? ' Page ' + page + ' of ' + pageCount + '.' : ''))
            .setImage('attachment://' + fileName)
            .setTimestamp();
        await channel.send({ embeds: [embed], files: [new AttachmentBuilder(image, { name: fileName })] });
    }
}

function normalizeTeamName(name) {
    return String(name).normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function rankTeamsByTotalScore(teams) {
    const sorted = teams.slice().sort((a, b) => b.totalScore - a.totalScore || a.teamName.localeCompare(b.teamName));
    let currentRank = 0;
    let previousScore;
    return sorted.map((team, index) => {
        if (team.totalScore !== previousScore) currentRank = index + 1;
        previousScore = team.totalScore;
        return { ...team, rank: currentRank };
    });
}

function scoreQueueKey(guildId, channelId) {
    return guildId + ':' + channelId;
}

function getScoreChannelEntry(setting, channelId) {
    const channels = setting?.scoreCsvChannels;
    if (channels && Object.hasOwn(channels, channelId)) {
        const entry = channels[channelId];
        return entry ? { ...entry, enabled: Boolean(entry.enabled), isLegacy: false } : null;
    }
    if (setting?.scoreCsvChannelId === channelId) {
        return { enabled: true, match: setting.scoreCsvMatch, isLegacy: true };
    }
    return null;
}

function getEnabledScoreChannelIds(setting) {
    const ids = new Set();
    const channels = setting?.scoreCsvChannels;
    if (channels && typeof channels === 'object') {
        for (const [channelId, entry] of Object.entries(channels)) {
            if (entry?.enabled) ids.add(channelId);
        }
    }
    if (setting?.scoreCsvChannelId && !(channels && Object.hasOwn(channels, setting.scoreCsvChannelId))) {
        ids.add(setting.scoreCsvChannelId);
    }
    return [...ids];
}

function buildLegacyCleanup(setting, channelId) {
    if (setting?.scoreCsvChannelId !== channelId) return null;
    return { scoreCsvChannelId: '', scoreCsvMatch: '' };
}

async function adjustTournamentTotalScore(guildId, channelId, requestedTeamName, direction, requestedPoints) {
    if (!Number.isFinite(requestedPoints) || requestedPoints <= 0) throw new Error('조정 점수는 0보다 커야 합니다.');
    const amount = Number(requestedPoints.toFixed(2));
    if (Math.abs(amount - requestedPoints) > 0.000000001) throw new Error('조정 점수는 소수점 둘째 자리까지 입력할 수 있습니다.');

    const setting = await guildSettingsCollection.findOne({ guildId });
    const entry = getScoreChannelEntry(setting, channelId);
    if (!entry?.enabled) {
        throw new Error('이 채널(<#' + channelId + '>)은 점수표 채널로 설정되어 있지 않습니다. /score-csv set으로 먼저 설정해주세요.');
    }
    const match = entry.match;
    if (!match || !Array.isArray(match.teams) || !Number.isInteger(match.round) || match.round < 1) {
        throw new Error('이 채널(<#' + channelId + '>)에 조정할 라운드 결과가 없습니다. Round 1 이상의 CSV 결과를 먼저 올려주세요.');
    }
    const teamIndex = match.teams.findIndex(team => normalizeTeamName(team.teamName) === normalizeTeamName(requestedTeamName));
    if (teamIndex < 0) throw new Error('현재 경기에서 팀 이름을 찾지 못했습니다: ' + requestedTeamName);

    const team = match.teams[teamIndex];
    const signedAmount = direction === 'increase' ? amount : -amount;
    const adjustedScore = Number((team.totalScore + signedAmount).toFixed(2));
    if (adjustedScore < 0) throw new Error('TS는 0점 아래로 낮출 수 없습니다.');
    const rankedTeams = rankTeamsByTotalScore(match.teams.map((entryItem, index) =>
        index === teamIndex ? { ...entryItem, totalScore: adjustedScore } : { ...entryItem }
    ));

    const scoreChannel = await client.channels.fetch(channelId).catch(() => null);
    if (!scoreChannel?.isTextBased()) throw new Error('점수표 채널을 찾을 수 없습니다. /score-csv set으로 채널을 다시 설정해주세요.');

    const now = new Date();
    const update = entry.isLegacy
        ? await guildSettingsCollection.updateOne(
            { guildId, scoreCsvChannelId: channelId, 'scoreCsvMatch.round': match.round },
            {
                $set: {
                    [`scoreCsvChannels.${channelId}.enabled`]: true,
                    [`scoreCsvChannels.${channelId}.match`]: { ...match, teams: rankedTeams, updatedAt: now }
                },
                $unset: { scoreCsvChannelId: '', scoreCsvMatch: '' }
            }
        )
        : await guildSettingsCollection.updateOne(
            { guildId, [`scoreCsvChannels.${channelId}.match.round`]: match.round },
            {
                $set: {
                    [`scoreCsvChannels.${channelId}.match.teams`]: rankedTeams,
                    [`scoreCsvChannels.${channelId}.match.updatedAt`]: now
                }
            }
        );
    if (!update.matchedCount) throw new Error('경기 라운드가 변경되었습니다. 다시 시도해주세요.');

    try {
        await sendScoreTableImages(
            scoreChannel,
            rankedTeams,
            match.round,
            '라운드 누적 점수 · ' + team.teamName + ' TS ' + (signedAmount > 0 ? '+' : '') + formatScore(signedAmount) + ' 조정'
        );
    } catch (err) {
        throw new Error('TS 점수는 반영됐지만 새 점수표 이미지 전송에 실패했습니다: ' + err.message);
    }
    return { teamName: team.teamName, amount, round: match.round, channelMention: '<#' + channelId + '>' };
}

function formatScore(score) {
    return Number(score.toFixed(2)).toLocaleString('en-US');
}

function combineTournamentScores(previousTeams, currentTeams, round) {
    const previousByName = new Map(previousTeams.map(team => [team.teamName, team]));
    const currentByName = new Map(currentTeams.map(team => [team.teamName, team]));
    const names = new Set([...previousByName.keys(), ...currentByName.keys()]);
    const combined = [...names].map(teamName => {
        const previous = previousByName.get(teamName);
        const current = currentByName.get(teamName);
        return {
            teamName,
            rank: current?.rank ?? previous?.rank ?? 0,
            killScore: (previous?.killScore || 0) + (current?.killScore || 0),
            totalScore: (previous?.totalScore || 0) + (current?.totalScore || 0),
            roundKillScore: current?.killScore || 0,
            roundTotalScore: current?.totalScore || 0
        };
    });

    combined.sort((a, b) => b.totalScore - a.totalScore || a.teamName.localeCompare(b.teamName));
    if (round === 1) {
        combined.sort((a, b) => a.rank - b.rank || a.teamName.localeCompare(b.teamName));
    } else {
        let previousScore;
        let currentRank = 0;
        combined.forEach((team, index) => {
            if (team.totalScore !== previousScore) currentRank = index + 1;
            team.rank = currentRank;
            previousScore = team.totalScore;
        });
    }
    return combined;
}

async function postTournamentScores(message, attachment) {
    const maxBytes = 5 * 1024 * 1024;
    if (attachment.size > maxBytes) throw new Error('CSV file must be 5 MB or smaller.');
    const response = await fetch(attachment.url);
    if (!response.ok) throw new Error('Could not download CSV (HTTP ' + response.status + ').');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error('CSV file must be 5 MB or smaller.');
    const currentTeams = parseTournamentTeams(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const guildId = message.guild.id;
    const channelId = message.channel.id;
    const setting = await guildSettingsCollection.findOne({ guildId });
    const entry = getScoreChannelEntry(setting, channelId);
    if (!entry?.enabled) throw new Error('Score CSV processing is no longer enabled in this channel.');

    const previousMatch = entry.match;
    const round = Number.isInteger(previousMatch?.round) && previousMatch.round >= 1 ? previousMatch.round + 1 : 1;
    const previousTeams = round === 1 ? [] : (previousMatch?.teams || []);
    const teams = combineTournamentScores(previousTeams, currentTeams, round);
    const nextMatch = {
        active: true,
        round,
        teams,
        startedAt: previousMatch?.startedAt || new Date(),
        updatedAt: new Date()
    };

    await sendScoreTableImages(message.channel, teams, round, '라운드 누적 점수');

    const updateDoc = {
        $set: {
            [`scoreCsvChannels.${channelId}.enabled`]: true,
            [`scoreCsvChannels.${channelId}.match`]: nextMatch
        }
    };
    const legacyCleanup = buildLegacyCleanup(setting, channelId);
    if (legacyCleanup) updateDoc.$unset = legacyCleanup;
    await guildSettingsCollection.updateOne({ guildId }, updateDoc);
    await message.delete().catch(err => console.error('[SCORE CSV] CSV를 삭제할 수 없습니다:', err));
}

async function enqueueScoreTask(queueKey, operation) {
    const previous = scoreCsvQueues.get(queueKey) || Promise.resolve();
    const task = previous.catch(() => {}).then(operation);
    scoreCsvQueues.set(queueKey, task);
    try {
        return await task;
    } finally {
        if (scoreCsvQueues.get(queueKey) === task) scoreCsvQueues.delete(queueKey);
    }
}

async function enqueueScoreCsv(message, attachment) {
    return enqueueScoreTask(scoreQueueKey(message.guild.id, message.channel.id), () => postTournamentScores(message, attachment));
}

client.on(Events.MessageCreate, async (message) => {
    try {
        // 서버 채널이 아니거나 봇 메시지인 경우 무시
        if (!message.guild || message.author.bot) return;

        if (message.attachments.size > 0) {
            const scoreSetting = await guildSettingsCollection.findOne({ guildId: message.guild.id });
            if (getScoreChannelEntry(scoreSetting, message.channel.id)?.enabled) {
                const csvAttachment = message.attachments.find(file => file.name?.toLowerCase().endsWith('.csv'));
                if (csvAttachment) {
                    try {
                        await enqueueScoreCsv(message, csvAttachment);
                    } catch (err) {
                        console.error('[SCORE CSV] Processing failed:', err);
                        await message.reply({ content: 'CSV 파일을 처리할 수 없습니다: ' + err.message }).catch(() => {});
                    }
                    return;
                }
            }
        }

        // 환경변수 TIMEOUT_CHANNEL_ID가 설정되어 있지 않으면 무시
        if (!TIMEOUT_CHANNEL_ID) return;

        // 콤마(,)로 구분된 복수 채널 ID 지원
        const targetChannelIds = TIMEOUT_CHANNEL_ID.split(',').map(id => id.trim());
        if (!targetChannelIds.includes(message.channel.id)) return;

        // 멤버 객체 확인
        const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
        if (!member) return;

        // 관리자 권한을 가진 인원은 제외
        if (member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has('Administrator')) {
            return;
        }

        // 1. 작성된 채팅 메시지 삭제
        await message.delete().catch(err => console.error('❌ [타임아웃 기능] 메시지 삭제 실패:', err));

        // 2. 해당 인원에게 1시간 타임아웃 부여 (60분 * 60초 * 1000ms = 3,600,000ms)
        const ONE_HOUR_MS = 60 * 60 * 1000;
        await member.timeout(ONE_HOUR_MS, '지정 채널 채팅 입력 금지 규정 위반 (1시간 타임아웃)').catch(err => {
            console.error(`❌ [타임아웃 기능] ${member.user.tag} 타임아웃 부여 실패:`, err.message);
        });

        console.log(`🚨 [타임아웃 적용] 채널(${message.channel.id})에서 ${member.user.tag}(${member.id}) 님이 채팅을 작성하여 1시간 타임아웃 부여 및 메시지 삭제를 완료했습니다.`);
    } catch (err) {
        console.error('❌ 타임아웃 채널 이벤트 처리 중 오류:', err);
    }
});

async function updateEventEmbed(message, eventData) {
    const participantCount = eventData ? (eventData.participantCount || 0) : 0;
    const updatedEmbed = EmbedBuilder.from(message.embeds[0])
        .setFields({ name: '참여 현황', value: `현재 참여자 수: **${participantCount}명**` });
    await message.edit({ embeds: [updatedEmbed] });
}

if (!BOT_TOKEN) {
    console.error("❌ 치명적 에러: 환경변수 BOT_TOKEN이 없습니다.");
    process.exit(1);
}
client.login(BOT_TOKEN);

// 📡 렌더(Render) 타임아웃 방지용 가짜 웹 서버 활성화 (꼼수 코드)
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('봇이 정상 작동 중입니다!');
}).listen(PORT, () => {
    console.log(`📡 렌더 타임아웃 방지용 가짜 웹 서버가 ${PORT}번 포트에서 열렸습니다.`);
});
