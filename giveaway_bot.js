// giveaway_bot.js
const {
    Client,
    GatewayIntentBits,
    EmbedBuilder,
    Partials,
    Events,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags
} = require('discord.js');
const { MongoClient } = require('mongodb'); 
const http = require('http');

const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGO_URI = process.env.MONGO_URI;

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
let historyCollection; // 📂 [추가] 추첨 기록을 저장할 새 컬렉션 변수

async function connectToDatabase() {
    try {
        if (!MONGO_URI) throw new Error("환경변수 MONGO_URI가 설정되지 않았습니다.");
        dbClient = new MongoClient(MONGO_URI);
        await dbClient.connect();
        const db = dbClient.db('GiveawayBotDB'); 
        eventCollection = db.collection('active_events'); 
        historyCollection = db.collection('draw_history'); // 📂 draw_history 테이블 활성화
        console.log('🌐 MongoDB Atlas 클라우드 데이터베이스 연동 완료!');
    } catch (err) {
        console.error('❌ DB 연결 중 치명적인 오류 발생:', err);
        process.exit(1); 
    }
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

client.once(Events.ClientReady, async () => {
    console.log(`✅ 봇 로그인 완료: ${client.user.tag}`);
    await client.application.commands.set([EVENT_COMMAND]);
    await connectToDatabase(); 
});

client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.guild) {
        if (interaction.isRepliable()) {
            return interaction.reply({ content: '❌ 이 명령어는 디스코드 서버 내 채널에서만 사용할 수 있습니다.', flags: [MessageFlags.Ephemeral] });
        }
        return;
    }

    if (interaction.isChatInputCommand() && interaction.commandName === '이벤트') {
        if (!interaction.memberPermissions?.has('Administrator')) {
            return interaction.reply({ content: '⚠️ 이 명령어는 서버 관리자만 사용할 수 있습니다.', flags: [MessageFlags.Ephemeral] });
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
            participants: [] 
        });
        return;
    }

    // [C] 버튼 컴포넌트 상호작용
    if (interaction.isButton()) {
        const eventId = interaction.message.id;
        const eventData = await eventCollection.findOne({ _id: eventId });

        if (!eventData) {
            return interaction.reply({ content: '존재하지 않거나 종료된 이벤트입니다.', flags: [MessageFlags.Ephemeral] });
        }

        const userId = interaction.user.id;
        const member = await interaction.guild.members.fetch(userId);
        const userNickname = member.nickname || member.user.displayName;

        if (interaction.customId === 'btn_join') {
            // [개선] 원자적 업데이트: 유저가 없을 때만 push 하도록 쿼리 조건 추가
            const result = await eventCollection.updateOne(
                { _id: eventId, "participants.id": { $ne: userId } }, 
                { $push: { participants: { id: userId, nickname: userNickname } } }
            );

            if (result.matchedCount === 0) {
                // 이미 참여했거나 이벤트가 사라진 경우
                const checkExists = await eventCollection.findOne({ _id: eventId });
                if (!checkExists) return interaction.reply({ content: '존재하지 않거나 종료된 이벤트입니다.', flags: [MessageFlags.Ephemeral] });
                return interaction.reply({ content: '이미 이 이벤트에 참여하셨습니다.', flags: [MessageFlags.Ephemeral] });
            }

            const updatedData = await eventCollection.findOne({ _id: eventId });
            await updateEventEmbed(interaction.message, updatedData);
            return interaction.reply({ content: `이벤트 참여가 완료되었습니다.`, flags: [MessageFlags.Ephemeral] });
        }

        if (interaction.customId === 'btn_cancel') {
            // [개선] 원자적 업데이트: 유저가 있을 때만 pull 하도록 쿼리 조건 추가
            const result = await eventCollection.updateOne(
                { _id: eventId, "participants.id": userId },
                { $pull: { participants: { id: userId } } }
            );

            if (result.matchedCount === 0) {
                return interaction.reply({ content: '참여 중인 상태가 아닙니다.', flags: [MessageFlags.Ephemeral] });
            }

            const updatedData = await eventCollection.findOne({ _id: eventId });
            await updateEventEmbed(interaction.message, updatedData);
            return interaction.reply({ content: '이벤트 참여를 취소했습니다.', flags: [MessageFlags.Ephemeral] });
        }

        if (interaction.customId === 'btn_draw') {
            if (eventData.creatorId !== userId) {
                return interaction.reply({ content: '이 버튼은 이벤트를 주최한 관리자만 누를 수 있습니다.', flags: [MessageFlags.Ephemeral] });
            }
            if (eventData.participants.length === 0) {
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
        const eventData = await eventCollection.findOne({ _id: eventId });

        if (!eventData) {
            return interaction.reply({ content: '이벤트를 찾을 수 없습니다.', flags: [MessageFlags.Ephemeral] });
        }

        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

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
        if (eventData.participants.length < drawCount) {
            return interaction.editReply({ content: `참여자 수(${eventData.participants.length}명)가 뽑을 인원수(${drawCount}명)보다 적습니다.` });
        }

        const participantArray = [...eventData.participants];
        for (let i = participantArray.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [participantArray[i], participantArray[j]] = [participantArray[j], participantArray[i]];
        }

        const winners = participantArray.slice(0, drawCount);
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
        await interaction.channel.send({ embeds: [resultEmbed] });
        
        let reportContent = `### 봇 DM 전송 최종 결과 리포트\n• 총 추첨 인원: ${drawCount}명\n• 발송 성공: ${successReport.length}명 / 발송 실패: ${failReport.length}명\n\n`;
        if (successReport.length > 0) reportContent += `**[전송 성공 명단]**\n${successReport.join('\n')}\n\n`;
        if (failReport.length > 0) {
            reportContent += `**[전송 실패 명단 및 유실 방지 코드 목록]**\n${failReport.join('\n')}\n*(이 내용은 데이터베이스 기록(draw_history)에도 안전하게 백업되었습니다!)*`;
        } else {
            reportContent += `모두에게 정상적으로 누락 없이 DM 발송이 완료되었습니다!`;
        }

        await interaction.editReply({ content: reportContent });
    }
});

async function updateEventEmbed(message, eventData) {
    const participantCount = eventData ? eventData.participants.length : 0;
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